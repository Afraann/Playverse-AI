// The tool client, with a stubbed fetch: no network.

import assert from 'node:assert/strict'
import { parseOrigins, toolClient } from '../server/toolClient.ts'
import { AgentError } from '../server/errors.ts'
import type { ToolSpec } from '../server/types.ts'

const URL_ = 'http://127.0.0.1:54521/functions/v1/agent-tools'
const TOKEN = 'turn-token-SECRET'
const ALLOWED = ['http://127.0.0.1:54521']
const TOOLS = { url: URL_, token: TOKEN }

const FLOOR: ToolSpec = {
  name: 'get_floor',
  description: 'The PCs and who is on them.',
  input: { type: 'object' },
  risk: 'read',
  label: 'Checking the floor…',
}

interface Captured {
  url: string
  init: RequestInit
  headers: Headers
}

async function withFetch<T>(
  answer: (init: RequestInit) => Response | Promise<Response>,
  run: (sent: Captured[]) => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch
  const sent: Captured[] = []
  globalThis.fetch = ((input: string | URL | Request, init: RequestInit = {}) => {
    sent.push({ url: String(input), init, headers: new Headers(init.headers) })
    return Promise.resolve().then(() => answer(init))
  }) as typeof fetch
  try {
    return await run(sent)
  } finally {
    globalThis.fetch = original
  }
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

const NO_ANSWER = { ok: false, code: 'tool_failed', message: 'The tool did not answer', retryable: true }

const isBadRequest = (e: unknown) => e instanceof AgentError && e.code === 'bad_request'
const isToolsFailed = (e: unknown) => e instanceof AgentError && e.code === 'tools_failed'

Deno.test('refuses a url whose origin is not allowed, before any request', async () => {
  await withFetch(() => json({}), (sent) => {
    assert.throws(() => toolClient({ url: 'https://evil.example/agent-tools', token: TOKEN }, ALLOWED), isBadRequest)
    assert.throws(() => toolClient({ url: 'http://127.0.0.1:54522/agent-tools', token: TOKEN }, ALLOWED), isBadRequest)
    assert.throws(() => toolClient({ url: 'https://127.0.0.1:54521/agent-tools', token: TOKEN }, ALLOWED), isBadRequest)
    assert.throws(() => toolClient({ url: 'not a url', token: TOKEN }, ALLOWED), isBadRequest)
    assert.throws(() => toolClient(TOOLS, []), isBadRequest)
    assert.equal(sent.length, 0)
    return Promise.resolve()
  })
})

Deno.test('the refusal does not carry the token', () => {
  const err = (() => {
    try {
      toolClient({ url: 'https://evil.example/x', token: TOKEN }, ALLOWED)
    } catch (e) {
      return e as Error
    }
  })()
  assert.ok(err)
  assert.equal(err.message.includes(TOKEN), false)
})

Deno.test('parseOrigins reads the comma-separated env value as origins', () => {
  assert.deepEqual(
    parseOrigins(' http://127.0.0.1:54521 , http://host.docker.internal:54521/functions/v1/,, nonsense,https://a.b'),
    ['http://127.0.0.1:54521', 'http://host.docker.internal:54521', 'https://a.b'],
  )
  assert.deepEqual(parseOrigins(undefined), [])
  assert.deepEqual(parseOrigins(''), [])
})

Deno.test('list sends the bearer token with a GET to the url and returns the specs', async () => {
  await withFetch(() => json({ tools: [FLOOR] }), async (sent) => {
    const specs = await toolClient({ url: URL_ + '/', token: TOKEN }, ALLOWED).list()
    assert.deepEqual(specs, [FLOOR])
    assert.equal(sent.length, 1)
    assert.equal(sent[0].url, URL_)
    assert.equal(sent[0].init.method ?? 'GET', 'GET')
    assert.equal(sent[0].headers.get('authorization'), `Bearer ${TOKEN}`)
    assert.equal(sent[0].init.redirect, 'error')
    assert.ok(sent[0].init.signal instanceof AbortSignal)
  })
})

Deno.test('list drops specs whose names a call would refuse', async () => {
  const bad = { ...FLOOR, name: 'Get-Floor' }
  await withFetch(() => json({ tools: [bad, FLOOR] }), async () => {
    assert.deepEqual(await toolClient(TOOLS, ALLOWED).list(), [FLOOR])
  })
})

Deno.test('list throws tools_failed on a non-2xx, a non-JSON or a wrong-shaped answer', async () => {
  for (const answer of [() => json({ tools: [FLOOR] }, 401), () => new Response('<html>'), () => json({ nope: 1 })]) {
    await withFetch(answer, async () => {
      await assert.rejects(toolClient(TOOLS, ALLOWED).list(), isToolsFailed)
    })
  }
})

Deno.test('call POSTs { input } to <url>/<name> with the bearer token and returns the result', async () => {
  const result = { ok: true, data: { free: 2 } }
  await withFetch(() => json(result), async (sent) => {
    const out = await toolClient(TOOLS, ALLOWED).call('get_floor', { zone: 'A' })
    assert.deepEqual(out, result)
    assert.equal(sent[0].url, `${URL_}/get_floor`)
    assert.equal(sent[0].init.method, 'POST')
    assert.equal(sent[0].headers.get('authorization'), `Bearer ${TOKEN}`)
    assert.equal(sent[0].headers.get('content-type'), 'application/json')
    assert.deepEqual(JSON.parse(String(sent[0].init.body)), { input: { zone: 'A' } })
  })
})

Deno.test('call passes through a proposal and an app error, whatever the status', async () => {
  const proposal = {
    ok: true,
    needsConfirmation: { id: 'p1', action: 'pause_session', args: { pc: 12 }, summary: 'Pause PC 12?', spokenYes: true },
  }
  const refused = { ok: false, code: 'forbidden', message: 'Managers only' }
  await withFetch(() => json(proposal), async () => {
    assert.deepEqual(await toolClient(TOOLS, ALLOWED).call('pause_session', { pc: 12 }), proposal)
  })
  await withFetch(() => json(refused, 403), async () => {
    assert.deepEqual(await toolClient(TOOLS, ALLOWED).call('pause_session', { pc: 12 }), refused)
  })
})

Deno.test('call refuses a bad tool name without a request', async () => {
  await withFetch(() => json({ ok: true, data: 1 }), async (sent) => {
    const client = toolClient(TOOLS, ALLOWED)
    for (const name of ['../admin', 'Get_Floor', 'get-floor', '', 'a'.repeat(41), 'x/y']) {
      const out = await client.call(name, {})
      assert.equal(out.ok, false)
      assert.equal(out.ok === false && out.code, 'unknown_tool')
    }
    assert.equal(sent.length, 0)
  })
})

Deno.test('call turns a non-JSON or wrong-shaped answer into tool_failed', async () => {
  for (const answer of [() => new Response('<html>502</html>', { status: 502 }), () => json({ hello: 1 })]) {
    await withFetch(answer, async () => {
      assert.deepEqual(await toolClient(TOOLS, ALLOWED).call('get_floor', {}), NO_ANSWER)
    })
  }
})

Deno.test('call turns a network error into tool_failed', async () => {
  await withFetch(() => Promise.reject(new TypeError('connection refused')), async () => {
    assert.deepEqual(await toolClient(TOOLS, ALLOWED).call('get_floor', {}), NO_ANSWER)
  })
})

// A tool that never answers: fetch waits on the signal, as the real one does.
const hang = (init: RequestInit) =>
  new Promise<Response>((_, reject) => {
    const signal = init.signal!
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })

Deno.test('the timeout path: a tool that never answers becomes tool_failed', async () => {
  await withFetch(hang, async (sent) => {
    const started = Date.now()
    const out = await toolClient(TOOLS, ALLOWED, { timeoutMs: 20 }).call('get_floor', {})
    assert.deepEqual(out, NO_ANSWER)
    assert.ok(Date.now() - started < 2000)
    assert.equal((sent[0].init.signal as AbortSignal).reason?.name, 'TimeoutError')
  })
})

Deno.test('the timeout path: a list that never answers throws tools_failed', async () => {
  await withFetch(hang, async () => {
    await assert.rejects(toolClient(TOOLS, ALLOWED, { timeoutMs: 20 }).list(), isToolsFailed)
  })
})

Deno.test('confirm posts { proposalId, ok } to <url>/_confirm with the bearer header', async () => {
  const done = { ok: true, data: { done: true, message: 'Paused' } }
  await withFetch(() => json(done), async (sent) => {
    const out = await toolClient(TOOLS, ALLOWED).confirm('abc-123', true)
    assert.deepEqual(out, done)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].url, `${URL_}/_confirm`)
    assert.equal(sent[0].init.method, 'POST')
    assert.equal(sent[0].headers.get('Authorization'), `Bearer ${TOKEN}`)
    assert.deepEqual(JSON.parse(String(sent[0].init.body)), { proposalId: 'abc-123', ok: true })
    const declined = await toolClient(TOOLS, ALLOWED).confirm('abc-123', false)
    assert.equal(declined.ok, true)
    assert.deepEqual(JSON.parse(String(sent[1].init.body)), { proposalId: 'abc-123', ok: false })
  })
})

Deno.test('confirm: a non-JSON answer becomes tool_failed', async () => {
  await withFetch(() => new Response('<html>oops</html>', { status: 502 }), async () => {
    assert.deepEqual(await toolClient(TOOLS, ALLOWED).confirm('abc', true), NO_ANSWER)
  })
})

Deno.test('confirm: a tool server that never answers becomes tool_failed', async () => {
  await withFetch(
    (init) => new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('t')))),
    async () => {
      assert.deepEqual(await toolClient(TOOLS, ALLOWED, { timeoutMs: 20 }).confirm('abc', true), NO_ANSWER)
    },
  )
})
