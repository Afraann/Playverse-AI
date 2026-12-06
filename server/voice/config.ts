// What the gateway answers HeyKoala's config webhook with: the app's settings, translated into HeyKoala's shape, with
// the tools the call's brain allows and the call's own secrets.

import type { Brain, ToolSpec } from '../types.ts'
import type { Session } from './sessions.ts'

/** The gateway's rule for confirm_action, appended to the app's prompt only when confirm_action is listed. */
export const CONFIRM_ACTION_RULES =
  `confirm_action: after you have read an action back, call this with decision "yes" only when the person clearly
agreed: "yes", "yeah", "okay", "go ahead", "do it", "confirm", or the action's own word said back ("pause" after
"Pause Pool 1?", "stop it" after "Stop Pool 1?"). The action's own word always wins: if the question was about
stopping or cancelling something, saying that word back is a yes. Call it with "no" when they said no or don't, or
"cancel" or "stop" when the action itself is something else. If their answer is unclear, ask once more; if it is a
new request, follow that instead. If the result says tap_required, tell them to tap Confirm on their screen, and
call it again with "yes" when they say they have. Call it only after you have read the question out and the person
has answered it, never in the same turn as the action tool. Only ask the person to confirm what an action tool has
just read back; never make up a confirmation question yourself. If no tool can do what was asked, say plainly that
you can't do that yet and list what you can do in a few words.`

/** The gateway's rule for ask_pixel, appended to the app's prompt only when ask_pixel is listed. */
export const ASK_PIXEL_RULES =
  `ask_pixel: for a question your other tools cannot answer directly (comparisons, several days, "why", anything needing
more than one look-up), say "One moment" and call this with the person's whole question. Say its answer in your own
words without changing any figure. Never use it to do an action.`

/** Both rules, as they are appended when both tools are listed (a staff call on a deep or hybrid brain). */
export const GATEWAY_RULES = `${CONFIRM_ACTION_RULES}\n${ASK_PIXEL_RULES}`

/** The gateway's rules for a call: each tool's paragraph only when that tool is listed, so a call is never told how
 * to use a tool it does not have (a public caller has confirm_action and no ask_pixel). */
export function gatewayRules(specs: ToolSpec[]): string {
  return [
    specs.includes(CONFIRM_ACTION) ? CONFIRM_ACTION_RULES : '',
    specs.includes(ASK_PIXEL) ? ASK_PIXEL_RULES : '',
  ].filter(Boolean).join('\n')
}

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
  const always = listed.filter((spec) => spec.always === true)
  const rest = listed.filter((spec) => spec.always !== true)
  const reads = rest.filter((spec) => spec.risk === 'read')
  const actions = rest.filter((spec) => spec.risk === 'confirm')
  const own = [...(actions.length > 0 ? [CONFIRM_ACTION] : []), ...(brain === 'direct' ? [] : [ASK_PIXEL])]
  if (brain === 'direct') return [...rest, ...always, ...own]
  if (brain === 'hybrid') {
    return [...reads.filter((spec) => directTools.includes(spec.name)), ...actions, ...always, ...own]
  }
  return [...actions, ...always, ...own]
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

// ---- keeping the speech and model settings to what HeyKoala's worker accepts ----
// From a production integration on the same worker (the GoKoala notes): an unknown key in a section (OpenAI's
// `temperature` is allowed by the organisers' guide; Cartesia's `speed` is not) can make the worker reject the section
// and never join the room, so the caller hears silence. Each section keeps only the keys below, and a section that
// cannot run (no provider, no model) is replaced by the default: a call always gets a voice.

type Section = 'stt' | 'llm' | 'tts'
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

const ALLOWED_KEYS: Record<Section, { base: string[]; byProvider: Record<string, string[]> }> = {
  stt: {
    base: ['model', 'language'],
    byProvider: {
      sarvam: ['mode', 'language_code', 'prompt', 'with_diarization', 'num_speakers'],
      assemblyai: ['keyterms_prompt'],
    },
  },
  llm: { base: ['model', 'temperature'], byProvider: {} },
  tts: {
    base: ['model', 'voice', 'language'],
    byProvider: { sarvam: ['target_language_code', 'speaker', 'pitch', 'pace', 'loudness'] },
  },
}

/** The organisers' guide's option 1 voice model; used when the app's cannot run. */
export const DEFAULT_LLM = { provider: 'inference', config: { model: 'openai/gpt-5.4-mini', temperature: 0.4 } }
const DEFAULTS: Record<Section, { provider: string; config: Record<string, unknown> }> = {
  stt: DEFAULT_STT,
  llm: DEFAULT_LLM,
  tts: DEFAULT_TTS,
}

/** The VAD keys the worker reads (anything else is dropped). */
export const VAD_KEYS = [
  'min_silence_duration',
  'min_speech_duration',
  'activation_threshold',
  'prefix_padding_duration',
  'max_buffered_speech',
  'min_endpointing_delay',
  'max_endpointing_delay',
  'min_interruption_words',
  'min_interruption_duration',
  'resume_false_interruption',
  'false_interruption_timeout',
  'turn_detector_version',
]

/** One section, its keys filtered; null when it cannot run. Notes name dropped keys, never values. */
function cleanSection(
  section: Section,
  value: unknown,
  notes: string[],
): { provider: string; config: Record<string, unknown> } | null {
  if (!isRecord(value) || !isText(value.provider) || !isRecord(value.config)) return null
  const provider = value.provider
  // Svara's voice has no model: a language and a voice.
  const needsModel = !(section === 'tts' && provider === 'svara')
  if (needsModel && !isText(value.config.model)) return null
  if (section === 'tts' && !needsModel && !isText(value.config.voice)) return null
  const allowed = [...ALLOWED_KEYS[section].base, ...(ALLOWED_KEYS[section].byProvider[provider] ?? [])]
  const config: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value.config)) {
    if (allowed.includes(key)) config[key] = v
    else notes.push(`${section}_config.config.${key}`)
  }
  return { provider, config }
}

/** The app's choice for a section, cleaned; the default when it is missing or cannot run. */
function section(
  name: Section,
  value: unknown,
  notes: string[],
): Record<string, unknown> {
  const cleaned = value === undefined ? null : cleanSection(name, value, notes)
  if (value !== undefined && !cleaned) notes.push(`${name}_config: cannot run, default used`)
  const chosen: Record<string, unknown> = { ...(cleaned ?? DEFAULTS[name]) }
  // Only the voice model may name fallbacks: models tried in turn if it fails.
  if (name === 'llm' && isRecord(value) && Array.isArray(value.fallbacks)) {
    const fallbacks = value.fallbacks.map((f) => cleanSection('llm', f, notes)).filter((f) => f !== null)
    if (fallbacks.length > 0) chosen.fallbacks = fallbacks
  }
  return chosen
}

/** A section the app chose, cleaned as a web or phone call's is (for calls built outside `buildConfig`). */
export function cleanVoiceSection(
  name: 'stt' | 'llm' | 'tts',
  value: unknown,
  notes: string[] = [],
): Record<string, unknown> {
  return section(name, value, notes)
}

/** Fields the gateway always sets itself: `extra` can never replace them (a stored events URL once diverted every
 * call's events elsewhere), and noise cancellation belongs to the number or the web call, not to this answer. */
const NEVER_FROM_EXTRA = ['allow', 'system_prompt', 'metadata', 'call_event_webhook', 'tools']
const NEVER_SENT = ['noise_cancellation', 'noise_cancellation_provider', 'noise_cancellation_level', 'turn_handling']

/**
 * HeyKoala's config for a call. `notes` receives what was dropped or replaced (key names only), for the log.
 * Standard mode (speech-to-text, a model, a voice) unless `extra` names `model_type: "realtime"` with a runnable
 * `realtime_config`; the other mode's keys are always removed, as a mix leaves the worker unable to start.
 */
export function buildConfig(session: Session, publicUrl: string, notes: string[] = []): Record<string, unknown> {
  const { voice } = session.request
  const own: Record<string, unknown> = {
    allow: true, // always said: false refuses the call
    system_prompt: [
      voice.system,
      gatewayRules(session.specs),
    ].filter(Boolean).join('\n\n'),
    call_event_webhook: {
      webhook_url: `${publicUrl}/v1/voice/events/${session.eventSecret}`,
      // The list form: HeyKoala sends only the events named. busy and no_answer end a call that never connected.
      call_events: ['room_started', 'room_finished', 'participant_joined', 'participant_left', 'busy', 'no_answer'],
    },
    metadata: { call: session.callId },
    tools: session.specs.map((spec) => heyKoalaTool(spec, publicUrl, session.toolSecret)),
  }
  const config: Record<string, unknown> = {
    model_type: 'standard',
    ...own,
    first_message: voice.firstMessage,
    llm_config: section('llm', voice.llm, notes),
    // Both booleans always: an absent one is HeyKoala's default, which is on.
    thinking_sound: voice.thinkingSound,
    background_sound: voice.backgroundSound,
    max_call_duration: voice.maxCallSeconds,
    max_silence_seconds: voice.maxSilenceSeconds,
    stt_config: section('stt', voice.stt, notes),
    tts_config: section('tts', voice.tts, notes),
  }
  if (voice.inactivitySeconds !== undefined && voice.inactivityMessage) {
    config.inactivity_timeout = voice.inactivitySeconds
    config.inactivity_message = voice.inactivityMessage
  }

  const extra = { ...(voice.extra ?? {}) }
  for (const key of NEVER_FROM_EXTRA) {
    if (key in extra) {
      notes.push(`extra.${key}: ignored`)
      delete extra[key]
    }
  }
  for (const key of ['llm_config', 'stt_config', 'tts_config'] as const) {
    if (key in extra) extra[key] = section(key.slice(0, 3) as Section, extra[key], notes)
  }
  if ('vad_config' in extra) {
    const vad: Record<string, unknown> = {}
    if (isRecord(extra.vad_config)) {
      for (const [key, v] of Object.entries(extra.vad_config)) {
        if (VAD_KEYS.includes(key)) vad[key] = v
        else notes.push(`vad_config.${key}`)
      }
    }
    if (Object.keys(vad).length > 0) extra.vad_config = vad
    else delete extra.vad_config
  }

  const merged: Record<string, unknown> = { ...config, ...extra, ...own }
  for (const key of NEVER_SENT) delete merged[key]

  const realtime = merged.realtime_config
  const realtimeRuns = merged.model_type === 'realtime' && isRecord(realtime) && isText(realtime.provider) &&
    isRecord(realtime.config) && isText(realtime.config.voice)
  if (realtimeRuns) {
    for (const key of ['stt_config', 'llm_config', 'tts_config']) delete merged[key]
  } else {
    if (merged.model_type === 'realtime') notes.push('realtime_config: cannot run, standard used')
    merged.model_type = 'standard'
    delete merged.realtime_config
  }
  return merged
}
