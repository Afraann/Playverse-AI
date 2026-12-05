// The loop, with a scripted fake provider and inline fake tools: no network, no model.

import assert from 'node:assert/strict'
import { LIMIT_TEXT, runTurn, trimHistory } from '../server/loop.ts'
import { AgentError } from '../server/errors.ts'
import { type Provider, ProviderError } from '../server/providers/provider.ts'
import type { ToolClient } from '../server/toolClient.ts'
import type { AgentEvent, Message, Proposal, ToolCall, ToolResult, ToolSpec, TurnRequest } from '../server/types.ts'

// ---- fakes ----

const FLOOR: ToolSpec = {
  name: 'get_floor',
  description: 'The PCs and who is on them.',
  input: { type: 'object', properties: { zone: { type: 'string' } }, additionalProperties: false },
  risk: 'read',
  label: 'Checking the floor…',
}
const BOOKINGS: ToolSpec = {
  name: 'get_bookings',
  description: "Today's bookings.",
  input: { type: 'object' },
  risk: 'read',
  label: 'Checking bookings…',
}
const PAUSE: ToolSpec = {
  name: 'pause_session',
  description: 'Pause a PC.',
  input: { type: 'object', properties: { pc: { type: 'integer' } }, required: ['pc'] },
  risk: 'confirm',
  label: 'Preparing…',
}
const SPECS = [FLOOR, BOOKINGS, PAUSE]

const proposalFor = (pc: number): Proposal => ({
  id: `p${pc}`,
  action: 'pause_session',
  args: { pc },
  summary: `Pause PC ${pc}?`,
  spokenYes: true,
})

function fakeTools(specs: ToolSpec[] = SPECS) {
  const calls: { name: string; input: Record<string, unknown> }[] = []
  const tools: ToolClient = {
    list: () => Promise.resolve(specs),
    call(name, input) {
      calls.push({ name, input })
      const result: ToolResult = name === 'pause_session'
        ? { ok: true, needsConfirmation: proposalFor(input.pc as number) }
        : { ok: true, data: { from: name } }
      return Promise.resolve(result)
    },
  }
  return { tools, calls }
}

type Answer = Awaited<ReturnType<Provider['complete']>>
type Script = Partial<Answer> | ((signal: AbortSignal) => Promise<Answer>)

/** Answers from a script, in order; records what each call was sent. */
function fakeProvider(script: Script[]) {
  const seen: { messages: Message[]; maxTokens: number; tools: ToolSpec[] }[] = []
  let i = 0
  const provider: Provider = {
    complete({ messages, maxTokens, tools, signal }) {
      seen.push({ messages: structuredClone(messages), maxTokens, tools })
      const step = script[Math.min(i++, script.length - 1)]
      if (typeof step === 'function') return step(signal)
      return Promise.resolve({
        text: '',
        toolCalls: [],
        usage: { input: 10, output: 5 },
        servedBy: 'Amazon Bedrock',
        ...step,
      })
    },
  }
  return { provider, seen }
}

const call = (id: string, name: string, input: Record<string, unknown> = {}): ToolCall => ({ id, name, input })

const request = (history: Message[], input: TurnRequest['input'], limits?: TurnRequest['limits']): TurnRequest => ({
  provider: { kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'test-model', apiKey: 'k' },
  system: 'You are Pixel.',
  tools: { url: 'http://127.0.0.1:54521/functions/v1/agent-tools', token: 't' },
  history,
  input,
  limits,
})

const say = (text: string): TurnRequest['input'] => ({ kind: 'say', text })

async function collect(gen: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = []
  for await (const e of gen) events.push(e)
  return events
}

const types = (events: AgentEvent[]) => events.map((e) => e.type)

function doneOf(events: AgentEvent[]) {
  const last = events.at(-1)
  assert.equal(last?.type, 'done')
  return last as Extract<AgentEvent, { type: 'done' }>
}

const toolMessages = (history: Message[]) =>
  history.filter((m): m is Extract<Message, { role: 'tool' }> => m.role === 'tool')

// ---- the cases ----

Deno.test('a plain answer: thinking, text, done answered', async () => {
  const { provider, seen } = fakeProvider([{ text: 'Two PCs are free.' }])
  const { tools, calls } = fakeTools()
  const events = await collect(runTurn(request([], say('Any PCs free?')), { provider, tools }))

  assert.deepEqual(types(events), ['thinking', 'text', 'done'])
  assert.deepEqual(events[1], { type: 'text', text: 'Two PCs are free.' })
  const done = doneOf(events)
  assert.equal(done.outcome, 'answered')
  assert.deepEqual(done.history, [
    { role: 'user', text: 'Any PCs free?' },
    { role: 'assistant', text: 'Two PCs are free.' },
  ])
  assert.deepEqual(done.usage, { input: 10, output: 5 })
  assert.equal(done.model, 'test-model')
  assert.equal(done.servedBy, 'Amazon Bedrock')
  assert.deepEqual(done.toolNames, [])
  assert.equal(calls.length, 0)
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].tools, SPECS)
  assert.equal(seen[0].maxTokens, 600)
})

Deno.test('two reads then an answer: both run, their results go back to the model', async () => {
  const { provider, seen } = fakeProvider([
    { text: '', toolCalls: [call('c1', 'get_floor', { zone: 'A' }), call('c2', 'get_bookings')] },
    { text: 'Zone A is busy and there are 3 bookings.', servedBy: 'Bedrock 2' },
  ])
  const { tools, calls } = fakeTools()
  const events = await collect(runTurn(request([], say('How are we doing?')), { provider, tools }))

  assert.deepEqual(types(events), [
    'thinking',
    'tool_start',
    'tool_end',
    'tool_start',
    'tool_end',
    'thinking',
    'text',
    'done',
  ])
  assert.deepEqual(events[1], { type: 'tool_start', name: 'get_floor', label: 'Checking the floor…' })
  assert.deepEqual(events[2], { type: 'tool_end', name: 'get_floor', ok: true })
  assert.deepEqual(calls, [{ name: 'get_floor', input: { zone: 'A' } }, { name: 'get_bookings', input: {} }])

  const second = seen[1].messages
  assert.deepEqual(second.slice(-2), [
    { role: 'tool', toolCallId: 'c1', name: 'get_floor', result: { ok: true, data: { from: 'get_floor' } } },
    { role: 'tool', toolCallId: 'c2', name: 'get_bookings', result: { ok: true, data: { from: 'get_bookings' } } },
  ])
  const done = doneOf(events)
  assert.equal(done.outcome, 'answered')
  assert.deepEqual(done.usage, { input: 20, output: 10 })
  assert.equal(done.servedBy, 'Bedrock 2')
  assert.deepEqual(done.toolNames, ['get_floor', 'get_bookings'])
  assert.equal(done.history.length, 5)
})

Deno.test('an action: confirm, and the call is left open', async () => {
  const { provider, seen } = fakeProvider([{ text: 'Here is the card.', toolCalls: [call('p1', 'pause_session', { pc: 12 })] }])
  const { tools } = fakeTools()
  const events = await collect(runTurn(request([], say('Pause PC 12')), { provider, tools }))

  assert.deepEqual(types(events), ['thinking', 'tool_start', 'tool_end', 'text', 'confirm', 'done'])
  assert.deepEqual(events[3], { type: 'text', text: 'Here is the card.' })
  assert.deepEqual(events[4], { type: 'confirm', toolCallId: 'p1', proposal: proposalFor(12) })
  const done = doneOf(events)
  assert.equal(done.outcome, 'confirm')
  assert.deepEqual(done.history.at(-1), {
    role: 'assistant',
    text: 'Here is the card.',
    toolCalls: [call('p1', 'pause_session', { pc: 12 })],
  })
  assert.equal(toolMessages(done.history).length, 0)
  assert.equal(seen.length, 1) // the model is not called again: the turn ends at the card
})

Deno.test('an action with no words: no text event, only confirm', async () => {
  const { provider } = fakeProvider([{ text: '', toolCalls: [call('p1', 'pause_session', { pc: 3 })] }])
  const events = await collect(runTurn(request([], say('Pause PC 3')), { provider, tools: fakeTools().tools }))
  assert.deepEqual(types(events), ['thinking', 'tool_start', 'tool_end', 'confirm', 'done'])
})

// The history the confirm case leaves behind.
const OPEN: Message[] = [
  { role: 'user', text: 'Pause PC 12' },
  { role: 'assistant', text: 'Here is the card.', toolCalls: [call('p1', 'pause_session', { pc: 12 })] },
]

Deno.test('the next turn with confirmed closes the open call with the result, and adds no user message', async () => {
  const { provider, seen } = fakeProvider([{ text: 'Done, PC 12 is paused.' }])
  const input = { kind: 'confirmed', toolCallId: 'p1', ok: true, message: 'Paused PC 12' } as const
  const events = await collect(runTurn(request(OPEN, input), { provider, tools: fakeTools().tools }))

  const closing = { role: 'tool', toolCallId: 'p1', name: 'pause_session', result: { ok: true, data: { done: true, message: 'Paused PC 12' } } }
  assert.deepEqual(seen[0].messages, [...OPEN, closing])
  const done = doneOf(events)
  assert.equal(done.outcome, 'answered')
  assert.deepEqual(done.history, [...OPEN, closing, { role: 'assistant', text: 'Done, PC 12 is paused.' }])
})

Deno.test('confirmed with ok false closes the call as not_done', async () => {
  const { provider, seen } = fakeProvider([{ text: 'It did not work.' }])
  const input = { kind: 'confirmed', toolCallId: 'p1', ok: false, message: 'PC 12 is offline' } as const
  await collect(runTurn(request(OPEN, input), { provider, tools: fakeTools().tools }))
  assert.deepEqual(seen[0].messages.at(-1), {
    role: 'tool',
    toolCallId: 'p1',
    name: 'pause_session',
    result: { ok: false, code: 'not_done', message: 'PC 12 is offline' },
  })
})

Deno.test('the next turn with say closes the open call as declined, then adds what was said', async () => {
  const { provider, seen } = fakeProvider([{ text: 'Okay, I left it.' }])
  await collect(runTurn(request(OPEN, say('Actually, never mind')), { provider, tools: fakeTools().tools }))
  assert.deepEqual(seen[0].messages.slice(-2), [
    {
      role: 'tool',
      toolCallId: 'p1',
      name: 'pause_session',
      result: { ok: false, code: 'declined', message: 'The person did not confirm this.' },
    },
    { role: 'user', text: 'Actually, never mind' },
  ])
})

Deno.test('confirmed for a different id declines the open call', async () => {
  const { provider, seen } = fakeProvider([{ text: 'Hm.' }])
  const input = { kind: 'confirmed', toolCallId: 'other', ok: true, message: 'x' } as const
  await collect(runTurn(request(OPEN, input), { provider, tools: fakeTools().tools }))
  const last = seen[0].messages.at(-1) as Extract<Message, { role: 'tool' }>
  assert.equal(last.result.ok === false && last.result.code, 'declined')
})

Deno.test('calls that already have a tool message are not closed again', async () => {
  const history: Message[] = [
    { role: 'user', text: 'Check and pause' },
    { role: 'assistant', text: '', toolCalls: [call('r1', 'get_floor'), call('p1', 'pause_session', { pc: 1 })] },
    { role: 'tool', toolCallId: 'r1', name: 'get_floor', result: { ok: true, data: 1 } },
  ]
  const { provider, seen } = fakeProvider([{ text: 'ok' }])
  await collect(runTurn(request(history, say('no')), { provider, tools: fakeTools().tools }))
  const closed = toolMessages(seen[0].messages)
  assert.deepEqual(closed.map((m) => m.toolCallId), ['r1', 'p1'])
})

Deno.test('two actions in one answer: one confirm, the second gets one_at_a_time', async () => {
  const { provider } = fakeProvider([
    { text: '', toolCalls: [call('p1', 'pause_session', { pc: 1 }), call('p2', 'pause_session', { pc: 2 })] },
  ])
  const { tools, calls } = fakeTools()
  const events = await collect(runTurn(request([], say('Pause 1 and 2')), { provider, tools }))

  assert.equal(calls.length, 1)
  const confirms = events.filter((e) => e.type === 'confirm')
  assert.deepEqual(confirms, [{ type: 'confirm', toolCallId: 'p1', proposal: proposalFor(1) }])
  const done = doneOf(events)
  assert.deepEqual(toolMessages(done.history), [
    {
      role: 'tool',
      toolCallId: 'p2',
      name: 'pause_session',
      result: { ok: false, code: 'one_at_a_time', message: 'One action at a time' },
    },
  ])
  assert.deepEqual(done.toolNames, ['pause_session'])
})

Deno.test('an unknown tool is answered unknown_tool, without a call', async () => {
  const { provider, seen } = fakeProvider([{ toolCalls: [call('x1', 'delete_everything')] }, { text: 'I cannot.' }])
  const { tools, calls } = fakeTools()
  const events = await collect(runTurn(request([], say('Wipe it')), { provider, tools }))
  assert.equal(calls.length, 0)
  assert.deepEqual(types(events), ['thinking', 'thinking', 'text', 'done'])
  assert.deepEqual(seen[1].messages.at(-1), {
    role: 'tool',
    toolCallId: 'x1',
    name: 'delete_everything',
    result: { ok: false, code: 'unknown_tool', message: 'No such tool' },
  })
})

Deno.test('bad input (schema or not JSON) is answered bad_input, without a call', async () => {
  const { provider, seen } = fakeProvider([
    {
      toolCalls: [
        call('b1', 'pause_session', {}),
        call('b2', 'pause_session', { pc: 'twelve' }),
        call('b3', 'get_floor', { __invalid: '{zone:' }),
        call('b4', 'get_floor', { colour: 'red' }),
      ],
    },
    { text: 'Which PC?' },
  ])
  const { tools, calls } = fakeTools()
  const events = await collect(runTurn(request([], say('Pause it')), { provider, tools }))
  assert.equal(calls.length, 0)
  assert.equal(events.some((e) => e.type === 'confirm'), false)

  const results = toolMessages(seen[1].messages).map((m) => m.result)
  for (const r of results) assert.equal(r.ok === false && r.code, 'bad_input')
  const messages = results.map((r) => (r.ok === false ? r.message : ''))
  assert.match(messages[0], /required property 'pc'/)
  assert.match(messages[1], /^pc must be integer/)
  assert.equal(messages[2], 'The input was not valid JSON')
  assert.match(messages[3], /additional properties/)
  assert.equal(doneOf(events).outcome, 'answered')
})

Deno.test('the model-call limit: the turn ends with the limit text', async () => {
  const { provider, seen } = fakeProvider([{ toolCalls: [call('r', 'get_floor')] }]) // asks for tools forever
  const { tools } = fakeTools()
  const events = await collect(runTurn(request([], say('Loop'), { modelCalls: 3 }), { provider, tools }))
  assert.equal(seen.length, 3)
  assert.deepEqual(events.filter((e) => e.type === 'text'), [{ type: 'text', text: LIMIT_TEXT }])
  const done = doneOf(events)
  assert.equal(done.outcome, 'limit')
  assert.deepEqual(done.history.at(-1), { role: 'assistant', text: LIMIT_TEXT })
  assert.deepEqual(done.usage, { input: 30, output: 15 })
})

Deno.test('the output-token limit: maxTokens shrinks with what is left, then the turn stops', async () => {
  const { provider, seen } = fakeProvider([{ toolCalls: [call('r', 'get_floor')], usage: { input: 1, output: 500 } }])
  const events = await collect(
    runTurn(request([], say('Loop'), { outputTokens: 1200 }), { provider, tools: fakeTools().tools }),
  )
  assert.deepEqual(seen.map((s) => s.maxTokens), [600, 600, 200])
  assert.equal(doneOf(events).outcome, 'limit')
})

Deno.test('the tool-call limit: calls past it are answered limit, without a call', async () => {
  const { provider, seen } = fakeProvider([
    { toolCalls: [call('a', 'get_floor'), call('b', 'get_bookings'), call('c', 'get_floor')] },
    { text: 'Enough.' },
  ])
  const { tools, calls } = fakeTools()
  await collect(runTurn(request([], say('All of it'), { toolCalls: 2 }), { provider, tools }))
  assert.equal(calls.length, 2)
  const last = toolMessages(seen[1].messages).at(-1)!
  assert.deepEqual(last.result, { ok: false, code: 'limit', message: 'Too many tool calls' })
})

Deno.test('the time limit, between model calls: the turn stops with the limit text', async () => {
  let clock = 0
  const { provider, seen } = fakeProvider([
    () => {
      clock += 30000
      return Promise.resolve({ text: '', toolCalls: [call('r', 'get_floor')], usage: { input: 1, output: 1 }, servedBy: null })
    },
  ])
  const events = await collect(runTurn(request([], say('Slow')), { provider, tools: fakeTools().tools, now: () => clock }))
  assert.equal(seen.length, 1)
  assert.equal(doneOf(events).outcome, 'limit')
})

Deno.test('a model call cut off at the time limit is the error timeout', async () => {
  const { provider } = fakeProvider([
    (signal) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  ])
  const events = await collect(runTurn(request([], say('Hang'), { ms: 20 }), { provider, tools: fakeTools().tools }))
  assert.deepEqual(types(events), ['thinking', 'error'])
  assert.deepEqual(events.at(-1), { type: 'error', code: 'timeout' })
})

Deno.test('a provider error is the error model_failed', async () => {
  const { provider } = fakeProvider([() => Promise.reject(new ProviderError(502))])
  const events = await collect(runTurn(request([], say('Hi')), { provider, tools: fakeTools().tools }))
  assert.deepEqual(events, [{ type: 'thinking' }, { type: 'error', code: 'model_failed' }])
})

Deno.test('a tool list that fails is the error tools_failed, before any model call', async () => {
  const { provider, seen } = fakeProvider([{ text: 'never' }])
  const tools: ToolClient = {
    list: () => Promise.reject(new AgentError('tools_failed')),
    call: () => Promise.reject(new Error('unreachable')),
  }
  const events = await collect(runTurn(request([], say('Hi')), { provider, tools }))
  assert.deepEqual(events, [{ type: 'error', code: 'tools_failed' }])
  assert.equal(seen.length, 0)
})

Deno.test('the request history is not changed', async () => {
  const history = structuredClone(OPEN)
  const { provider } = fakeProvider([{ text: 'ok' }])
  await collect(runTurn(request(history, say('no')), { provider, tools: fakeTools().tools }))
  assert.deepEqual(history, OPEN)
})

// ---- trimming ----

const user = (n: number): Message => ({ role: 'user', text: `u${n}` })

Deno.test('trimHistory keeps the last 24 messages', () => {
  const long = Array.from({ length: 30 }, (_, i) => user(i))
  const kept = trimHistory(long)
  assert.equal(kept.length, 24)
  assert.deepEqual(kept[0], user(6))
  assert.equal(trimHistory(long.slice(0, 5)).length, 5)
})

const assistant3: Message = {
  role: 'assistant',
  text: '',
  toolCalls: [call('a', 'get_floor'), call('b', 'get_floor'), call('c', 'get_floor')],
}
const tool = (id: string): Message => ({ role: 'tool', toolCallId: id, name: 'get_floor', result: { ok: true, data: 1 } })

Deno.test('trimHistory never cuts between an assistant with toolCalls and its tool messages: it cuts further back', () => {
  // Indexes: 0-19 users, 20 the assistant, 21-23 its tool messages, 24-25 users. 26 messages.
  const history: Message[] = [
    ...Array.from({ length: 20 }, (_, i) => user(i)),
    assistant3,
    tool('a'),
    tool('b'),
    tool('c'),
    user(100),
    user(101),
  ]
  // A cut landing on any of the tool messages moves back to the assistant, keeping the group whole.
  for (const max of [3, 4, 5]) {
    const kept = trimHistory(history, max)
    assert.equal(kept.length, 6, `max ${max}`)
    assert.deepEqual(kept.slice(0, 4), [assistant3, tool('a'), tool('b'), tool('c')])
  }
  // A cut landing on the assistant itself, or before it, is a plain cut.
  assert.equal(trimHistory(history, 6).length, 6)
  assert.equal(trimHistory(history, 7).length, 7)
  assert.equal(trimHistory(history, 2).length, 2)
  for (let max = 1; max <= 26; max++) assert.notEqual(trimHistory(history, max)[0].role, 'tool')
})

Deno.test('runTurn trims a long history before the model sees it, keeping a call group whole', async () => {
  // 25 messages; the last 24 would start on the tool message at index 2, so the cut moves back to the assistant.
  const history: Message[] = [
    user(0),
    assistant3,
    tool('a'),
    tool('b'),
    tool('c'),
    ...Array.from({ length: 20 }, (_, i) => user(i + 1)),
  ]
  assert.equal(history.length, 25)
  const { provider, seen } = fakeProvider([{ text: 'ok' }])
  await collect(runTurn(request(history, say('next')), { provider, tools: fakeTools().tools }))
  const sent = seen[0].messages
  assert.deepEqual(sent.slice(0, 4), [assistant3, tool('a'), tool('b'), tool('c')])
  assert.equal(sent.length, 24 + 1)

  // A plain long history: the model sees the last 24, then what was just said.
  const plain = Array.from({ length: 30 }, (_, i) => user(i))
  const second = fakeProvider([{ text: 'ok' }])
  await collect(runTurn(request(plain, say('next')), { provider: second.provider, tools: fakeTools().tools }))
  assert.equal(second.seen[0].messages.length, 25)
  assert.deepEqual(second.seen[0].messages[0], user(6))
})
