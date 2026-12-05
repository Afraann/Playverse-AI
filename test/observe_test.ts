// The tracing to Zespan, with a stubbed fetch: no network.

import assert from 'node:assert/strict'
import { makeObserver, observerFromEnv, type ProviderLike, type ToolsLike } from '../server/observe.ts'
import type { ProviderConfig, ToolResult } from '../server/types.ts'

const CONFIG: ProviderConfig = {
  kind: 'openai',
  baseUrl: 'https://openrouter.ai/api/v1',
  model: 'anthropic/claude-haiku-5.5',
  apiKey: 'MODEL-KEY',
  onlyProviders: ['amazon-bedrock'],
}

interface Sent {
  url: string
  headers: Record<string, string>
  body: string
}

interface OtlpSpan {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: { key: string; value: Record<string, unknown> }[]
  status: { code?: number; message?: string }
}

/** A fetch that keeps what it was sent and answers as told. */
function fakeFetch(answer: () => Response | Promise<Response> = () => new Response('{}', { status: 202 })) {
  const sent: Sent[] = []
  const fetcher = ((input: string | URL | Request, init?: RequestInit) => {
    sent.push({
      url: String(input),
      headers: init?.headers as Record<string, string>,
      body: String(init?.body),
    })
    return Promise.resolve().then(answer)
  }) as typeof fetch
  return { sent, fetcher }
}

function clock() {
  let ms = 1_700_000_000_000
  return () => (ms += 10)
}

const provider: ProviderLike = {
  complete: () =>
    Promise.resolve({
      text: 'SPOKEN-ANSWER',
      toolCalls: [{ id: 'call_1', name: 'get_floor', input: { station: 'TOOL-INPUT' } }],
      usage: { input: 812, output: 46 },
      servedBy: 'Amazon Bedrock',
    }),
}

function toolsAnswering(result: ToolResult): ToolsLike {
  return {
    list: () =>
      Promise.resolve([{ name: 'get_floor', description: 'd', input: {}, risk: 'read', label: 'Checking the floor…' }]),
    call: () => Promise.resolve(result),
  }
}

const COMPLETE = {
  system: 'SYSTEM-PROMPT',
  messages: [{ role: 'user' as const, text: 'USER-WORDS' }],
  tools: [],
  maxTokens: 600,
  signal: new AbortController().signal,
}

function spansOf(sent: Sent): OtlpSpan[] {
  return JSON.parse(sent.body).resourceSpans[0].scopeSpans[0].spans
}

function attribute(span: OtlpSpan, key: string): unknown {
  const found = span.attributes.find((item) => item.key === key)
  return found && Object.values(found.value)[0]
}

/** One whole turn: the tools listed, a model call, a tool call, and the end. */
async function oneTurn(options: { captureText?: boolean; result?: ToolResult } = {}) {
  const { sent, fetcher } = fakeFetch()
  const observer = makeObserver({ apiKey: 'zsp_test', captureText: options.captureText, fetch: fetcher, now: clock() })
  const trace = observer.turn({ provider: CONFIG, inputKind: 'say', sessionId: 'conversation-7' })
  const tools = trace.tools(toolsAnswering(options.result ?? { ok: true, data: { free: 'TOOL-OUTPUT' } }))
  await tools.list()
  await trace.provider(provider).complete(COMPLETE)
  await tools.call('get_floor', { station: 'TOOL-INPUT' })
  trace.event({ type: 'text', text: 'SPOKEN-ANSWER' })
  trace.event({
    type: 'done',
    history: [],
    outcome: 'answered',
    usage: { input: 812, output: 46, cost: 0.0021 },
    model: CONFIG.model,
    servedBy: 'Amazon Bedrock',
    toolNames: ['get_floor'],
    guard: { verdict: 'off', usage: null, ms: 0 },
    redacted: 0,
  })
  trace.end()
  await observer.flush()
  return { sent, observer, trace }
}

Deno.test('without a key nothing is wrapped and nothing is sent', async () => {
  const { sent, fetcher } = fakeFetch()
  const observer = makeObserver({ fetch: fetcher })
  const trace = observer.turn({ provider: CONFIG, inputKind: 'say' })
  const tools = toolsAnswering({ ok: true, data: 1 })
  assert.equal(observer.enabled, false)
  assert.equal(trace.provider(provider), provider)
  assert.equal(trace.tools(tools), tools)
  trace.end()
  await observer.flush()
  assert.equal(sent.length, 0)
})

Deno.test('the environment turns it on, and text stays off unless asked for', () => {
  const values: Record<string, string> = { ZESPAN_API_KEY: 'zsp_test' }
  assert.equal(observerFromEnv((name) => values[name]).enabled, true)
  assert.equal(observerFromEnv(() => undefined).enabled, false)
  assert.equal(observerFromEnv(() => '  ').enabled, false)
})

Deno.test('a turn is one request to Zespan, with its key in the header', async () => {
  const { sent, observer } = await oneTurn()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].url, 'https://api.zespan.com/v1/traces')
  assert.equal(sent[0].headers['x-api-key'], 'zsp_test')
  assert.equal(sent[0].headers['Content-Type'], 'application/json')
  assert.deepEqual(observer.stats(), { sent: 4, failed: 0, lastProblem: null })

  const resource = JSON.parse(sent[0].body).resourceSpans[0].resource.attributes
  assert.deepEqual(resource[0], { key: 'service.name', value: { stringValue: 'playverse-ai' } })
  assert.deepEqual(resource[1], { key: 'deployment.environment', value: { stringValue: 'development' } })
})

Deno.test('the spans: a turn, with the tools listed, the model call and the tool call under it', async () => {
  const { sent } = await oneTurn()
  const spans = spansOf(sent[0])
  const [turn, list, chat, tool] = spans
  assert.deepEqual(
    spans.map((span) => span.name),
    ['turn', 'list_tools', 'chat anthropic/claude-haiku-5.5', 'execute_tool get_floor'],
  )
  assert.match(turn.traceId, /^[0-9a-f]{32}$/)
  assert.match(turn.spanId, /^[0-9a-f]{16}$/)
  assert.equal(turn.parentSpanId, undefined)
  for (const span of [list, chat, tool]) {
    assert.equal(span.traceId, turn.traceId)
    assert.equal(span.parentSpanId, turn.spanId)
    assert.equal(attribute(span, 'session.id'), 'conversation-7')
  }

  assert.equal(attribute(turn, 'gen_ai.operation.name'), 'invoke_agent')
  assert.equal(attribute(turn, 'gen_ai.agent.name'), 'pixel')
  assert.equal(attribute(turn, 'turn.outcome'), 'answered')
  assert.equal(attribute(turn, 'turn.model_calls'), 1)
  assert.equal(attribute(turn, 'turn.tool_calls'), 1)
  assert.deepEqual(attribute(turn, 'turn.tools'), { values: [{ stringValue: 'get_floor' }] })
  assert.deepEqual(turn.status, {})
  // The turn's total must not read as a model call of its own.
  assert.equal(attribute(turn, 'gen_ai.usage.input_tokens'), undefined)
  assert.equal(attribute(turn, 'gen_ai.request.model'), undefined)

  assert.equal(chat.kind, 3)
  assert.equal(attribute(chat, 'gen_ai.operation.name'), 'chat')
  assert.equal(attribute(chat, 'gen_ai.request.model'), 'anthropic/claude-haiku-5.5')
  assert.equal(attribute(chat, 'gen_ai.provider.name'), undefined)
  assert.equal(attribute(chat, 'server.address'), 'openrouter.ai')
  assert.equal(attribute(chat, 'gen_ai.usage.input_tokens'), 812)
  assert.equal(attribute(chat, 'gen_ai.usage.output_tokens'), 46)
  assert.equal(attribute(chat, 'agent.served_by'), 'Amazon Bedrock')
  assert.equal(BigInt(chat.endTimeUnixNano) - BigInt(chat.startTimeUnixNano), 10_000_000n)

  assert.equal(attribute(tool, 'gen_ai.operation.name'), 'execute_tool')
  assert.equal(attribute(tool, 'gen_ai.tool.name'), 'get_floor')
  assert.equal(attribute(tool, 'agent.tool.ok'), true)
  assert.equal(attribute(tool, 'agent.tool.needs_confirmation'), false)
})

Deno.test('by default no text and no key leaves the server', async () => {
  const { sent } = await oneTurn()
  for (const secret of ['SYSTEM-PROMPT', 'USER-WORDS', 'SPOKEN-ANSWER', 'TOOL-INPUT', 'TOOL-OUTPUT', 'MODEL-KEY']) {
    assert.equal(sent[0].body.includes(secret), false, secret)
  }
})

Deno.test('with text asked for, the prompts, the answer and the tool data are sent; the model key never', async () => {
  const { sent } = await oneTurn({ captureText: true })
  const [turn, , chat, tool] = spansOf(sent[0])
  assert.deepEqual(JSON.parse(attribute(chat, 'gen_ai.system_instructions') as string), [
    { type: 'text', content: 'SYSTEM-PROMPT' },
  ])
  assert.deepEqual(JSON.parse(attribute(chat, 'gen_ai.input.messages') as string), [
    { role: 'user', parts: [{ type: 'text', content: 'USER-WORDS' }] },
  ])
  assert.deepEqual(JSON.parse(attribute(chat, 'gen_ai.output.messages') as string), [
    {
      role: 'assistant',
      parts: [
        { type: 'text', content: 'SPOKEN-ANSWER' },
        { type: 'tool_call', id: 'call_1', name: 'get_floor', arguments: { station: 'TOOL-INPUT' } },
      ],
    },
  ])
  assert.equal(attribute(tool, 'gen_ai.tool.call.arguments'), '{"station":"TOOL-INPUT"}')
  assert.equal(attribute(tool, 'gen_ai.tool.call.result'), '{"ok":true,"data":{"free":"TOOL-OUTPUT"}}')
  assert.equal(attribute(turn, 'turn.answer'), 'SPOKEN-ANSWER')
  assert.equal(sent[0].body.includes('MODEL-KEY'), false)
})

Deno.test('a tool that refuses, and one that asks for a confirmation', async () => {
  const refused = await oneTurn({ result: { ok: false, code: 'not_found', message: 'NO-SUCH-STATION' } })
  const tool = spansOf(refused.sent[0])[3]
  assert.deepEqual(tool.status, { code: 2, message: 'not_found' })
  assert.equal(attribute(tool, 'agent.tool.ok'), false)
  assert.equal(attribute(tool, 'error.type'), 'not_found')
  assert.equal(refused.sent[0].body.includes('NO-SUCH-STATION'), false)

  const proposal = { id: 'p1', action: 'pause_session', args: {}, summary: 'Pause PC 3?', spokenYes: true }
  const asked = await oneTurn({ result: { ok: true, needsConfirmation: proposal } })
  assert.equal(attribute(spansOf(asked.sent[0])[3], 'agent.tool.needs_confirmation'), true)
})

Deno.test('a model call that fails is recorded by its kind and still thrown', async () => {
  const { sent, fetcher } = fakeFetch()
  const observer = makeObserver({ apiKey: 'zsp_test', fetch: fetcher, now: clock() })
  const trace = observer.turn({ provider: { ...CONFIG, model: 'gpt-x' }, inputKind: 'confirmed' })
  const failing: ProviderLike = { complete: () => Promise.reject(new TypeError('SECRET-DETAIL')) }
  await assert.rejects(() => trace.provider(failing).complete(COMPLETE), TypeError)
  trace.event({ type: 'error', code: 'model_failed' })
  trace.end()
  await observer.flush()

  const [turn, chat] = spansOf(sent[0])
  assert.deepEqual(chat.status, { code: 2, message: 'TypeError' })
  assert.equal(attribute(chat, 'gen_ai.provider.name'), 'openrouter.ai')
  assert.deepEqual(turn.status, { code: 2, message: 'model_failed' })
  assert.equal(attribute(turn, 'turn.outcome'), 'error')
  assert.equal(attribute(turn, 'turn.input'), 'confirmed')
  assert.equal(sent[0].body.includes('SECRET-DETAIL'), false)
})

Deno.test('a turn that ends early closes what was open, and is sent once', async () => {
  const { sent, fetcher } = fakeFetch()
  const observer = makeObserver({ apiKey: 'zsp_test', fetch: fetcher, now: clock() })
  const trace = observer.turn({ provider: CONFIG, inputKind: 'say' })
  const waiting = Promise.withResolvers<Awaited<ReturnType<ProviderLike['complete']>>>()
  const call = trace.provider({ complete: () => waiting.promise }).complete(COMPLETE)
  trace.end()
  trace.end()
  waiting.resolve({ text: '', toolCalls: [], usage: { input: 1, output: 1 }, servedBy: null })
  await call
  await observer.flush()

  assert.equal(sent.length, 1)
  const [turn, chat] = spansOf(sent[0])
  assert.equal(attribute(turn, 'turn.outcome'), 'cut_short')
  assert.deepEqual(chat.status, { code: 2, message: 'cut_short' })
  assert.equal(attribute(chat, 'gen_ai.usage.input_tokens'), undefined)
})

Deno.test('Zespan refusing or not answering never breaks a turn, and is said once', async () => {
  const lines: string[] = []
  const refusing = fakeFetch(() => new Response('{"error":"bad key"}', { status: 401 }))
  const observer = makeObserver({ apiKey: 'zsp_wrong', fetch: refusing.fetcher, warn: (line) => lines.push(line) })
  for (let turn = 0; turn < 2; turn += 1) observer.turn({ provider: CONFIG, inputKind: 'say' }).end()
  await observer.flush()
  assert.deepEqual(observer.stats(), { sent: 0, failed: 2, lastProblem: 'HTTP 401' })
  assert.deepEqual(lines, ['zespan: 1 spans not recorded (HTTP 401)'])

  const silent = fakeFetch(() => Promise.reject(new Error('https://api.zespan.com is down')))
  const offline = makeObserver({ apiKey: 'zsp_test', fetch: silent.fetcher, warn: (line) => lines.push(line) })
  offline.turn({ provider: CONFIG, inputKind: 'say' }).end()
  await offline.flush()
  assert.equal(offline.stats().lastProblem, 'no answer')
  assert.equal(lines[1], 'zespan: 1 spans not recorded (no answer)')
})

Deno.test('spans Zespan rejects are counted, and another address can be given', async () => {
  const partial = fakeFetch(() => new Response('{"partialSuccess":{"rejectedSpans":1}}', { status: 202 }))
  const observer = makeObserver({
    apiKey: 'zsp_test',
    baseUrl: 'http://127.0.0.1:4318/',
    environment: 'demo',
    fetch: partial.fetcher,
    warn: () => {},
  })
  observer.turn({ provider: CONFIG, inputKind: 'say' }).end()
  await observer.flush()
  assert.equal(partial.sent[0].url, 'http://127.0.0.1:4318/v1/traces')
  assert.deepEqual(observer.stats(), { sent: 0, failed: 1, lastProblem: 'rejected by Zespan' })
  assert.equal(JSON.parse(partial.sent[0].body).resourceSpans[0].resource.attributes[1].value.stringValue, 'demo')
})

// ---- the retrieval span ----

const RETRIEVAL_DATA = {
  covered: true,
  store: 'guide',
  model: 'embed-model-x',
  timing: { embedMs: 30, searchMs: 12 },
  results: [
    { id: 'doc-a', source: 'a.md', heading: 'H', text: 'CHUNK-TEXT-A', score: 0.82 },
    { id: 'doc-b', source: 'b.md', heading: 'H', text: 'CHUNK-TEXT-B', score: 0.5 },
  ],
}

async function retrievalTurn(options: { captureText?: boolean; result?: ToolResult; kind?: 'retrieval' }) {
  const { sent, fetcher } = fakeFetch()
  const observer = makeObserver({ apiKey: 'zsp_test', captureText: options.captureText, fetch: fetcher, now: clock() })
  const trace = observer.turn({ provider: CONFIG, inputKind: 'say' })
  const tools = trace.tools({
    list: () =>
      Promise.resolve([
        { name: 'search_guide', description: 'd', input: {}, risk: 'read' as const, label: 'l', kind: options.kind },
      ]),
    call: () => Promise.resolve(options.result ?? { ok: true as const, data: RETRIEVAL_DATA }),
  })
  await tools.list()
  await tools.call('search_guide', { query: 'QUERY-WORDS', count: 4 })
  trace.end()
  await observer.flush()
  return sent[0]
}

function retrievalSpans(sent: Sent) {
  return spansOf(sent).filter((span) => span.name.startsWith('retrieval'))
}

Deno.test('a retrieval tool adds a child span with ids and scores, and no text with capture off', async () => {
  const sent = await retrievalTurn({ kind: 'retrieval' })
  const [span] = retrievalSpans(sent)
  const tool = spansOf(sent).find((item) => item.name === 'execute_tool search_guide')!
  assert.equal(retrievalSpans(sent).length, 1)
  assert.equal(span.name, 'retrieval guide')
  assert.equal(span.parentSpanId, tool.spanId)
  assert.equal(attribute(span, 'gen_ai.operation.name'), 'retrieval')
  assert.equal(attribute(span, 'zespan.span_kind'), 'retriever')
  assert.equal(attribute(span, 'gen_ai.data_source.id'), 'guide')
  assert.equal(attribute(span, 'zespan.retrieval.store'), 'guide')
  assert.equal(attribute(span, 'zespan.retrieval.top_k'), 4)
  assert.equal(attribute(span, 'zespan.retrieval.returned'), 2)
  assert.equal(attribute(span, 'zespan.retrieval.empty'), false)
  assert.equal(attribute(span, 'retrieval.covered'), true)
  assert.equal(attribute(span, 'retrieval.embedding_model'), 'embed-model-x')
  assert.equal(attribute(span, 'retrieval.embed_ms'), 30)
  assert.equal(attribute(span, 'retrieval.search_ms'), 12)
  assert.deepEqual(attribute(span, 'zespan.retrieval.doc_ids'), { values: [{ stringValue: 'doc-a' }, { stringValue: 'doc-b' }] })
  assert.deepEqual(attribute(span, 'zespan.retrieval.doc_scores'), { values: [{ stringValue: '0.82' }, { stringValue: '0.5' }] })
  assert.deepEqual(JSON.parse(attribute(span, 'gen_ai.retrieval.documents') as string), [
    { id: 'doc-a', score: 0.82 },
    { id: 'doc-b', score: 0.5 },
  ])
  assert.equal(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano), 42_000_000n)
  assert.equal(attribute(span, 'gen_ai.retrieval.query.text'), undefined)
  assert.ok(!sent.body.includes('QUERY-WORDS'))
  assert.ok(!sent.body.includes('CHUNK-TEXT'))
})

Deno.test('with text on, the query is on the retrieval span and the chunks are not', async () => {
  const sent = await retrievalTurn({ kind: 'retrieval', captureText: true })
  const [span] = retrievalSpans(sent)
  assert.equal(attribute(span, 'gen_ai.retrieval.query.text'), 'QUERY-WORDS')
  assert.ok(!JSON.stringify(span).includes('CHUNK-TEXT'))
})

Deno.test('a malformed result, a failed tool and a tool without a kind add no retrieval span', async () => {
  const malformed: ToolResult[] = [
    { ok: true, data: { covered: 'yes', results: [] } },
    { ok: true, data: { covered: true, results: [{ id: 1, score: 'x' }] } },
    { ok: true, data: { covered: true, results: null } },
    { ok: true, data: null },
    { ok: true, data: 'text' },
  ]
  for (const result of malformed) assert.equal(retrievalSpans(await retrievalTurn({ kind: 'retrieval', result })).length, 0)
  const failed: ToolResult = { ok: false, code: 'unavailable', message: 'm' }
  assert.equal(retrievalSpans(await retrievalTurn({ kind: 'retrieval', result: failed })).length, 0)
  assert.equal(retrievalSpans(await retrievalTurn({})).length, 0)
})

// ---- the guard span, the cost, the streamed call (GA5, GA3) ----

Deno.test('a guard span under the turn, a guardrail, with the verdict, tokens and cost; the words only under capture', async () => {
  for (const captureText of [false, true]) {
    const { sent, fetcher } = fakeFetch()
    const observer = makeObserver({ apiKey: 'zsp_test', captureText, fetch: fetcher, now: clock() })
    const trace = observer.turn({ provider: CONFIG, inputKind: 'say' })
    const guard = trace.guardProvider({
      complete: () =>
        Promise.resolve({
          text: 'off_topic',
          toolCalls: [],
          usage: { input: 31, output: 1, cost: 0.00002 },
          servedBy: null,
        }),
    })
    await guard.complete({ ...COMPLETE, model: 'small/guard', maxTokens: 10 })
    trace.event({
      type: 'done',
      history: [],
      outcome: 'blocked',
      usage: { input: 0, output: 0, cost: null },
      model: CONFIG.model,
      servedBy: null,
      toolNames: [],
      guard: { verdict: 'off_topic', usage: { input: 31, output: 1, cost: 0.00002 }, ms: 40 },
      redacted: 0,
    })
    trace.end()
    await observer.flush()
    const [turn, span] = spansOf(sent[0])
    assert.equal(span.name, 'guard small/guard')
    assert.equal(span.parentSpanId, turn.spanId)
    assert.equal(attribute(span, 'zespan.span_kind'), 'guardrail')
    assert.equal(attribute(span, 'guard.verdict'), 'off_topic')
    assert.equal(attribute(span, 'gen_ai.usage.input_tokens'), 31)
    assert.equal(attribute(span, 'gen_ai.usage.cost'), 0.00002)
    assert.equal(attribute(turn, 'turn.blocked'), true)
    assert.equal(attribute(turn, 'turn.redacted'), 0)
    assert.equal(attribute(turn, 'turn.cost_usd'), undefined)
    assert.equal(sent[0].body.includes('USER-WORDS'), captureText)
  }
})

Deno.test('a failing guard call closes its span as failed and passes the error on', async () => {
  const { sent, fetcher } = fakeFetch()
  const observer = makeObserver({ apiKey: 'zsp_test', fetch: fetcher, now: clock() })
  const trace = observer.turn({ provider: CONFIG, inputKind: 'say' })
  const guard = trace.guardProvider({ complete: () => Promise.reject(new TypeError('SECRET-DETAIL')) })
  await assert.rejects(() => guard.complete({ ...COMPLETE, model: 'small/guard' }), TypeError)
  trace.end()
  await observer.flush()
  const span = spansOf(sent[0])[1]
  assert.equal(attribute(span, 'guard.verdict'), 'failed')
  assert.equal(sent[0].body.includes('SECRET-DETAIL'), false)
})

Deno.test('each model call span carries its cost; the turn carries its cost and redacted count', async () => {
  const { sent } = await oneTurn()
  const spans = spansOf(sent[0])
  const turn = spans[0]
  assert.equal(attribute(turn, 'turn.cost_usd'), 0.0021)
  assert.equal(attribute(turn, 'turn.redacted'), 0)
  assert.equal(attribute(turn, 'turn.blocked'), false)

  const { sent: sent2, fetcher } = fakeFetch()
  const observer = makeObserver({ apiKey: 'zsp_test', fetch: fetcher, now: clock() })
  const trace = observer.turn({ provider: CONFIG, inputKind: 'say' })
  await trace.provider({
    complete: () => Promise.resolve({ text: 'x', toolCalls: [], usage: { input: 1, output: 1, cost: 0.5 }, servedBy: null }),
  }).complete(COMPLETE)
  trace.end()
  await observer.flush()
  assert.equal(attribute(spansOf(sent2[0])[1], 'gen_ai.usage.cost'), 0.5)
})

Deno.test('the traced provider passes stream through and closes its span the same way; none when there is none', async () => {
  const { sent, fetcher } = fakeFetch()
  const observer = makeObserver({ apiKey: 'zsp_test', fetch: fetcher, now: clock() })
  const trace = observer.turn({ provider: CONFIG, inputKind: 'say' })
  const pieces: string[] = []
  const wrapped = trace.provider({
    complete: () => Promise.reject(new Error('no')),
    stream: (_input, onText) => {
      onText('Two ')
      return Promise.resolve({ text: 'Two', toolCalls: [], usage: { input: 8, output: 2, cost: 0.1 }, servedBy: null })
    },
  })
  const out = await wrapped.stream!(COMPLETE, (piece) => pieces.push(piece))
  assert.deepEqual(pieces, ['Two '])
  assert.equal(out.text, 'Two')
  assert.equal(trace.provider({ complete: () => Promise.reject(new Error('no')) }).stream, undefined)
  trace.end()
  await observer.flush()
  const chat = spansOf(sent[0])[1]
  assert.equal(chat.name, 'chat anthropic/claude-haiku-5.5')
  assert.equal(attribute(chat, 'gen_ai.usage.output_tokens'), 2)
  assert.equal(attribute(chat, 'gen_ai.usage.cost'), 0.1)
})
