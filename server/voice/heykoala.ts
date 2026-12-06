// HeyKoala's worker, as the gateway uses it: start a web call, list the model providers, connect and remove a phone
// number. The key is sent in the `X-API-Key` header and appears nowhere else: not in an error, not in a log line.

export interface HeyKoalaAccess {
  baseUrl: string
  apiKey: string
}

/** Something HeyKoala refused or did not answer. `status` is HTTP's, or 0 for no answer. */
export class VoiceError extends Error {
  readonly code = 'voice_failed'
  constructor(readonly status: number, readonly detail = '') {
    super(`voice_failed: ${status}`)
    this.name = 'VoiceError'
  }
}

const TIMEOUT_MS = 10000
// K0: /webCall took up to 8 s and once over 10 s, so starting a call gets longer.
const START_TIMEOUT_MS = 20000

async function send(
  access: HeyKoalaAccess,
  path: string,
  init: { method: string; body?: string },
  timeoutMs: number,
): Promise<unknown> {
  let res: Response
  try {
    res = await fetch(`${access.baseUrl.replace(/\/+$/, '')}${path}`, {
      method: init.method,
      body: init.body,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'X-API-Key': access.apiKey, 'Content-Type': 'application/json' },
    })
  } catch {
    throw new VoiceError(0)
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {})
    throw new VoiceError(res.status)
  }
  try {
    return await res.json()
  } catch {
    throw new VoiceError(0)
  }
}

/** POST /webCall: the browser joins the room with `token`. */
export async function startWebCall(
  access: HeyKoalaAccess,
  participant: { name: string; identity: string },
  webhookUrl: string,
  metadata: Record<string, unknown>,
  timeoutMs = START_TIMEOUT_MS,
): Promise<{ token: string; roomName: string }> {
  const body = await send(access, '/webCall', {
    method: 'POST',
    body: JSON.stringify({
      participant_name: participant.name,
      participant_identity: participant.identity,
      webhook_url: webhookUrl,
      metadata,
      noise_cancellation: true,
      noise_cancellation_provider: 'krisp_viva',
      noise_cancellation_level: 75,
    }),
  }, timeoutMs) as { token?: unknown; room_name?: unknown } | null
  if (typeof body?.token !== 'string' || typeof body?.room_name !== 'string' || !body.token || !body.room_name) {
    throw new VoiceError(0)
  }
  return { token: body.token, roomName: body.room_name }
}

/** GET /providers?type=llm: the names of the model providers this key can use. */
export async function listProviders(access: HeyKoalaAccess, timeoutMs = TIMEOUT_MS): Promise<string[]> {
  const body = await send(access, '/providers?type=llm', { method: 'GET' }, timeoutMs)
  const list = Array.isArray(body) ? body : (body as { providers?: unknown } | null)?.providers
  if (!Array.isArray(list)) return []
  const names: string[] = []
  for (const item of list) {
    if (typeof item === 'string') names.push(item)
    else if (item && typeof item === 'object') {
      const entry = item as Record<string, unknown>
      const name = entry.name ?? entry.provider ?? entry.id
      if (typeof name === 'string') names.push(name)
    }
  }
  return names
}

const INBOUND_TIMEOUT_MS = 15000
export const INBOUND_PROVIDERS = ['plivo', 'twilio', 'telnyx', 'piopiy-unlimited', 'piopiy-perminute']

/** HeyKoala's own words for a refusal, as text: its `detail` or `message`, else the body's start (a 5xx may be HTML). */
async function refusalText(res: Response, apiKey: string): Promise<string> {
  let raw = ''
  try {
    raw = await res.text()
  } catch { /* no body */ }
  let text = raw
  try {
    const body = JSON.parse(raw) as Record<string, unknown> | null
    const said = body?.detail ?? body?.message
    if (typeof said === 'string') text = said
  } catch { /* not JSON: keep the text */ }
  return apiKey ? text.replaceAll(apiKey, '[key]') : text
}

/** A refusal with HeyKoala's words, short. A number HeyKoala already holds is said plainly, with its trunk's id. */
async function refusal(res: Response, apiKey: string): Promise<VoiceError> {
  const text = await refusalText(res, apiKey)
  if (/conflicting inbound sip trunk/i.test(text)) {
    // The id may come backslash-escaped inside JSON text, so the match is not anchored.
    const trunk = text.match(/(ST_[A-Za-z0-9]+)/)?.[1]
    return new VoiceError(
      res.status,
      `already_registered: this number is already connected at HeyKoala${trunk ? ` under trunk ${trunk}` : ''}. ` +
        'Remove that connection first (it needs its dispatch rule id), or ask the organisers to remove it.',
    )
  }
  return new VoiceError(res.status, text.slice(0, 200))
}

/** Settings that belong to the number, not to a call: HeyKoala keeps them in the number's dispatch rule. */
export const LINE_SETTINGS = {
  // Krisp's voice isolation, tuned for phone callers: removes a café's noise and other voices nearby.
  noise_cancellation: true,
  noise_cancellation_provider: 'krisp_viva',
  noise_cancellation_level: 75,
  // No "This call may be recorded…" before the greeting (the partner, 6 December): the greeting is the first thing heard.
  // HeyKoala still records calls (room_finished carries the links).
  recording_disclosure: false,
}

async function inbound(access: HeyKoalaAccess, method: string, path: string, body?: unknown): Promise<Response> {
  try {
    return await fetch(`${access.baseUrl.replace(/\/+$/, '')}${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(INBOUND_TIMEOUT_MS),
      headers: { 'X-API-Key': access.apiKey, 'Content-Type': 'application/json' },
    })
  } catch {
    throw new VoiceError(0)
  }
}

/**
 * DELETE /inbound/{trunk}/{rule}: a number that is already gone (404) counts as removed, and so does a 500 saying
 * the dispatch rule is not found or does not exist (the rule was gone; the trunk is still removed).
 */
export async function removeInbound(access: HeyKoalaAccess, trunkId: string, ruleId: string): Promise<void> {
  const res = await inbound(access, 'DELETE', `/inbound/${encodeURIComponent(trunkId)}/${encodeURIComponent(ruleId)}`)
  if (res.ok || res.status === 404) {
    await res.body?.cancel().catch(() => {})
    return
  }
  if (res.status === 500) {
    const text = (await refusalText(res, access.apiKey)).toLowerCase()
    if (text.includes('dispatch rule') && (text.includes('not found') || text.includes('does not exist'))) return
    throw new VoiceError(500, text.slice(0, 200))
  }
  throw await refusal(res, access.apiKey)
}

/**
 * POST /inbound/configure: points a phone number at the webhook; keep both ids to change or remove it later. Each
 * call makes a new SIP trunk, so it is never called for a number HeyKoala already holds (that is refused as
 * `already_registered`): remove the old connection first.
 */
export async function configureInbound(
  access: HeyKoalaAccess,
  phoneNumber: string,
  webhookUrl: string,
  provider: string,
): Promise<{ trunkId: string; ruleId: string }> {
  const res = await inbound(access, 'POST', '/inbound/configure', {
    phone_number: phoneNumber,
    webhook_url: webhookUrl,
    provider,
    ...LINE_SETTINGS,
  })
  if (res.status !== 200 && res.status !== 201) throw await refusal(res, access.apiKey)
  let body: { sip_trunk_id?: unknown; dispatch_rule_id?: unknown } | null = null
  try {
    body = await res.json()
  } catch { /* handled below */ }
  if (typeof body?.sip_trunk_id !== 'string' || typeof body?.dispatch_rule_id !== 'string') throw new VoiceError(0)
  return { trunkId: body.sip_trunk_id, ruleId: body.dispatch_rule_id }
}

const TRANSCRIPT_LINK_TIMEOUT_MS = 15000
export const TRANSCRIPT_MAX_CHARS = 200000

/** Reads a body as text, stopping once `max` characters are held; the rest is never buffered. */
async function readBounded(res: Response, max: number): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (text.length < max) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return text.slice(0, max)
}

/**
 * The words of a finished call: GET /recordings?room_name= gives a presigned https link to a text file, which is
 * fetched (without the API key: it is a storage link, not HeyKoala's API) and its text kept, never the link.
 * null: not ready (404, no link, a link that does not answer 200). Other refusals throw VoiceError.
 */
export async function fetchTranscript(access: HeyKoalaAccess, roomName: string): Promise<string | null> {
  let res: Response
  try {
    res = await fetch(`${access.baseUrl.replace(/\/+$/, '')}/recordings?room_name=${encodeURIComponent(roomName)}`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'X-API-Key': access.apiKey },
    })
  } catch {
    throw new VoiceError(0)
  }
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {})
    return null
  }
  if (res.status !== 200) throw await refusal(res, access.apiKey)
  let link: unknown
  try {
    link = ((await res.json()) as Record<string, unknown> | null)?.transcript_url
  } catch {
    throw new VoiceError(0)
  }
  if (typeof link !== 'string' || !link) return null
  let url: URL
  try {
    url = new URL(link)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  let file: Response
  try {
    file = await fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(TRANSCRIPT_LINK_TIMEOUT_MS) })
  } catch {
    return null
  }
  if (file.status !== 200) {
    await file.body?.cancel().catch(() => {})
    return null
  }
  try {
    return await readBounded(file, TRANSCRIPT_MAX_CHARS)
  } catch {
    return null
  }
}

const CALL_TIMEOUT_MS = 20000

/**
 * POST /call: HeyKoala rings `to` from `from` over the organisers' trunk and fetches the call's config from
 * `webhookUrl`. A 2xx with `failed > 0` or a first result that did not succeed is a failure, with HeyKoala's words.
 */
export async function placeCall(
  access: HeyKoalaAccess,
  call: { to: string; from: string; trunkId: string; webhookUrl: string },
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<{ roomName: string | null }> {
  let res: Response
  try {
    res = await fetch(`${access.baseUrl.replace(/\/+$/, '')}/call`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'X-API-Key': access.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone_numbers: [call.to],
        from_number: call.from,
        sip_trunk_id: call.trunkId,
        webhook_url: call.webhookUrl,
        ...LINE_SETTINGS,
      }),
    })
  } catch {
    throw new VoiceError(0)
  }
  if (res.status < 200 || res.status > 299) throw await refusal(res, access.apiKey)
  let body: Record<string, unknown> | null = null
  try {
    body = await res.json()
  } catch {
    throw new VoiceError(0)
  }
  const results = Array.isArray(body?.results) ? body.results as unknown[] : []
  const first = (results[0] ?? null) as Record<string, unknown> | null
  if (!body || Number(body.failed) > 0 || first?.success === false) {
    const said = first?.error ?? first?.message
    const text = typeof said === 'string' ? said : ''
    throw new VoiceError(res.status, (access.apiKey ? text.replaceAll(access.apiKey, '[key]') : text).slice(0, 200))
  }
  const room = first?.room_name
  return { roomName: typeof room === 'string' && room ? room : null }
}
