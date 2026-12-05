// The OpenAI-compatible provider, with a stubbed fetch: no network.

import assert from 'node:assert/strict'
import { openaiProvider } from '../server/providers/openai.ts'
import { makeProvider, ProviderError } from '../server/providers/index.ts'
import { AgentError } from '../server/errors.ts'
import type { Message, ProviderConfig, ToolSpec } from '../server/types.ts'

const KEY = 'sk-or-SECRET-KEY'

const CONFIG: Extract<ProviderConfig, { kind: 'openai' }> = {
  kind: 'openai',
  baseUrl: 'https://openrouter.ai/api/v1',
  model: 'anthropic/claude-haiku-5.5',
  apiKey: KEY,
}

const TOOLS: ToolSpec[] = [{
  name: 'get_floor',
  description: 'The PCs and who is on them.',
  input: { type: 'object', properties: { zone: { type: 'string' } } },
  risk: 'read',
  label: 'Checking the floor…',
}]

interface Captured {
  url: string
  headers: Headers
  body: Record<string, unknown>
}

async function withFetch<T>(
  answer: () => Response,
  run: (sent: Captured[]) => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch
  const sent: Captured[] = []
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    sent.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    })
    return Promise.resolve(answer())
  }) as typeof fetch
  try {
    return await run(sent)
  } finally {
    globalThis.fetch = original
  }
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

const OK = {
  provider: 'Amazon Bedrock',
  choices: [{ message: { content: 'Two PCs are free.', tool_calls: [] } }],
  usage: { prompt_tokens: 120, completion_tokens: 9 },
}

const call = (config = CONFIG, messages: Message[] = [{ role: 'user', text: 'Hi' }], tools = TOOLS) =>
  openaiProvider(config).complete({
    system: 'You are Pixel.',
    messages,
    tools,
    maxTokens: 400,
    signal: new AbortController().signal,
  })

Deno.test('maps the history, tools and settings to a chat completions request', async () => {
  const history: Message[] = [
    { role: 'user', text: 'Pause PC 12' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'get_floor', input: { zone: 'A' } }] },
    { role: 'tool', toolCallId: 'c1', name: 'get_floor', result: { ok: true, data: { free: 2 } } },
    { role: 'assistant', text: 'Two are free.' },
    { role: 'user', text: 'Thanks' },
  ]
  await withFetch(() => json(OK), async (sent) => {
    await call(CONFIG, history)
    assert.equal(sent.length, 1)
    const { url, headers, body } = sent[0]
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions')
    assert.equal(headers.get('authorization'), `Bearer ${KEY}`)
    assert.equal(headers.get('http-referer'), null)
    assert.equal(headers.get('x-title'), null)
    assert.equal(body.model, 'anthropic/claude-haiku-5.5')
    assert.equal(body.tool_choice, 'auto')
    assert.equal(body.max_tokens, 400)
    assert.equal(body.temperature, 0.2)
    assert.deepEqual(body.messages, [
      { role: 'system', content: 'You are Pixel.' },
      { role: 'user', content: 'Pause PC 12' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_floor', arguments: '{"zone":"A"}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: '{"ok":true,"data":{"free":2}}' },
      { role: 'assistant', content: 'Two are free.' },
      { role: 'user', content: 'Thanks' },
    ])
    assert.deepEqual(body.tools, [{
      type: 'function',
      function: {
        name: 'get_floor',
        description: 'The PCs and who is on them.',
        parameters: { type: 'object', properties: { zone: { type: 'string' } } },
      },
    }])
  })
})

Deno.test('maps the answer back: text, tool calls, usage and who served it', async () => {
  const answer = {
    provider: 'Amazon Bedrock',
    choices: [{
      message: {
        content: null,
        tool_calls: [
          { id: 't1', type: 'function', function: { name: 'get_floor', arguments: '{"zone":"B"}' } },
          { id: 't2', type: 'function', function: { name: 'get_time', arguments: '' } },
        ],
      },
    }],
    usage: { prompt_tokens: 300, completion_tokens: 25 },
  }
  await withFetch(() => json(answer), async () => {
    const out = await call()
    assert.deepEqual(out, {
      text: '',
      toolCalls: [
        { id: 't1', name: 'get_floor', input: { zone: 'B' } },
        { id: 't2', name: 'get_time', input: {} },
      ],
      usage: { input: 300, output: 25, cost: null },
      servedBy: 'Amazon Bedrock',
    })
  })
})

Deno.test('servedBy is null when the answer does not name a provider', async () => {
  const { provider: _, ...noProvider } = OK
  await withFetch(() => json(noProvider), async () => {
    const out = await call()
    assert.equal(out.servedBy, null)
    assert.equal(out.text, 'Two PCs are free.')
    assert.deepEqual(out.toolCalls, [])
  })
})

Deno.test('the provider pin is sent only when onlyProviders is set', async () => {
  await withFetch(() => json(OK), async (sent) => {
    await call()
    assert.equal('provider' in sent[0].body, false)
    await call({ ...CONFIG, onlyProviders: ['amazon-bedrock'] })
    assert.deepEqual(sent[1].body.provider, { only: ['amazon-bedrock'], allow_fallbacks: false })
  })
})

Deno.test('arguments that do not parse become __invalid', async () => {
  const answer = {
    choices: [{
      message: {
        content: 'Let me check.',
        tool_calls: [
          { id: 'b1', type: 'function', function: { name: 'get_floor', arguments: '{"zone": "A"' } },
          { id: 'b2', type: 'function', function: { name: 'get_floor', arguments: '[1,2]' } },
        ],
      },
    }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }
  await withFetch(() => json(answer), async () => {
    const out = await call()
    assert.deepEqual(out.toolCalls, [
      { id: 'b1', name: 'get_floor', input: { __invalid: '{"zone": "A"' } },
      { id: 'b2', name: 'get_floor', input: { __invalid: '[1,2]' } },
    ])
  })
})

Deno.test('tools and tool_choice are left out when there are no tools', async () => {
  await withFetch(() => json(OK), async (sent) => {
    await call(CONFIG, [{ role: 'user', text: 'Hi' }], [])
    assert.equal('tools' in sent[0].body, false)
    assert.equal('tool_choice' in sent[0].body, false)
  })
})

Deno.test('a non-2xx answer throws ProviderError with the status, and no key or body', async () => {
  await withFetch(() => json({ error: { message: 'No endpoints found' } }, 404), async () => {
    const err = await call().then(() => null, (e) => e)
    assert.ok(err instanceof ProviderError)
    assert.equal(err.status, 404)
    assert.equal(err.message.includes(KEY), false)
    assert.equal(err.message.includes('You are Pixel'), false)
    assert.equal(err.message.includes('No endpoints'), false)
  })
})

Deno.test('makeProvider builds the OpenAI provider and refuses bedrock with bad_request', () => {
  assert.equal(typeof makeProvider(CONFIG).complete, 'function')
  assert.throws(
    () => makeProvider({ kind: 'bedrock', region: 'us-east-1', model: 'm' }),
    (e: unknown) => e instanceof AgentError && e.code === 'bad_request',
  )
})

// ---- cost, the model override and the stream ----
Deno.test('with the account own provider key (BYOK), cost 0 plus the upstream cost is the call cost', async () => {
  const usage = { prompt_tokens: 12, completion_tokens: 5, cost: 0, is_byok: true, cost_details: { upstream_inference_cost: 0.0000037 } }
  await withFetch(() => json({ ...OK, usage }), async () => {
    assert.deepEqual((await call()).usage, { input: 12, output: 5, cost: 0.0000037 })
  })
})


Deno.test('usage.cost is read when it is a number, and is null otherwise', async () => {
  await withFetch(() => json({ ...OK, usage: { prompt_tokens: 5, completion_tokens: 2, cost: 0.00042 } }), async () => {
    assert.deepEqual((await call()).usage, { input: 5, output: 2, cost: 0.00042 })
  })
  await withFetch(() => json({ ...OK, usage: { prompt_tokens: 5, completion_tokens: 2, cost: 'free' } }), async () => {
    assert.equal((await call()).usage.cost, null)
  })
})

Deno.test('a model named in the call replaces the configured one', async () => {
  await withFetch(() => json(OK), async (sent) => {
    await openaiProvider(CONFIG).complete({
      system: 's',
      messages: [{ role: 'user', text: 'Hi' }],
      tools: [],
      maxTokens: 10,
      signal: new AbortController().signal,
      model: 'small/guard',
    })
    assert.equal(sent[0].body.model, 'small/guard')
    assert.equal(sent[0].body.max_tokens, 10)
  })
})

const sse = (chunks: (object | string)[], split = 0) => {
  const text = chunks.map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join('')
  const bytes = new TextEncoder().encode(`: OPENROUTER PROCESSING\n\n${text}`)
  const size = split || bytes.length
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size))
      controller.close()
    },
  })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}

const streamCall = (onText: (piece: string) => void, signal = new AbortController().signal) =>
  openaiProvider(CONFIG).stream!({
    system: 'You are Pixel.',
    messages: [{ role: 'user', text: 'Hi' }],
    tools: TOOLS,
    maxTokens: 400,
    signal,
  }, onText)

Deno.test('stream sends stream and include_usage, calls back with each piece, and returns what complete returns', async () => {
  const chunks = [
    { provider: 'Amazon Bedrock', choices: [{ delta: { content: 'Two ' } }] },
    { choices: [{ delta: { content: 'PCs' } }] },
    { choices: [{ delta: { content: ' are free.' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 120, completion_tokens: 9, cost: 0.0003 } },
    '[DONE]',
  ]
  await withFetch(() => sse(chunks, 7), async (sent) => {
    const pieces: string[] = []
    const out = await streamCall((piece) => pieces.push(piece))
    assert.equal(sent[0].body.stream, true)
    assert.deepEqual(sent[0].body.stream_options, { include_usage: true })
    assert.deepEqual(pieces, ['Two ', 'PCs', ' are free.'])
    assert.deepEqual(out, {
      text: 'Two PCs are free.',
      toolCalls: [],
      usage: { input: 120, output: 9, cost: 0.0003 },
      servedBy: 'Amazon Bedrock',
    })
  })
})

Deno.test('stream gathers a tool call split across pieces by index, in order', async () => {
  const chunks = [
    { choices: [{ delta: { content: 'Looking. ' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'get_fl', arguments: '' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', function: { name: 'get_time', arguments: '{}' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'oor', arguments: '{"zo' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ne":"B"}' } }] } }] },
    { choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } },
    '[DONE]',
  ]
  await withFetch(() => sse(chunks, 11), async () => {
    const out = await streamCall(() => {})
    assert.deepEqual(out.toolCalls, [
      { id: 'c1', name: 'get_floor', input: { zone: 'B' } },
      { id: 'c2', name: 'get_time', input: {} },
    ])
    assert.equal(out.text, 'Looking. ')
    assert.deepEqual(out.usage, { input: 3, output: 4, cost: null })
  })
})

Deno.test('stream: a non-2xx answer is ProviderError, an error frame after it began is too', async () => {
  await withFetch(() => json({ error: 'x' }, 429), async () => {
    const err = await streamCall(() => {}).then(() => null, (e) => e)
    assert.ok(err instanceof ProviderError)
    assert.equal(err.status, 429)
  })
  await withFetch(() => sse([{ choices: [{ delta: { content: 'Hi' } }] }, { error: { message: 'cut' } }]), async () => {
    const err = await streamCall(() => {}).then(() => null, (e) => e)
    assert.ok(err instanceof ProviderError)
    assert.equal(err.message.includes('cut'), false)
  })
})

Deno.test('stream: an abort in the middle of the body rejects', async () => {
  const controller = new AbortController()
  const original = globalThis.fetch
  globalThis.fetch = ((_: string | URL | Request, init?: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Half "}}]}\n\n'))
        init?.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')))
      },
    })
    return Promise.resolve(new Response(body))
  }) as typeof fetch
  try {
    const pieces: string[] = []
    const running = streamCall((piece) => {
      pieces.push(piece)
      controller.abort()
    }, controller.signal)
    await assert.rejects(running)
    assert.deepEqual(pieces, ['Half '])
  } finally {
    globalThis.fetch = original
  }
})
