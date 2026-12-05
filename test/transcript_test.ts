// Transcripts: HeyKoala and its storage link are a stubbed fetch, the app's queue is an injected fetch. Nothing leaves
// the machine; every key, link and word here is made up.

import assert from 'node:assert/strict'
import { makeServer } from '../server/main.ts'
import { fetchTranscript, TRANSCRIPT_MAX_CHARS, VoiceError } from '../server/voice/heykoala.ts'

const TOKEN = 'server-token-for-tests'
const HK = 'https://worker.heykoala.ai'
const HK_KEY = 'HEYKOALA-KEY-for-tests'
const STORE = 'https://files.example.test'
const LINK = `${STORE}/t/abc.txt?sig=PRESIGNED-sig-for-tests`
const WORDS = 'Pixel: hello there. Person: thanks, goodbye.'
const QUEUE = 'https://app.example.test/functions/v1/agent-alerts'
const ACCESS = { baseUrl: HK, apiKey: HK_KEY }

interface Seen {
  url: string
  headers: Headers
  init?: RequestInit
}

/** Fakes HeyKoala's /recordings and the storage link. */
async function withFakes(
  body: (seen: Seen[]) => Promise<void>,
  fakes: { recordings?: () => Response; file?: () => Response },
) {
  const seen: Seen[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    seen.push({ url, headers: new Headers(init?.headers), init })
    if (url.startsWith(HK)) return Promise.resolve(fakes.recordings?.() ?? Response.json({ transcript_url: LINK }))
    if (url.startsWith(STORE)) return Promise.resolve(fakes.file?.() ?? new Response(WORDS))
    return Promise.reject(new Error('unexpected'))
  }
  try {
    await body(seen)
  } finally {
    globalThis.fetch = realFetch
  }
}

Deno.test('the text is fetched, and the link is fetched without the API key', async () => {
  await withFakes(async (seen) => {
    assert.equal(await fetchTranscript(ACCESS, 'room-1'), WORDS)
    assert.equal(seen[0].headers.get('X-API-Key'), HK_KEY)
    assert.ok(seen[0].url.endsWith('/recordings?room_name=room-1'))
    assert.ok(seen[1].url.startsWith(STORE))
    assert.equal(seen[1].headers.get('X-API-Key'), null)
    assert.equal(seen[1].init?.redirect, 'error')
  }, {})
})

Deno.test('a 404, a missing or null link, a plain http link and a failing file give null', async () => {
  await withFakes(async () => {
    assert.equal(await fetchTranscript(ACCESS, 'room-1'), null)
  }, { recordings: () => new Response('{}', { status: 404 }) })
  await withFakes(async () => {
    assert.equal(await fetchTranscript(ACCESS, 'room-1'), null)
  }, { recordings: () => Response.json({ recording_url: 'x' }) })
  await withFakes(async () => {
    assert.equal(await fetchTranscript(ACCESS, 'room-1'), null)
  }, { recordings: () => Response.json({ transcript_url: null }) })
  await withFakes(async (seen) => {
    assert.equal(await fetchTranscript(ACCESS, 'room-1'), null)
    assert.equal(seen.length, 1) // the link was never fetched
  }, { recordings: () => Response.json({ transcript_url: 'http://files.example.test/t.txt' }) })
  await withFakes(async () => {
    assert.equal(await fetchTranscript(ACCESS, 'room-1'), null)
  }, { file: () => new Response('gone', { status: 403 }) })
})

Deno.test('another refusal throws, with the key scrubbed', async () => {
  await withFakes(async () => {
    await assert.rejects(
      () => fetchTranscript(ACCESS, 'room-1'),
      (e: unknown) => e instanceof VoiceError && e.status === 500 && !e.detail.includes(HK_KEY),
    )
  }, { recordings: () => new Response(`broken ${HK_KEY}`, { status: 500 }) })
})

Deno.test('the text is cut at 200,000 characters and the rest is not read', async () => {
  let pulled = 0
  const chunk = new TextEncoder().encode('a'.repeat(50000))
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++
      if (pulled > 1000) controller.close() // would be 50 MB: never reached when bounded
      else controller.enqueue(chunk)
    },
  })
  await withFakes(async () => {
    const text = await fetchTranscript(ACCESS, 'room-1')
    assert.equal(text?.length, TRANSCRIPT_MAX_CHARS)
    assert.ok(pulled < 20, `read ${pulled} chunks`)
  }, { file: () => new Response(stream) })
})

interface Queued {
  action: string
  callId?: string
  text?: string | null
}

async function poll(
  transcripts: unknown[],
  fakes: { recordings?: () => Response; file?: () => Response },
  due: unknown = { calls: [] },
) {
  const lines: string[] = []
  const queued: Queued[] = []
  const queueFetch = (_url: string | URL | Request, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body ?? '{}'))
    queued.push(payload)
    if (payload.action === 'due') return Promise.resolve(due instanceof Response ? due : Response.json(due))
    if (payload.action === 'transcripts') return Promise.resolve(Response.json({ calls: transcripts }))
    return Promise.resolve(Response.json({ ok: true }))
  }
  const server = makeServer({
    env: (name) => ({ AGENT_SERVER_TOKEN: TOKEN, VOICE_OUTBOUND_URL: QUEUE } as Record<string, string>)[name],
    log: (line) => lines.push(line),
    fetch: queueFetch as typeof fetch,
  })
  await withFakes(async () => {
    await server.pollOutbound()
  }, fakes)
  return { queued, lines }
}

const callId = () => crypto.randomUUID().replaceAll('-', '')
const entry = (id: string, over: Record<string, unknown> = {}) => ({
  callId: id,
  roomName: 'room-1',
  heykoala: ACCESS,
  ...over,
})

Deno.test('the poller fetches each transcript and reports it; one log line each, without the text or the link', async () => {
  const [a, b] = [callId(), callId()]
  const { queued, lines } = await poll([entry(a), entry(b)], {})
  assert.deepEqual(queued.map((q) => q.action), ['due', 'transcripts', 'transcript', 'transcript'])
  assert.deepEqual(queued[2], { action: 'transcript', callId: a, text: WORDS })
  assert.equal(lines.length, 2)
  const logged = lines.join('\n')
  for (const secret of [WORDS, 'hello', 'PRESIGNED', STORE, HK_KEY, TOKEN]) assert.ok(!logged.includes(secret), secret)
  assert.ok(logged.includes(a) && logged.includes('"event":"transcript"') && logged.includes('saved'))
})

Deno.test('not ready is reported as null and logged as not_ready', async () => {
  const id = callId()
  const { queued, lines } = await poll([entry(id)], { recordings: () => new Response('{}', { status: 404 }) })
  assert.deepEqual(queued[2], { action: 'transcript', callId: id, text: null })
  assert.ok(lines[0].includes('not_ready'))
})

Deno.test('a bad room, a non-https base or a missing key is skipped with null, nothing fetched', async () => {
  const ids = [callId(), callId(), callId()]
  const { queued } = await poll(
    [
      entry(ids[0], { roomName: 'bad room/../x' }),
      entry(ids[1], { heykoala: { baseUrl: 'http://worker.heykoala.ai', apiKey: HK_KEY } }),
      entry(ids[2], { heykoala: { baseUrl: HK } }),
    ],
    { recordings: () => { throw new Error('must not be called') } },
  )
  const reports = queued.filter((q) => q.action === 'transcript')
  assert.deepEqual(reports.map((q) => q.text), [null, null, null])
  assert.deepEqual(reports.map((q) => q.callId), ids)
})

Deno.test('a failing calls step does not stop transcripts', async () => {
  const id = callId()
  const { queued } = await poll([entry(id)], {}, new Response('no', { status: 500 }))
  assert.deepEqual(queued.map((q) => q.action), ['due', 'transcripts', 'transcript'])
  assert.equal(queued[2].text, WORDS)
})

Deno.test('a failing transcripts ask leaves the calls step as it was', async () => {
  const lines: string[] = []
  const queued: string[] = []
  const queueFetch = (_url: string | URL | Request, init?: RequestInit) => {
    const action = JSON.parse(String(init?.body ?? '{}')).action as string
    queued.push(action)
    if (action === 'transcripts') return Promise.resolve(new Response('no', { status: 500 }))
    return Promise.resolve(Response.json(action === 'due' ? { calls: [] } : { ok: true }))
  }
  const server = makeServer({
    env: (name) => ({ AGENT_SERVER_TOKEN: TOKEN, VOICE_OUTBOUND_URL: QUEUE } as Record<string, string>)[name],
    log: (line) => lines.push(line),
    fetch: queueFetch as typeof fetch,
  })
  await server.pollOutbound()
  await server.pollOutbound() // the guard was released: a second round runs
  assert.deepEqual(queued, ['due', 'transcripts', 'due', 'transcripts'])
})
