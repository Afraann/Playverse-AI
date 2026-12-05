// The server, in-process, with a stub OpenAI-compatible model, a stub tool server and a stub Zespan, each a local
// Deno.serve on a free port: no real model, no real key, nothing leaves the machine.

import assert from 'node:assert/strict'
import { makeServer } from '../server/main.ts'
import type { AgentEvent, ProviderConfig, ToolSpec } from '../server/types.ts'

const SERVER_TOKEN = 'server-token-for-tests'
const MODEL_KEY = 'MODEL-KEY-for-tests'
const TOOL_TOKEN = 'TOOL-TOKEN-for-tests'
const SAID = 'Who is on PC 12 right now?'

// ---- stubs ----

interface Stub {
  origin: string
  requests: { path: string; headers: Headers; body: string }[]
  close(): Promise<void>
}

function stub(answer: (req: Request, body: string) => Response | Promise<Response>): Stub {
  const requests: Stub['requests'] = []
  const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (req) => {
    const body = await req.text()
    requests.push({ path: new URL(req.url).pathname, headers: req.headers, body })
    return answer(req, body)
  })
  return { origin: `http://127.0.0.1:${server.addr.port}`, requests, close: () => server.shutdown() }
}

const FLOOR: ToolSpec = {
  name: 'get_floor',
  description: 'The PCs and who is on them.',
  input: { type: 'object' },
  risk: 'read',
  label: 'Checking the floor…',
}

const toolServer = () =>
  stub((req) => {
    if (req.headers.get('Authorization') !== `Bearer ${TOOL_TOKEN}`) return Response.json({}, { status: 401 })
    if (req.method === 'GET') return Response.json({ tools: [FLOOR] })
    return Response.json({ ok: true, data: { pc: 12, who: 'Ravi' } })
  })

const answer = (message: Record<string, unknown>, provider = 'StubProvider') =>
  Response.json({ provider, choices: [{ message }], usage: { prompt_tokens: 40, completion_tokens: 7 } })

/** The model's behaviour is chosen by the model name. */
const modelServer = () =>
  stub(async (_req, text) => {
    const body = JSON.parse(text)
    const sawTool = body.messages.some((m: { role: string }) => m.role === 'tool')
    switch (body.model) {
      case 'reads-then-answers':
        return sawTool
          ? answer({ content: 'Ravi is on PC 12.' })
          : answer({ content: null, tool_calls: [call('c1', 'get_floor')] })
      case 'calls-get-time':
        return answer({ content: null, tool_calls: [call('t1', 'get_time')] })
      case 'just-talks':
        return answer({ content: 'It is about noon.' })
      case 'slow':
        await new Promise((resolve) => setTimeout(resolve, 300))
        return answer({ content: 'Late.' })
      default:
        return Response.json({ error: { message: `upstream said no to ${MODEL_KEY}` } }, { status: 503 })
    }
  })

const call = (id: string, name: string) => ({ id, type: 'function', function: { name, arguments: '{}' } })

// ---- helpers ----

function setup(env: Record<string, string> = {}, toolOrigin = '') {
  const logs: string[] = []
  const server = makeServer({
    env: (name) => ({ AGENT_SERVER_TOKEN: SERVER_TOKEN, ALLOWED_TOOL_ORIGINS: toolOrigin, ...env })[name],
    log: (line) => logs.push(line),
  })
  return { ...server, logs }
}

const provider = (model: string, baseUrl: string): ProviderConfig => ({
  kind: 'openai',
  baseUrl,
  model,
  apiKey: MODEL_KEY,
  onlyProviders: ['amazon-bedrock'],
})

function turnBody(model: string, models: Stub, tools: Stub, extra: Record<string, unknown> = {}) {
  return {
    provider: provider(model, `${models.origin}/api/v1`),
    system: 'You are Pixel.',
    tools: { url: `${tools.origin}/functions/v1/agent-tools`, token: TOOL_TOKEN },
    history: [],
    input: { kind: 'say', text: SAID },
    ...extra,
  }
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`http://agent.test${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SERVER_TOKEN}`, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

/** Reads an SSE body into events, checking every frame's shape on the way. */
async function readFrames(res: Response): Promise<AgentEvent[]> {
  const text = await res.text()
  assert.ok(text.endsWith('\n\n'))
  return text.slice(0, -2).split('\n\n').map((frame) => {
    const match = frame.match(/^event: ([a-z_]+)\ndata: (.+)$/)
    assert.ok(match, `a frame in the wrong shape: ${frame}`)
    const event = JSON.parse(match[2]) as AgentEvent
    assert.equal(event.type, match[1])
    return event
  })
}

async function withStubs(fn: (models: Stub, tools: Stub) => Promise<void>) {
  const models = modelServer()
  const tools = toolServer()
  try {
    await fn(models, tools)
  } finally {
    await models.close()
    await tools.close()
  }
}

// ---- health and the token ----

Deno.test('GET /health answers without a token', async () => {
  const { handler } = setup()
  const res = await handler(new Request('http://agent.test/health'))
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true })
})

Deno.test('every other route needs the token: none, a wrong one, another scheme -> 401 unauthorised', async () => {
  const { handler } = setup()
  const cases: [string, string, Record<string, string>][] = [
    ['POST', '/v1/turn', {}],
    ['POST', '/v1/turn', { Authorization: 'Bearer not-the-token' }],
    ['POST', '/v1/turn', { Authorization: SERVER_TOKEN }],
    ['POST', '/v1/test', { Authorization: `Bearer ${SERVER_TOKEN}x` }],
    ['GET', '/v1/turn', {}],
    ['GET', '/anything', { Authorization: 'Bearer ' }],
    ['POST', '/health', {}],
  ]
  for (const [method, path, headers] of cases) {
    const body = method === 'POST' ? '{}' : null
    const res = await handler(new Request(`http://agent.test${path}`, { method, headers, body }))
    assert.equal(res.status, 401, `${method} ${path}`)
    assert.deepEqual(await res.json(), { code: 'unauthorised' })
  }
})

Deno.test('with no AGENT_SERVER_TOKEN set, nobody gets in', async () => {
  const { handler } = setup({ AGENT_SERVER_TOKEN: '' })
  const headers = { Authorization: 'Bearer ' }
  const res = await handler(new Request('http://agent.test/v1/test', { method: 'POST', headers, body: '{}' }))
  assert.equal(res.status, 401)
})

Deno.test('an unknown route, with the token -> 404', async () => {
  const { handler } = setup()
  const res = await handler(post('/v1/nothing', {}))
  assert.equal(res.status, 404)
})

// ---- POST /v1/turn ----

Deno.test('POST /v1/turn streams the turn as SSE frames, ending in done', async () => {
  await withStubs(async (models, tools) => {
    const { handler, logs } = setup({}, tools.origin)
    const res = await handler(post('/v1/turn', turnBody('reads-then-answers', models, tools)))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('Content-Type'), 'text/event-stream')
    const events = await readFrames(res)
    assert.deepEqual(events.map((e) => e.type), ['thinking', 'tool_start', 'tool_end', 'thinking', 'text', 'done'])
    const done = events.at(-1) as Extract<AgentEvent, { type: 'done' }>
    assert.equal(done.outcome, 'answered')
    assert.equal(done.servedBy, 'StubProvider')
    assert.deepEqual(done.toolNames, ['get_floor'])
    assert.deepEqual(done.usage, { input: 80, output: 14, cost: null })
    // The model got the key; the tool server got the turn token.
    assert.equal(models.requests[0].headers.get('Authorization'), `Bearer ${MODEL_KEY}`)
    assert.equal(tools.requests[0].headers.get('Authorization'), `Bearer ${TOOL_TOKEN}`)
    assert.equal(logs.length, 1)
  })
})

Deno.test('the per-turn log line has the figures, and no text, key or token', async () => {
  await withStubs(async (models, tools) => {
    const { handler, logs } = setup({}, tools.origin)
    await readFrames(await handler(post('/v1/turn', turnBody('reads-then-answers', models, tools))))
    assert.equal(logs.length, 1)
    const line = JSON.parse(logs[0])
    assert.equal(line.model, 'reads-then-answers')
    assert.equal(line.outcome, 'answered')
    assert.deepEqual(line.tools, ['get_floor'])
    assert.deepEqual(line.tokens, { input: 80, output: 14 })
    assert.equal(typeof line.ms, 'number')
    for (const secret of [SAID, 'Ravi', 'You are Pixel', MODEL_KEY, TOOL_TOKEN, SERVER_TOKEN]) {
      assert.ok(!logs[0].includes(secret), `the log line holds ${secret}`)
    }
  })
})

Deno.test('a model that fails ends the stream in an error frame, logged as such', async () => {
  await withStubs(async (models, tools) => {
    const { handler, logs } = setup({}, tools.origin)
    const events = await readFrames(await handler(post('/v1/turn', turnBody('fails', models, tools))))
    assert.deepEqual(events.at(-1), { type: 'error', code: 'model_failed' })
    assert.equal(JSON.parse(logs[0]).outcome, 'error:model_failed')
    assert.ok(!logs[0].includes(MODEL_KEY))
  })
})

Deno.test('a client that hangs up ends the turn once, logged as cancelled', async () => {
  await withStubs(async (models, tools) => {
    const { handler, logs } = setup({}, tools.origin)
    const res = await handler(post('/v1/turn', turnBody('slow', models, tools)))
    const reader = res.body!.getReader()
    await reader.read() // thinking
    await reader.cancel()
    assert.equal(logs.length, 1)
    assert.equal(JSON.parse(logs[0]).outcome, 'cancelled')
    await new Promise((resolve) => setTimeout(resolve, 400)) // let the slow model answer before the stubs close
  })
})

Deno.test('POST /v1/turn refuses a bad body with 400 bad_request', async () => {
  await withStubs(async (models, tools) => {
    const { handler, logs } = setup({}, tools.origin)
    const good = turnBody('just-talks', models, tools)
    const user = { role: 'user', text: 'hi' }
    const cases: [string, unknown][] = [
      ['not JSON', '{nope'],
      ['an array', [good]],
      ['no provider', { ...good, provider: undefined }],
      ['no system', { ...good, system: undefined }],
      ['no tools', { ...good, tools: undefined }],
      ['no history', { ...good, history: undefined }],
      ['no input', { ...good, input: undefined }],
      ['a provider without a key', { ...good, provider: { ...good.provider, apiKey: undefined } }],
      ['an unknown provider kind', { ...good, provider: { kind: 'magic', model: 'm' } }],
      ['bedrock, not built', { ...good, provider: { kind: 'bedrock', region: 'us-east-1', model: 'm' } }],
      ['history over 60', { ...good, history: Array(61).fill(user) }],
      ['a message with no role', { ...good, history: [{ text: 'hi' }] }],
      ['say over 500 characters', { ...good, input: { kind: 'say', text: 'x'.repeat(501) } }],
      ['empty say', { ...good, input: { kind: 'say', text: '' } }],
      ['confirmed without ok', { ...good, input: { kind: 'confirmed', toolCallId: 'c1', message: 'done' } }],
      ['an unknown input kind', { ...good, input: { kind: 'shout', text: 'hi' } }],
      ['a bad limit', { ...good, limits: { modelCalls: -1 } }],
      ['an unknown limit', { ...good, limits: { forever: 1 } }],
      ['a tool URL outside the allowlist', { ...good, tools: { url: 'https://evil.example/t', token: TOOL_TOKEN } }],
      ['a tool URL that is not a URL', { ...good, tools: { url: 'not a url', token: TOOL_TOKEN } }],
    ]
    for (const [name, body] of cases) {
      const res = await handler(post('/v1/turn', body))
      assert.equal(res.status, 400, name)
      assert.deepEqual(await res.json(), { code: 'bad_request' }, name)
    }
    assert.equal(models.requests.length, 0)
    assert.equal(tools.requests.length, 0)
    assert.equal(logs.length, 0)
  })
})

Deno.test('POST /v1/turn takes exactly 60 messages of history and 500 characters of say', async () => {
  await withStubs(async (models, tools) => {
    const { handler } = setup({}, tools.origin)
    const history = Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `m${i}` }))
    const body = turnBody('just-talks', models, tools, { history, input: { kind: 'say', text: 'x'.repeat(500) } })
    const events = await readFrames(await handler(post('/v1/turn', body)))
    assert.equal(events.at(-1)?.type, 'done')
  })
})

// ---- POST /v1/test ----

Deno.test('POST /v1/test: the model calls get_time -> ok, servedBy, ms', async () => {
  await withStubs(async (models) => {
    const { handler } = setup()
    const res = await handler(post('/v1/test', { provider: provider('calls-get-time', `${models.origin}/api/v1`) }))
    assert.equal(res.status, 200)
    const result = await res.json()
    assert.equal(result.ok, true)
    assert.equal(result.servedBy, 'StubProvider')
    assert.equal(typeof result.ms, 'number')
    const sent = JSON.parse(models.requests[0].body)
    assert.deepEqual(sent.tools.map((t: { function: { name: string } }) => t.function.name), ['get_time'])
    assert.deepEqual(sent.provider, { only: ['amazon-bedrock'], allow_fallbacks: false })
  })
})

Deno.test('POST /v1/test: the model answers without the tool -> no_tool_call', async () => {
  await withStubs(async (models) => {
    const { handler } = setup()
    const res = await handler(post('/v1/test', { provider: provider('just-talks', `${models.origin}/api/v1`) }))
    assert.deepEqual(await res.json(), { ok: false, code: 'no_tool_call' })
  })
})

Deno.test('POST /v1/test: the model fails -> model_failed, with only the HTTP status as detail', async () => {
  await withStubs(async (models) => {
    const { handler, logs } = setup()
    const res = await handler(post('/v1/test', { provider: provider('fails', `${models.origin}/api/v1`) }))
    const text = await res.text()
    assert.deepEqual(JSON.parse(text), { ok: false, code: 'model_failed', detail: '503' })
    assert.ok(!text.includes(MODEL_KEY) && !text.includes('upstream'))
    assert.ok(!logs.join('\n').includes(MODEL_KEY))
  })
})

Deno.test('POST /v1/test: an unreachable model -> model_failed, no detail', async () => {
  const models = modelServer()
  const gone = models.origin
  await models.close()
  const { handler } = setup()
  const res = await handler(post('/v1/test', { provider: provider('calls-get-time', `${gone}/api/v1`) }))
  assert.deepEqual(await res.json(), { ok: false, code: 'model_failed' })
})

Deno.test('POST /v1/test refuses a bad body with 400 bad_request', async () => {
  const { handler } = setup()
  for (const body of ['{nope', {}, { provider: { kind: 'openai', model: 'm' } }]) {
    const res = await handler(post('/v1/test', body))
    assert.equal(res.status, 400)
    assert.deepEqual(await res.json(), { code: 'bad_request' })
  }
})

// ---- tracing ----

const zespanStub = () => stub(() => Response.json({}, { status: 200 }))

Deno.test('tracing: with no ZESPAN_API_KEY nothing goes to Zespan', async () => {
  const zespan = zespanStub()
  try {
    await withStubs(async (models, tools) => {
      const { handler, observer } = setup({ ZESPAN_BASE_URL: zespan.origin }, tools.origin)
      assert.equal(observer.enabled, false)
      const body = turnBody('reads-then-answers', models, tools)
      await readFrames(await handler(post('/v1/turn', body, { 'X-Session-Id': 'conv-1' })))
      await handler(post('/v1/test', { provider: provider('calls-get-time', `${models.origin}/api/v1`) }))
      await observer.flush()
    })
    assert.equal(zespan.requests.length, 0)
  } finally {
    await zespan.close()
  }
})

Deno.test('tracing: with a key, one trace per turn, with the session id and no text, key or token', async () => {
  const zespan = zespanStub()
  try {
    await withStubs(async (models, tools) => {
      const env = { ZESPAN_API_KEY: 'zespan-test-key', ZESPAN_BASE_URL: zespan.origin }
      const { handler, observer } = setup(env, tools.origin)
      assert.equal(observer.enabled, true)
      const session = 'conv-7f3a:2026.12'
      const body = turnBody('reads-then-answers', models, tools)
      await readFrames(await handler(post('/v1/turn', body, { 'X-Session-Id': session })))
      await observer.flush()
      assert.equal(zespan.requests.length, 1)
      const sent = zespan.requests[0]
      assert.equal(sent.path, '/v1/traces')
      assert.ok(sent.body.includes(session))
      assert.ok(sent.body.includes('get_floor'))
      for (const secret of [SAID, 'Ravi', MODEL_KEY, TOOL_TOKEN, SERVER_TOKEN]) {
        assert.ok(!sent.body.includes(secret), `the trace holds ${secret}`)
      }

      // POST /v1/test is not traced; a session id in the wrong shape is left out.
      await handler(post('/v1/test', { provider: provider('calls-get-time', `${models.origin}/api/v1`) }))
      const second = turnBody('just-talks', models, tools)
      await readFrames(await handler(post('/v1/turn', second, { 'X-Session-Id': 'bad id!' })))
      await observer.flush()
      assert.equal(zespan.requests.length, 2)
      assert.ok(!zespan.requests[1].body.includes('bad id!'))
    })
  } finally {
    await zespan.close()
  }
})

// ---- a typed turn against the fake tools ----

import { handler as fakeToolsHandler } from './fake-tools.ts'

/** A scripted model: asks for a tool first, then answers once it has seen a tool result. */
function scriptedModel(firstTool: { name: string; args: Record<string, unknown> }) {
  return stub((_req, text) => {
    const body = JSON.parse(text)
    const sawTool = body.messages.some((m: { role: string }) => m.role === 'tool')
    if (sawTool || body.messages.some((m: { content?: string }) => m.content === 'Done')) {
      return answer({ content: 'All done.' })
    }
    return answer({
      content: null,
      tool_calls: [{
        id: 'c1',
        type: 'function',
        function: { name: firstTool.name, arguments: JSON.stringify(firstTool.args) },
      }],
    })
  })
}

async function withFakeTools(fn: (tools: { origin: string }) => Promise<void>) {
  const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, fakeToolsHandler)
  try {
    await fn({ origin: `http://127.0.0.1:${server.addr.port}` })
  } finally {
    await server.shutdown()
  }
}

const fakeToolsBody = (models: Stub, tools: { origin: string }, extra: Record<string, unknown> = {}) => ({
  ...turnBody('scripted', models, tools as Stub),
  tools: { url: `${tools.origin}/functions/v1/agent-tools`, token: 'chat-token-for-tests' },
  ...extra,
})

Deno.test('a typed turn with both headers calls search_guide and ends answered, tool message in the history', async () => {
  const zespan = zespanStub()
  const models = scriptedModel({ name: 'search_guide', args: { query: 'how do I take a payment' } })
  try {
    await withFakeTools(async (tools) => {
      const env = { ZESPAN_API_KEY: 'zespan-test-key', ZESPAN_BASE_URL: zespan.origin }
      const { handler, observer } = setup(env, tools.origin)
      const res = await handler(
        post('/v1/turn', fakeToolsBody(models, tools), { 'X-Session-Id': 'conv-1', 'X-User-Id': 'user-9f2:a' }),
      )
      const events = await readFrames(res)
      const done = events.find((e) => e.type === 'done')
      assert.ok(done && done.type === 'done')
      assert.equal(done.outcome, 'answered')
      assert.deepEqual(done.toolNames, ['search_guide'])
      const toolMessage = done.history.find((m) => m.role === 'tool')
      assert.ok(toolMessage && toolMessage.role === 'tool' && toolMessage.name === 'search_guide')
      await observer.flush()
      assert.ok(zespan.requests[0].body.includes('user-9f2:a'))
    })
  } finally {
    await models.close()
    await zespan.close()
  }
})

Deno.test('a typed action turn ends confirm; the confirmed turn after it ends answered', async () => {
  const models = scriptedModel({ name: 'pause_session', args: { pc: 3 } })
  try {
    await withFakeTools(async (tools) => {
      const { handler } = setup({}, tools.origin)
      const first = await readFrames(await handler(post('/v1/turn', fakeToolsBody(models, tools))))
      const confirm = first.find((e) => e.type === 'confirm')
      const done = first.find((e) => e.type === 'done')
      assert.ok(confirm && confirm.type === 'confirm')
      assert.ok(done && done.type === 'done')
      assert.equal(done.outcome, 'confirm')

      const next = fakeToolsBody(models, tools, {
        history: done.history,
        input: { kind: 'confirmed', toolCallId: confirm.toolCallId, ok: true, message: 'Done' },
      })
      const second = await readFrames(await handler(post('/v1/turn', next)))
      const end = second.find((e) => e.type === 'done')
      assert.ok(end && end.type === 'done')
      assert.equal(end.outcome, 'answered')
    })
  } finally {
    await models.close()
  }
})

Deno.test('a bad X-User-Id is ignored: the turn still answers and the id is not on the trace', async () => {
  const zespan = zespanStub()
  const models = scriptedModel({ name: 'search_guide', args: { query: 'start a timer' } })
  try {
    await withFakeTools(async (tools) => {
      const env = { ZESPAN_API_KEY: 'zespan-test-key', ZESPAN_BASE_URL: zespan.origin }
      const { handler, observer } = setup(env, tools.origin)
      for (const bad of ['bad id!', 'x'.repeat(65)]) {
        const events = await readFrames(
          await handler(post('/v1/turn', fakeToolsBody(models, tools), { 'X-User-Id': bad })),
        )
        const done = events.find((e) => e.type === 'done')
        assert.ok(done && done.type === 'done' && done.outcome === 'answered')
      }
      await observer.flush()
      assert.equal(zespan.requests.length, 2)
      for (const sent of zespan.requests) {
        assert.ok(!sent.body.includes('bad id!'))
        assert.ok(!sent.body.includes('xxxxxxxx'))
        assert.ok(!sent.body.includes('user.id'))
      }
    })
  } finally {
    await models.close()
    await zespan.close()
  }
})
