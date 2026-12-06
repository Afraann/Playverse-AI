// What the gateway does when HeyKoala's voice model calls a tool: check it is this call's, within the call's limit and
// well-formed, run it through the app's tool server, and answer in words the voice model can say.

import { Ajv, type ValidateFunction } from 'ajv'
import { runTurn, trimHistory } from '../loop.ts'
import { makeProvider } from '../providers/index.ts'
import type { ToolClient } from '../toolClient.ts'
import type { Proposal, ToolResult, ToolSpec, TurnLimits, VoiceToolAnswer } from '../types.ts'
import { DEFAULT_TOOL_CALLS, type Session } from './sessions.ts'

const SAY = {
  unknown: "I can't do that.",
  limit: "I've done as much as I can on this call.",
  badInput: "I didn't get that clearly. Could you say it again?",
  toolFailed: "I can't reach the café's system right now.",
  notBuilt: "I can't do that yet.",
  nothingOpen: 'There is nothing waiting to be confirmed.',
  cancelled: 'Cancelled.',
  tap: 'Please tap Confirm on your screen.',
  tooSoon: 'Read the question to the person and wait for their answer before you confirm.',
  noAnswer: "I couldn't work that out. Try asking in a simpler way.",
}

const DEEP_LIMITS: TurnLimits = { modelCalls: 4, toolCalls: 6, ms: 12000, outputTokens: 600 }
const DEEP_HISTORY = 12
const MAX_REQUEST = 500

const ajv = new Ajv({ strict: false, allErrors: false })
const validators = new WeakMap<object, ValidateFunction>()

function validatorFor(spec: ToolSpec): ValidateFunction {
  let validate = validators.get(spec)
  if (!validate) {
    validate = ajv.compile(spec.input)
    validators.set(spec, validate)
  }
  return validate
}

/** Keys HeyKoala might wrap a tool's parameters in; the body is unwrapped only when one holds an object. */
const WRAPPERS = ['arguments', 'parameters', 'input', 'params', 'args']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The tool's parameters from a request body: flat, or inside one known wrapper key. */
export function unwrap(body: unknown, spec: ToolSpec): Record<string, unknown> {
  if (!isRecord(body)) return {}
  const declared = Object.keys(properties(spec))
  const wrapper = WRAPPERS.find((key) => isRecord(body[key]) && !declared.includes(key))
  return wrapper ? body[wrapper] as Record<string, unknown> : body
}

function properties(spec: ToolSpec): Record<string, Record<string, unknown>> {
  return isRecord(spec.input.properties) ? spec.input.properties as Record<string, Record<string, unknown>> : {}
}

/** Keeps the declared properties, with strings turned into the number or boolean the schema asks for. */
export function coerce(spec: ToolSpec, raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, schema] of Object.entries(properties(spec))) {
    const value = raw[name]
    if (value === undefined || value === null) continue
    out[name] = coerceValue(value, schema?.type)
  }
  return out
}

function coerceValue(value: unknown, type: unknown): unknown {
  if (type === 'number' || type === 'integer') {
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  } else if (type === 'boolean') {
    if (typeof value === 'string') {
      const text = value.trim().toLowerCase()
      if (text === 'true') return true
      if (text === 'false') return false
    }
  } else if (type === 'string') {
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  }
  return value
}

export interface ToolOutcome {
  answer: VoiceToolAnswer
  outcome: string // for the log line: 'ok', 'awaiting' or the failure's code. Never a value or a reply
}

const refuse = (code: string, say: string): ToolOutcome => ({ answer: { ok: false, code, say }, outcome: code })

export type FixedHandler = (session: Session, input: Record<string, unknown>) => Promise<ToolOutcome>

/** The words of a tool result, for the voice model to say. */
function messageOf(result: ToolResult): string {
  if (!result.ok) return result.message
  if ('needsConfirmation' in result) return ''
  const data = result.data as { message?: unknown } | null
  return typeof data?.message === 'string' ? data.message : ''
}

/** The app lets a proposal run out after 2 minutes; the gateway lets go a little sooner. */
export const PROPOSAL_MS = 110_000

/** The least time between a proposal and a "yes": the question is read out and the person answers. */
export const MIN_ANSWER_MS = 2000

/** Clears the open proposal and declines it to the app, best-effort. */
async function dropProposal(session: Session): Promise<void> {
  const old = session.openProposal
  session.openProposal = null
  if (!old) return
  try {
    await session.tools.confirm(old.id, false)
  } catch {
    // it expires on its own
  }
}

async function confirmAction(session: Session, input: Record<string, unknown>): Promise<ToolOutcome> {
  if (session.openProposal && Date.now() - session.openedAt > PROPOSAL_MS) await dropProposal(session)
  const proposal = session.openProposal
  if (!proposal) return refuse('nothing_open', SAY.nothingOpen)
  const decision = typeof input.decision === 'string' ? input.decision.trim().toLowerCase() : ''
  if (decision !== 'yes' && decision !== 'no') return refuse('bad_input', SAY.badInput)
  // A real yes cannot come this fast: the proposal stays open and the model is told to ask the person first.
  if (decision === 'yes' && Date.now() - session.openedAt < MIN_ANSWER_MS) return refuse('too_soon', SAY.tooSoon)

  let result: ToolResult
  try {
    result = await session.tools.confirm(proposal.id, decision === 'yes')
  } catch {
    return refuse('tool_failed', SAY.toolFailed) // the proposal stays: the person can say yes again
  }
  if (decision === 'no') {
    session.openProposal = null
    return { answer: { ok: true, say: SAY.cancelled }, outcome: 'ok' }
  }
  if (result.ok && !('needsConfirmation' in result)) {
    session.openProposal = null
    return { answer: { ok: true, say: messageOf(result) }, outcome: 'ok' }
  }
  if (!result.ok && result.code === 'tap_required') return refuse('tap_required', SAY.tap)
  session.openProposal = null
  return result.ok ? refuse('not_done', SAY.noAnswer) : refuse(result.code, result.message)
}

/** The session's tool client as the deep brain sees it: the app's read tools, and nothing else. */
function readOnly(session: Session): ToolClient {
  const reads = session.listed.filter((spec) => spec.risk === 'read' && spec.always !== true)
  return {
    list: () => Promise.resolve(reads),
    call(name, input) {
      if (!reads.some((spec) => spec.name === name)) {
        return Promise.resolve({ ok: false, code: 'unknown_tool', message: 'There is no tool by that name' })
      }
      return session.tools.call(name, input)
    },
  }
}

async function askPixel(session: Session, input: Record<string, unknown>): Promise<ToolOutcome> {
  const deep = session.request.deep
  if (!deep) return refuse('not_built', SAY.notBuilt)
  const question = typeof input.request === 'string' ? input.request.trim() : ''
  if (question.length < 1 || question.length > MAX_REQUEST) return refuse('bad_input', SAY.badInput)

  let text = ''
  let code = 'no_answer'
  try {
    const events = runTurn({
      provider: deep.provider,
      system: deep.system,
      tools: session.request.tools,
      history: session.deepHistory,
      input: { kind: 'say', text: question },
      limits: { ...DEEP_LIMITS, ...deep.limits },
    }, { provider: makeProvider(deep.provider), tools: readOnly(session) })
    for await (const event of events) {
      if (event.type === 'text') text += (text ? ' ' : '') + event.text
      else if (event.type === 'error') code = event.code
      else if (event.type === 'confirm') code = 'no_answer' // cannot happen: the deep brain has no action tools
      else if (event.type === 'done') {
        session.deepHistory = trimHistory(event.history, DEEP_HISTORY)
        if (event.outcome === 'confirm') text = ''
        else if (event.outcome === 'limit') code = 'limit'
      }
    }
  } catch {
    code = 'model_failed'
  }
  text = text.trim()
  if (!text || code !== 'no_answer') return refuse(code, SAY.noAnswer)
  return { answer: { ok: true, say: text }, outcome: 'ok' }
}

/** The gateway's own tools. */
export const fixedHandlers: Record<string, FixedHandler> = {
  confirm_action: confirmAction,
  ask_pixel: askPixel,
}

export async function handleTool(session: Session, name: string, body: unknown): Promise<ToolOutcome> {
  // Any other call means the person moved on, even one refused below: "yes" no longer refers to the old proposal.
  if (name !== 'confirm_action') await dropProposal(session)
  const spec = session.specs.find((candidate) => candidate.name === name)
  if (!spec) return refuse('unknown_tool', SAY.unknown)
  if (session.toolCalls >= (session.request.limits?.toolCalls ?? DEFAULT_TOOL_CALLS)) return refuse('limit', SAY.limit)
  session.toolCalls++

  const input = coerce(spec, unwrap(body, spec))
  const validate = validatorFor(spec)
  if (!validate(input)) return refuse('bad_input', SAY.badInput)

  const fixed = fixedHandlers[name]
  if (fixed && !session.listed.includes(spec)) return await fixed(session, input)

  let result: ToolResult
  try {
    result = await session.tools.call(name, input)
  } catch {
    return refuse('tool_failed', SAY.toolFailed)
  }
  return await answerFor(session, result)
}

async function answerFor(session: Session, result: ToolResult): Promise<ToolOutcome> {
  if (!result.ok) return refuse(result.code, result.code === 'tool_failed' ? SAY.toolFailed : result.message)
  if ('needsConfirmation' in result) return await remember(session, result.needsConfirmation)
  return { answer: { ok: true, data: result.data }, outcome: 'ok' }
}

/** One open proposal per call: a new one declines the old one first. */
async function remember(session: Session, proposal: Proposal): Promise<ToolOutcome> {
  await dropProposal(session)
  session.openProposal = proposal
  session.openedAt = Date.now()
  return {
    answer: { ok: true, awaiting: proposal.spokenYes ? 'yes_or_no' : 'tap', say: proposal.summary },
    outcome: 'awaiting',
  }
}
