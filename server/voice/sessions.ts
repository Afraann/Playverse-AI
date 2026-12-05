// A call's state, held in memory for the call (20 minutes at most). Nothing here is written to disk or logged.

import type { ConfirmingToolClient } from '../toolClient.ts'
import type { Message, Proposal, ToolSpec, VoiceStartRequest } from '../types.ts'

export const SESSION_MS = 20 * 60 * 1000
export const DEFAULT_TOOL_CALLS = 40
/** How long a repeated config request or end event is answered as the first was. */
export const REPLAY_MS = 10 * 60 * 1000

export interface Session {
  callId: string
  request: VoiceStartRequest // holds the HeyKoala key, the call token and the deep model's key: never log it
  tools: ConfirmingToolClient
  listed: ToolSpec[] // every tool the app listed for this call's tier
  specs: ToolSpec[] // the tools the voice model is given (the app's, chosen by brain, plus the gateway's own)
  toolSecret: string
  eventSecret: string
  configured: boolean
  config: Record<string, unknown> | null // the config answered, replayed word for word if HeyKoala asks again
  roomName: string | null
  toolCalls: number
  openProposal: Proposal | null
  openedAt: number // when openProposal was set, in ms
  deepHistory: Message[]
  startedAt: number
  expiresAt: number
}

/** A random secret: 256 bits, base64url. */
export function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

/** Compares two strings in time that depends only on their length. */
export function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

/** What a session starts from; the rest is the store's. */
export type SessionInit = Pick<Session, 'callId' | 'request' | 'tools' | 'listed' | 'specs'>

export class SessionStore {
  private readonly sessions = new Map<string, Session>()

  constructor(private readonly now: () => number = Date.now) {}

  get size(): number {
    return this.sessions.size
  }

  has(callId: string): boolean {
    return this.sessions.has(callId)
  }

  add(init: SessionInit): Session {
    const now = this.now()
    const session: Session = {
      ...init,
      toolSecret: newSecret(),
      eventSecret: newSecret(),
      configured: false,
      config: null,
      roomName: null,
      toolCalls: 0,
      openProposal: null,
      openedAt: 0,
      deepHistory: [],
      startedAt: now,
      expiresAt: now + SESSION_MS,
    }
    this.sessions.set(session.callId, session)
    return session
  }

  /** By call id; an expired session is dropped and not returned. */
  get(callId: string): Session | null {
    const session = this.sessions.get(callId)
    if (!session) return null
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(callId)
      return null
    }
    return session
  }

  byToolSecret(secret: string): Session | null {
    return this.find((session) => safeEqual(session.toolSecret, secret))
  }

  byEventSecret(secret: string): Session | null {
    return this.find((session) => safeEqual(session.eventSecret, secret))
  }

  drop(callId: string): void {
    this.sessions.delete(callId)
  }

  // ---- what outlives a call for a few minutes: HeyKoala may send the same request again ----

  private readonly ended = new Map<string, number>() // event secret → until when a repeat is acknowledged
  private readonly lineAnswers = new Map<string, { config: Record<string, unknown>; until: number }>() // by room

  /** Ends a call: drops it, and remembers its event secret so a repeated end event is acknowledged, not refused. */
  end(session: Session): void {
    this.sessions.delete(session.callId)
    this.ended.set(session.eventSecret, this.now() + REPLAY_MS)
  }

  /** Whether this event secret belongs to a call that ended in the last few minutes. */
  endedRecently(secret: string): boolean {
    const now = this.now()
    let found = false
    for (const [known, until] of this.ended) if (safeEqual(known, secret) && until > now) found = true
    return found
  }

  /** A phone call's config, kept by room so a retried request gets the same answer and no second call record. */
  rememberLine(roomName: string, config: Record<string, unknown>): void {
    this.lineAnswers.set(roomName, { config, until: this.now() + REPLAY_MS })
  }

  lineAnswer(roomName: string): Record<string, unknown> | null {
    const kept = this.lineAnswers.get(roomName)
    return kept && kept.until > this.now() ? kept.config : null
  }

  /** Drops every expired session and every expired remembered answer. */
  sweep(): void {
    const now = this.now()
    for (const [id, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(id)
    for (const [secret, until] of this.ended) if (until <= now) this.ended.delete(secret)
    for (const [room, kept] of this.lineAnswers) if (kept.until <= now) this.lineAnswers.delete(room)
  }

  // Compares against every session, without stopping at the first match.
  private find(matches: (session: Session) => boolean): Session | null {
    const now = this.now()
    let found: Session | null = null
    for (const session of this.sessions.values()) {
      if (matches(session) && session.expiresAt > now) found = session
    }
    return found
  }
}
