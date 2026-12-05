// Calls the app asks the gateway to place (one message to one person). A call's state is held in memory for 15
// minutes; nothing here is written to disk or logged. The number, the message and the secrets are never logged.

import { cleanVoiceSection } from './config.ts'
import type { HeyKoalaAccess } from './heykoala.ts'
import { newSecret, REPLAY_MS, safeEqual } from './sessions.ts'

export const OUTBOUND_MS = 15 * 60 * 1000

export interface OutboundJob {
  callId: string
  heykoala: HeyKoalaAccess
  to: string
  from: string
  trunkId: string
  message: string
  voice?: { llm?: unknown; stt?: unknown; tts?: unknown }
  events?: { url: string; token: string }
}

export interface OutboundCall {
  job: OutboundJob // holds the HeyKoala key and the events token: never log it
  configSecret: string
  eventSecret: string
  config: Record<string, unknown>
  roomName: string | null
  startedAt: number
  expiresAt: number
}

export const TELL_ONLY = 'You are Pixel, an AI assistant from Playverse, calling to pass on one message, which you ' +
  'have just said. If the person asks, say the message again in the same words. You cannot answer anything else, ' +
  'look anything up or change anything: if asked, say you can only pass on this message and they can check ' +
  'Playverse. Keep every reply to one short sentence. When they say goodbye or thank you, say goodbye.'

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const CALL_ID = /^[0-9a-f]{32}$/

/** The call id of a job body, when it is a valid one (so a result can be reported for an invalid job). */
export function jobCallId(body: unknown): string | null {
  return isRecord(body) && typeof body.callId === 'string' && CALL_ID.test(body.callId) ? body.callId : null
}

/** The body as a job, or null. `events.url`'s origin must be one of `allowedOrigins`. */
export function parseOutboundJob(body: unknown, allowedOrigins: string[]): OutboundJob | null {
  if (!isRecord(body)) return null
  const callId = jobCallId(body)
  if (!callId) return null
  const key = body.heykoala
  if (!isRecord(key) || !isText(key.baseUrl) || !isText(key.apiKey)) return null
  try {
    if (new URL(key.baseUrl).protocol !== 'https:') return null
  } catch {
    return null
  }
  const e164 = /^\+\d{8,15}$/
  if (typeof body.to !== 'string' || !e164.test(body.to)) return null
  if (typeof body.from !== 'string' || !e164.test(body.from)) return null
  if (typeof body.trunkId !== 'string' || !/^ST_[A-Za-z0-9]{1,60}$/.test(body.trunkId)) return null
  if (typeof body.message !== 'string' || body.message.trim() === '' || body.message.length > 300) return null
  const job: OutboundJob = {
    callId,
    heykoala: { baseUrl: key.baseUrl, apiKey: key.apiKey },
    to: body.to,
    from: body.from,
    trunkId: body.trunkId,
    message: body.message,
  }
  if (body.voice !== undefined) {
    if (!isRecord(body.voice)) return null
    const { llm, stt, tts } = body.voice
    for (const choice of [llm, stt, tts]) {
      if (choice !== undefined && !isRecord(choice)) return null
    }
    job.voice = { llm, stt, tts }
  }
  if (body.events !== undefined) {
    const ev = body.events
    if (!isRecord(ev) || !isText(ev.url) || typeof ev.token !== 'string') return null
    try {
      if (!allowedOrigins.includes(new URL(ev.url).origin)) return null
    } catch {
      return null
    }
    job.events = { url: ev.url, token: ev.token }
  }
  return job
}

/** HeyKoala's config for an alert call: Pixel says the message, answers nothing else, and the call is short. */
export function buildOutboundConfig(job: OutboundJob, publicUrl: string, eventSecret: string): Record<string, unknown> {
  return {
    allow: true,
    model_type: 'standard',
    first_message: 'Hello, this is Pixel, an AI assistant from Playverse. ' + job.message,
    uninterruptible_greeting: true,
    system_prompt: TELL_ONLY + '\n\nThe message: ' + job.message,
    tools: [],
    llm_config: cleanVoiceSection('llm', job.voice?.llm),
    stt_config: cleanVoiceSection('stt', job.voice?.stt),
    tts_config: cleanVoiceSection('tts', job.voice?.tts),
    thinking_sound: false,
    background_sound: false,
    max_call_duration: 90,
    max_silence_seconds: 10,
    call_event_webhook: {
      webhook_url: `${publicUrl}/v1/voice/outbound-events/${eventSecret}`,
      call_events: ['room_started', 'room_finished', 'participant_joined', 'participant_left', 'busy', 'no_answer'],
    },
    metadata: { call: job.callId },
  }
}

export class OutboundStore {
  private readonly calls = new Map<string, OutboundCall>() // by call id
  private readonly ended = new Map<string, number>() // event secret → until when a repeat is acknowledged

  constructor(private readonly now: () => number = Date.now) {}

  get size(): number {
    return this.calls.size
  }

  has(callId: string): boolean {
    return this.calls.has(callId)
  }

  add(job: OutboundJob, publicUrl: string): OutboundCall {
    const now = this.now()
    const eventSecret = newSecret()
    const call: OutboundCall = {
      job,
      configSecret: newSecret(),
      eventSecret,
      config: buildOutboundConfig(job, publicUrl, eventSecret),
      roomName: null,
      startedAt: now,
      expiresAt: now + OUTBOUND_MS,
    }
    this.calls.set(job.callId, call)
    return call
  }

  drop(callId: string): void {
    this.calls.delete(callId)
  }

  byConfigSecret(secret: string): OutboundCall | null {
    return this.find((call) => safeEqual(call.configSecret, secret))
  }

  byEventSecret(secret: string): OutboundCall | null {
    return this.find((call) => safeEqual(call.eventSecret, secret))
  }

  /** Ends a call: drops it, and remembers its event secret so a repeated end event is acknowledged. */
  end(call: OutboundCall): void {
    this.calls.delete(call.job.callId)
    this.ended.set(call.eventSecret, this.now() + REPLAY_MS)
  }

  endedRecently(secret: string): boolean {
    const now = this.now()
    let found = false
    for (const [known, until] of this.ended) if (safeEqual(known, secret) && until > now) found = true
    return found
  }

  sweep(): void {
    const now = this.now()
    for (const [id, call] of this.calls) if (call.expiresAt <= now) this.calls.delete(id)
    for (const [secret, until] of this.ended) if (until <= now) this.ended.delete(secret)
  }

  private find(matches: (call: OutboundCall) => boolean): OutboundCall | null {
    const now = this.now()
    let found: OutboundCall | null = null
    for (const call of this.calls.values()) if (matches(call) && call.expiresAt > now) found = call
    return found
  }
}
