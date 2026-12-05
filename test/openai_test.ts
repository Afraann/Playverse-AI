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
      usage: { input: 300, output: 25 },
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
