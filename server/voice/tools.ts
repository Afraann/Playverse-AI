// What the gateway does when HeyKoala's voice model calls a tool: check it is this call's, within the call's limit and
// well-formed, run it through the app's tool server, and answer in words the voice model can say.

import { Ajv, type ValidateFunction } from 'ajv'
import type { Proposal, ToolResult, ToolSpec, VoiceToolAnswer } from '../types.ts'
import { DEFAULT_TOOL_CALLS, type Session } from './sessions.ts'

const SAY = {
  unknown: "I can't do that.",
  limit: "I've done as much as I can on this call.",
  badInput: "I didn't get that clearly. Could you say it again?",
  toolFailed: "I can't reach the café's system right now.",
  notBuilt: "I can't do that yet.",
}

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

/** The gateway's own tools. KA3 gives confirm_action its body and KA5 gives ask_pixel its. */
export const fixedHandlers: Record<string, FixedHandler> = {
  confirm_action: () => Promise.resolve(refuse('not_built', SAY.notBuilt)),
  ask_pixel: () => Promise.resolve(refuse('not_built', SAY.notBuilt)),
}

export async function handleTool(session: Session, name: string, body: unknown): Promise<ToolOutcome> {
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
  const old = session.openProposal
  if (old) {
    try {
      await session.tools.confirm(old.id, false)
    } catch {
      // the old one expires on its own
    }
  }
  session.openProposal = proposal
  return {
    answer: { ok: true, awaiting: proposal.spokenYes ? 'yes_or_no' : 'tap', say: proposal.summary },
    outcome: 'awaiting',
  }
}
