// HeyKoala's worker, as the gateway uses it: start a web call, list the model providers. The key is sent in the
// `X-API-Key` header and appears nowhere else: not in an error, not in a log line.

export interface HeyKoalaAccess {
  baseUrl: string
  apiKey: string
}

/** Something HeyKoala refused or did not answer. `status` is HTTP's, or 0 for no answer. */
export class VoiceError extends Error {
  readonly code = 'voice_failed'
  constructor(readonly status: number) {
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
