// The loop: one turn of the agent, bounded by model calls, tool calls, output tokens and time.
// An action never runs here: its tool returns a proposal, the turn ends with `confirm`, and the call stays open
// until the next turn closes it (`confirmed`, or anything else as `declined`).

import { Ajv, type ValidateFunction } from 'ajv'
import { runGuard, type GuardResult } from './guard.ts'
import { makeDeltaRedactor, redactAnswer } from './redact.ts'
import type { CompleteResult, Provider } from './providers/provider.ts'
import type { ToolClient } from './toolClient.ts'
import type {
  AgentEvent,
  Message,
  Proposal,
  ToolCall,
  ToolResult,
  ToolSpec,
  TurnLimits,
  TurnRequest,
} from './types.ts'

export const DEFAULT_LIMITS: TurnLimits = { modelCalls: 6, toolCalls: 8, ms: 25000, outputTokens: 1500 }
export const MAX_HISTORY = 40
export const LIMIT_TEXT = "I've hit my limit for one question. Ask me again in smaller steps."
const MAX_TOKENS_PER_CALL = 600

export interface LoopDeps {
  provider: Provider
  guardProvider?: Provider // what the guard calls; default `provider`. The trace wraps it apart.
  tools: ToolClient
  now?: () => number
}

/**
 * About the last `max` messages, in whole questions: the kept part always starts on a person's message, so an answer
 * is never kept without the tool results it was written from (a model that sees a figure it cannot find in a tool
 * result disowns it). A cut inside a question moves forward to the next question; if the question being answered is
 * itself longer than `max`, the cut moves back to its start.
 */
export function trimHistory(messages: Message[], max = MAX_HISTORY): Message[] {
  const cut = Math.max(0, messages.length - max)
  if (cut === 0) return messages.slice()
  let start = cut
  while (start < messages.length && messages[start].role !== 'user') start++
  if (start === messages.length) {
    start = cut
    while (start > 0 && messages[start].role !== 'user') start--
  }
  return messages.slice(start)
}

/** Appends a tool message for every call of the last assistant message with toolCalls that has none yet. */
function closeOpenCalls(history: Message[], input: TurnRequest['input']): void {
  let last = -1
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      last = i
      break
    }
  }
  if (last < 0) return
  const assistant = history[last] as Extract<Message, { role: 'assistant' }>
  const answered = new Set(
    history.slice(last + 1).flatMap((m) => (m.role === 'tool' ? [m.toolCallId] : [])),
  )
  for (const call of assistant.toolCalls ?? []) {
    if (answered.has(call.id)) continue
    const result: ToolResult = input.kind === 'confirmed' && input.toolCallId === call.id
      ? input.ok
        ? { ok: true, data: { done: true, message: input.message } }
        : { ok: false, code: 'not_done', message: input.message }
      : { ok: false, code: 'declined', message: 'The person did not confirm this.' }
    history.push({ role: 'tool', toolCallId: call.id, name: call.name, result })
  }
}

const fail = (code: string, message: string): ToolResult => ({ ok: false, code, message })

export async function* runTurn(request: TurnRequest, deps: LoopDeps): AsyncGenerator<AgentEvent> {
  const now = deps.now ?? Date.now
  const started = now()
  const limits: TurnLimits = { ...DEFAULT_LIMITS, ...request.limits }
  const history = trimHistory(request.history)

  // 1-2. Close what is open, then add what the person said.
  closeOpenCalls(history, request.input)
  if (request.input.kind === 'say') history.push({ role: 'user', text: request.input.text })

  // 2b. The guard, before anything else costs money.
  let guard: GuardResult | null = null
  if (request.guard && request.input.kind === 'say') {
    const keep = Math.min(10, Math.max(0, request.guard.context ?? 3))
    const earlier = history.slice(0, -1).filter((m) => m.role === 'user').map((m) => (m as { text: string }).text)
    const lastAssistantText = [...history.slice(0, -1)].reverse().find((m) => m.role === 'assistant' && m.text.trim() !== '') as { text: string } | undefined
    guard = await runGuard(
      deps.guardProvider ?? deps.provider,
      request.guard.model,
      keep > 0 ? earlier.slice(-keep) : [],
      request.input.text,
      { now: () => performance.now(), lastReply: lastAssistantText?.text },
    )
    if (guard.verdict === 'off_topic' || guard.verdict === 'abuse' || guard.verdict === 'override' || guard.verdict === 'pressure') {
      const replies = request.guard.replies
      const reply = guard.verdict === 'pressure' ? replies.pressure ?? replies.override : replies[guard.verdict]
      history.push({ role: 'assistant', text: reply })
      yield { type: 'blocked', reason: guard.verdict }
      yield { type: 'text', text: reply }
      yield {
        type: 'done',
        history,
        outcome: 'blocked',
        usage: { input: 0, output: 0, cost: null },
        model: request.provider.model,
        servedBy: null,
        toolNames: [],
        guard,
        redacted: 0,
      }
      return
    }
  }
  // Only when asked (`redact`, or a guard) is anything hidden from the answer: the voice brain uses this loop too.
  const checked = request.redact === true || request.guard !== undefined

  // 3. The app's tools, for this turn.
  let specs: ToolSpec[]
  try {
    specs = await deps.tools.list()
  } catch {
    yield { type: 'error', code: 'tools_failed' }
    return
  }
  const byName = new Map(specs.map((s) => [s.name, s]))
  let redacted = 0
  const hide = (text: string): string => {
    if (!checked) return text
    const out = redactAnswer(text, specs.map((spec) => spec.name))
    redacted += out.count
    return out.text
  }
  const ajv = new Ajv({ strict: false })
  const validators = new Map<string, ValidateFunction | null>()
  for (const spec of specs) {
    try {
      validators.set(spec.name, ajv.compile(spec.input))
    } catch {
      validators.set(spec.name, null) // the app sent a schema ajv cannot read: the tool cannot be called
    }
  }

  // Ends the model call at the turn's time limit.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(0, limits.ms - (now() - started)))

  let modelCalls = 0
  let toolCalls = 0
  const usage = { input: 0, output: 0 }
  let cost: number | null = null
  let servedBy: string | null = null
  const toolNames: string[] = []
  let outcome: 'answered' | 'confirm' | 'limit'
  const streaming = request.stream === true && typeof deps.provider.stream === 'function'

  try {
    // 4. The loop.
    while (true) {
      if (modelCalls >= limits.modelCalls || usage.output >= limits.outputTokens || now() - started >= limits.ms) {
        history.push({ role: 'assistant', text: LIMIT_TEXT })
        yield { type: 'text', text: LIMIT_TEXT }
        outcome = 'limit'
        break
      }

      yield { type: 'thinking' }
      modelCalls++
      let answer: CompleteResult
      const callInput = {
        system: request.system,
        messages: history,
        tools: specs,
        maxTokens: Math.min(MAX_TOKENS_PER_CALL, limits.outputTokens - usage.output),
        signal: controller.signal,
      }
      try {
        if (streaming) {
          // The provider calls back with pieces; they are handed on here, held back until it is safe to send them.
          const pieces: string[] = []
          let wake: (() => void) | null = null
          let finished = false
          const hold = checked ? makeDeltaRedactor(specs.map((spec) => spec.name)) : null
          const running = deps.provider.stream!(callInput, (piece) => {
            const out = hold ? hold.push(piece) : piece
            if (out) pieces.push(out)
            wake?.()
          })
          const outcomeOf = running.then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          ).finally(() => {
            finished = true
            wake?.()
          })
          while (true) {
            while (pieces.length > 0) yield { type: 'text_delta', text: pieces.shift()! }
            if (finished) break
            await new Promise<void>((resolve) => {
              wake = resolve
              if (finished || pieces.length > 0) resolve()
            })
          }
          const settled = await outcomeOf
          if ('error' in settled) throw settled.error
          const rest = hold?.flush()
          if (rest) yield { type: 'text_delta', text: rest }
          answer = settled.value
        } else {
          answer = await deps.provider.complete(callInput)
        }
      } catch {
        yield { type: 'error', code: controller.signal.aborted ? 'timeout' : 'model_failed' }
        return
      }
      usage.input += answer.usage.input
      usage.output += answer.usage.output
      if (typeof answer.usage.cost === 'number') cost = (cost ?? 0) + answer.usage.cost
      servedBy = answer.servedBy

      const calls: ToolCall[] = answer.toolCalls ?? []
      const shown = hide(answer.text)
      history.push(
        calls.length > 0
          ? { role: 'assistant', text: shown, toolCalls: calls }
          : { role: 'assistant', text: shown },
      )
      if (calls.length === 0) {
        yield { type: 'text', text: shown }
        outcome = 'answered'
        break
      }

      let proposal: { toolCallId: string; proposal: Proposal } | null = null
      for (const call of calls) {
        const spec = byName.get(call.name)
        const input = call.input ?? {}
        let result: ToolResult
        if (!spec) {
          result = fail('unknown_tool', 'No such tool')
        } else if ('__invalid' in input) {
          result = fail('bad_input', 'The input was not valid JSON')
        } else if (!validators.get(spec.name)) {
          result = fail('bad_input', "The tool's input schema could not be read")
        } else if (!validators.get(spec.name)!(input)) {
          result = fail('bad_input', firstError(validators.get(spec.name)!))
        } else if (toolCalls >= limits.toolCalls) {
          result = fail('limit', 'Too many tool calls')
        } else if (spec.risk === 'confirm' && proposal) {
          result = fail('one_at_a_time', 'One action at a time')
        } else {
          toolCalls++
          toolNames.push(spec.name)
          yield { type: 'tool_start', name: spec.name, label: spec.label }
          try {
            result = await deps.tools.call(spec.name, input)
          } catch {
            result = { ok: false, code: 'tool_failed', message: 'The tool did not answer', retryable: true }
          }
          yield { type: 'tool_end', name: spec.name, ok: result.ok }
        }

        if ('needsConfirmation' in result && !proposal) {
          // No tool message: the call stays open until the next turn closes it.
          proposal = { toolCallId: call.id, proposal: result.needsConfirmation }
        } else {
          history.push({ role: 'tool', toolCallId: call.id, name: call.name, result })
        }
      }

      if (proposal) {
        if (shown) yield { type: 'text', text: shown }
        yield { type: 'confirm', ...proposal }
        outcome = 'confirm'
        break
      }
    }
  } finally {
    clearTimeout(timer)
  }

  // 5.
  yield {
    type: 'done',
    history,
    outcome,
    usage: { ...usage, cost },
    model: request.provider.model,
    servedBy,
    toolNames,
    guard: guard ?? { verdict: 'off', usage: null, ms: 0 },
    redacted,
  }
}

function firstError(validate: ValidateFunction): string {
  const e = validate.errors?.[0]
  if (!e) return 'The input does not match the tool'
  const where = e.instancePath ? e.instancePath.slice(1).replaceAll('/', '.') : 'input'
  return `${where} ${e.message ?? 'is not valid'}`
}
