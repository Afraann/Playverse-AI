// What the gateway answers HeyKoala's config webhook with: the app's settings, translated into HeyKoala's shape, with
// the tools the call's brain allows and the call's own secrets.

import type { Brain, ToolSpec } from '../types.ts'
import type { Session } from './sessions.ts'

/** The gateway's own rules, appended to the app's prompt when the tools they describe are present. */
export const GATEWAY_RULES =
  `confirm_action: after you have read an action back, call this with decision "yes" only when the person clearly said
yes, and with "no" when they said no. If the result says tap_required, tell them to tap Confirm on their screen, and
call it again with "yes" when they say they have. Call it only right after an action tool has read something back and
the person has answered yes or no to that. Only ask the person to confirm what an action tool has just read back; never
make up a confirmation question yourself. If no tool can do what was asked, say plainly that you can't do that yet and
list what you can do in a few words.
ask_pixel: for a question your other tools cannot answer directly (comparisons, several days, "why", anything needing
more than one look-up), say "One moment" and call this with the person's whole question. Say its answer in your own
words without changing any figure. Never use it to do an action.`

/** The organisers' guide's option 1 speech-to-text (Sarvam, Indian English); used when the app sends none. */
export const DEFAULT_STT = { provider: 'sarvam', config: { model: 'saaras:v3', language: 'en-IN' } }
export const DEFAULT_TTS = {
  provider: 'inference',
  config: { model: 'cartesia/sonic-3', voice: '95d51f79-c397-46f9-b49a-23763d3eaa2d', language: 'en' },
}

export const ASK_PIXEL: ToolSpec = {
  name: 'ask_pixel',
  description: "Ask Pixel's deeper brain a question that needs more than one look-up. Pass the whole question.",
  input: {
    type: 'object',
    properties: { request: { type: 'string', description: "The person's whole question" } },
    required: ['request'],
  },
  risk: 'read',
  label: 'Thinking it over…',
}

export const CONFIRM_ACTION: ToolSpec = {
  name: 'confirm_action',
  description: 'Say whether the person confirmed the action you read back: "yes" or "no".',
  input: {
    type: 'object',
    properties: { decision: { type: 'string', description: 'yes or no' } },
    required: ['decision'],
  },
  risk: 'read',
  label: 'Confirming…',
}

/** The tools the voice model is given for a call (ARCH 6), from the app's listed tools and the brain. */
export function chooseTools(brain: Brain, listed: ToolSpec[], directTools: string[]): ToolSpec[] {
  const reads = listed.filter((spec) => spec.risk === 'read')
  const actions = listed.filter((spec) => spec.risk === 'confirm')
  const own = [...(actions.length > 0 ? [CONFIRM_ACTION] : []), ...(brain === 'direct' ? [] : [ASK_PIXEL])]
  if (brain === 'direct') return [...listed, ...own]
  if (brain === 'hybrid') return [...reads.filter((spec) => directTools.includes(spec.name)), ...actions, ...own]
  return [...actions, ...own]
}

const PARAMETER_TYPES = ['string', 'number', 'integer', 'boolean']

/** One HeyKoala tool: a flat parameter list from the spec's flat input object. */
function heyKoalaTool(spec: ToolSpec, publicUrl: string, toolSecret: string) {
  const properties = (spec.input.properties ?? {}) as Record<string, Record<string, unknown>>
  const required = Array.isArray(spec.input.required) ? spec.input.required : []
  return {
    name: spec.name,
    description: spec.description,
    method: 'POST',
    url: `${publicUrl}/v1/voice/tool/${spec.name}`,
    headers: { Authorization: `Bearer ${toolSecret}` },
    parameters: Object.entries(properties).map(([name, schema]) => ({
      name,
      type: PARAMETER_TYPES.includes(schema?.type as string) ? schema.type : 'string',
      description: typeof schema?.description === 'string' ? schema.description : '',
      required: required.includes(name),
      location: 'body',
      // The guide's optional list of allowed values: the model picks from it instead of guessing a spelling.
      ...(Array.isArray(schema?.enum) && schema.enum.length > 0 ? { enum: schema.enum } : {}),
    })),
  }
}

/** The opening as one safe line to quote in the prompt: quotes, backticks and control characters become spaces. */
export function cleanOpening(opening: string | undefined): string {
  return (opening ?? '').replace(/["'`\u2018\u2019\u201C\u201D\p{Cc}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim()
}

export function buildConfig(session: Session, publicUrl: string): Record<string, unknown> {
  const { voice } = session.request
  const opening = cleanOpening(session.request.opening)
  const hasRules = session.specs.some((spec) => spec === CONFIRM_ACTION || spec === ASK_PIXEL)
  const config: Record<string, unknown> = {
    model_type: 'standard', // HeyKoala wants it on every answer
    system_prompt: [
      voice.system,
      hasRules ? GATEWAY_RULES : '',
      opening
        ? `The person has just woken you and said: "${opening}". Act on it straight away (call the right tool now); do not greet.`
        : '',
    ].filter(Boolean).join('\n\n'),
    ...(opening ? {} : { first_message: voice.firstMessage }),
    llm_config: voice.llm,
    thinking_sound: voice.thinkingSound,
    background_sound: voice.backgroundSound,
    max_call_duration: voice.maxCallSeconds,
    max_silence_seconds: voice.maxSilenceSeconds,
    stt_config: voice.stt ?? DEFAULT_STT,
    tts_config: voice.tts ?? DEFAULT_TTS,
    call_event_webhook: {
      webhook_url: `${publicUrl}/v1/voice/events/${session.eventSecret}`,
      call_events: ['room_started', 'room_finished', 'participant_joined', 'participant_left'],
    },
    metadata: { call: session.callId },
    tools: session.specs.map((spec) => heyKoalaTool(spec, publicUrl, session.toolSecret)),
  }
  if (voice.inactivitySeconds !== undefined && voice.inactivityMessage) {
    config.inactivity_timeout = voice.inactivitySeconds
    config.inactivity_message = voice.inactivityMessage
  }
  return { ...config, ...voice.extra }
}
