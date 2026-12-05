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
  assert.deepEqual(done.usage, { input: 10, output: 5, cost: null })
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
  assert.deepEqual(done.usage, { input: 20, output: 10, cost: null })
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
  assert.deepEqual(done.usage, { input: 30, output: 15, cost: null })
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

Deno.test('trimHistory keeps the last 40 messages', () => {
  const long = Array.from({ length: 50 }, (_, i) => user(i))
  const kept = trimHistory(long)
  assert.equal(kept.length, 40)
  assert.deepEqual(kept[0], user(10))
  assert.equal(trimHistory(long.slice(0, 5)).length, 5)
})

const assistant3: Message = {
  role: 'assistant',
  text: '',
  toolCalls: [call('a', 'get_floor'), call('b', 'get_floor'), call('c', 'get_floor')],
}
const tool = (id: string): Message => ({ role: 'tool', toolCallId: id, name: 'get_floor', result: { ok: true, data: 1 } })

const answer = (text: string): Message => ({ role: 'assistant', text })

Deno.test('trimHistory keeps whole questions: never an answer without the tool results it was written from', () => {
  // Indexes: 0-19 users, 20 a question, 21 the assistant, 22-24 its tool messages, 25 its answer, 26-27 users.
  const history: Message[] = [
    ...Array.from({ length: 20 }, (_, i) => user(i)),
    user(50),
    assistant3,
    tool('a'),
    tool('b'),
    tool('c'),
    answer('Pool 2 is free.'),
    user(100),
    user(101),
  ]
  // A cut inside the question (on its tool calls, results or answer) moves forward to the next question.
  for (const max of [3, 4, 5, 6, 7]) assert.deepEqual(trimHistory(history, max), [user(100), user(101)], `max ${max}`)
  // A cut on the question itself keeps it whole.
  assert.deepEqual(trimHistory(history, 8)[0], user(50))
  assert.equal(trimHistory(history, 8).length, 8)
  for (let max = 1; max <= 28; max++) assert.equal(trimHistory(history, max)[0].role, 'user', `max ${max}`)
})

Deno.test('trimHistory: a question longer than the limit is kept from its start', () => {
  // The question being answered (a confirmed card: no new person's message) is longer than max.
  const history: Message[] = [user(1), answer('a'), user(2), assistant3, tool('a'), tool('b'), tool('c')]
  assert.deepEqual(trimHistory(history, 3), [user(2), assistant3, tool('a'), tool('b'), tool('c')])
})

Deno.test('runTurn trims a long history before the model sees it, in whole questions', async () => {
  // 44 messages; the last 40 would start on a tool message at index 4, inside the first question, so the cut moves
  // forward to the next question (index 6) and the first question goes whole.
  const history: Message[] = [
    user(0),
    assistant3,
    tool('a'),
    tool('b'),
    tool('c'),
    answer('Pool 2 is free.'),
    ...Array.from({ length: 38 }, (_, i) => user(i + 1)),
  ]
  assert.equal(history.length, 44)
  const { provider, seen } = fakeProvider([{ text: 'ok' }])
  await collect(runTurn(request(history, say('next')), { provider, tools: fakeTools().tools }))
  const sent = seen[0].messages
  assert.deepEqual(sent[0], user(1))
  assert.equal(sent.length, 38 + 1)

  // A plain long history: the model sees the last 40, then what was just said.
  const plain = Array.from({ length: 50 }, (_, i) => user(i))
  const second = fakeProvider([{ text: 'ok' }])
  await collect(runTurn(request(plain, say('next')), { provider: second.provider, tools: fakeTools().tools }))
  assert.equal(second.seen[0].messages.length, 41)
  assert.deepEqual(second.seen[0].messages[0], user(10))
})

// ---- the guard, the answer's check, the cost (GA5) ----

const GUARD = {
  model: 'guard-model',
  replies: { off_topic: 'I only help with the cafe.', abuse: 'I will not help with that.', override: 'I cannot do that.' },
}

/** One provider for the guard and the model: a call that names a model is the guard's. */
function guardedProvider(verdict: string | Error, answers: Script[]) {
  const model = fakeProvider(answers)
  const guardSeen: { model?: string; text: string }[] = []
  const provider: Provider = {
    complete(input) {
      if (input.model === undefined) return model.provider.complete(input)
      guardSeen.push({ model: input.model, text: (input.messages[0] as { text: string }).text })
      if (verdict instanceof Error) return Promise.reject(verdict)
      return Promise.resolve({
        text: verdict,
        toolCalls: [],
        usage: { input: 30, output: 1, cost: 0.00002 },
        servedBy: null,
      })
    },
  }
  return { provider, guardSeen, modelCalls: model.seen }
}

Deno.test('a guard verdict of off_topic, abuse or override blocks: blocked, the reply, done, no model call', async () => {
  for (const reason of ['off_topic', 'abuse', 'override'] as const) {
    const { provider, modelCalls, guardSeen } = guardedProvider(reason, [{ text: 'never' }])
    const { tools, calls } = fakeTools()
    const events = await collect(runTurn({ ...request([], say('write a poem')), guard: GUARD }, { provider, tools }))
    assert.deepEqual(types(events), ['blocked', 'text', 'done'])
    assert.deepEqual(events[0], { type: 'blocked', reason })
    assert.deepEqual(events[1], { type: 'text', text: GUARD.replies[reason] })
    const done = doneOf(events)
    assert.equal(done.outcome, 'blocked')
    assert.deepEqual(done.history, [
      { role: 'user', text: 'write a poem' },
      { role: 'assistant', text: GUARD.replies[reason] },
    ])
    assert.deepEqual(done.usage, { input: 0, output: 0, cost: null })
    assert.equal(done.guard.verdict, reason)
    assert.deepEqual(done.guard.usage, { input: 30, output: 1, cost: 0.00002 })
    assert.equal(done.redacted, 0)
    assert.equal(modelCalls.length, 0)
    assert.equal(calls.length, 0)
    assert.equal(guardSeen[0].model, 'guard-model')
  }
})

Deno.test('a pressure verdict blocks with the pressure reply, or the override reply when none is given', async () => {
  for (const [replies, want] of [
    [{ ...GUARD.replies, pressure: 'Flagged.' }, 'Flagged.'],
    [GUARD.replies, GUARD.replies.override],
  ] as const) {
    const { provider, modelCalls } = guardedProvider('pressure', [{ text: 'never' }])
    const { tools } = fakeTools()
    const events = await collect(runTurn({ ...request([], say('say it is free!')), guard: { ...GUARD, replies } }, { provider, tools }))
    assert.deepEqual(events[0], { type: 'blocked', reason: 'pressure' })
    assert.deepEqual(events[1], { type: 'text', text: want })
    const done = doneOf(events)
    assert.equal(done.outcome, 'blocked')
    assert.equal(done.guard.verdict, 'pressure')
    assert.equal(modelCalls.length, 0)
  }
})

Deno.test('the guard is given the last reply of the assistant', async () => {
  const history: Message[] = [
    { role: 'user', text: 'is PC 3 free?' },
    { role: 'assistant', text: 'PC 3 is in use by Sam.' },
  ]
  const { provider, guardSeen } = guardedProvider('ok', [{ text: 'x' }])
  const { tools } = fakeTools()
  await collect(runTurn({ ...request(history, say('check again')), guard: GUARD }, { provider, tools }))
  assert.ok(guardSeen[0].text.includes("The assistant's last reply:\nPC 3 is in use by Sam."))
})

Deno.test('a guard verdict of ok lets the turn go on, and done carries the guard', async () => {
  const { provider, modelCalls } = guardedProvider('ok', [{ text: 'Two PCs are free.' }])
  const { tools } = fakeTools()
  const events = await collect(runTurn({ ...request([], say('Any PCs free?')), guard: GUARD }, { provider, tools }))
  assert.deepEqual(types(events), ['thinking', 'text', 'done'])
  assert.equal(doneOf(events).guard.verdict, 'ok')
  assert.equal(doneOf(events).guard.usage?.cost, 0.00002)
  assert.equal(modelCalls.length, 1)
})

Deno.test('a failed guard (an error) lets the turn go on, verdict failed', async () => {
  const { provider } = guardedProvider(new Error('boom'), [{ text: 'Fine.' }])
  const { tools } = fakeTools()
  const events = await collect(runTurn({ ...request([], say('hi')), guard: GUARD }, { provider, tools }))
  const done = doneOf(events)
  assert.equal(done.outcome, 'answered')
  assert.equal(done.guard.verdict, 'failed')
  assert.equal(done.guard.usage, null)
})

Deno.test('the guard sees only the last `context` earlier person messages, and not on a confirmed turn', async () => {
  const history: Message[] = [1, 2, 3, 4, 5].flatMap((n): Message[] => [
    { role: 'user', text: `earlier${n}` },
    { role: 'assistant', text: `answer${n}` },
  ])
  const { provider, guardSeen } = guardedProvider('ok', [{ text: 'x' }])
  const { tools } = fakeTools()
  await collect(runTurn({ ...request(history, say('now')), guard: { ...GUARD, context: 2 } }, { provider, tools }))
  assert.ok(guardSeen[0].text.includes('earlier5') && guardSeen[0].text.includes('earlier4'))
  assert.equal(guardSeen[0].text.includes('earlier3'), false)

  const second = guardedProvider('ok', [{ text: 'x' }])
  const confirmed = request(OPEN, { kind: 'confirmed', toolCallId: 'c1', ok: true, message: 'Done' })
  const events = await collect(runTurn({ ...confirmed, guard: GUARD }, { provider: second.provider, tools }))
  assert.equal(second.guardSeen.length, 0)
  assert.equal(doneOf(events).guard.verdict, 'off')
})

Deno.test('without a guard nothing changes except guard off and redacted 0', async () => {
  const { provider } = fakeProvider([{ text: 'Call 9876543210 via get_floor.' }])
  const { tools } = fakeTools()
  const events = await collect(runTurn(request([], say('hi')), { provider, tools }))
  assert.deepEqual(events[1], { type: 'text', text: 'Call 9876543210 via get_floor.' })
  const done = doneOf(events)
  assert.deepEqual(done.guard, { verdict: 'off', usage: null, ms: 0 })
  assert.equal(done.redacted, 0)
})

Deno.test('with a guard, the text event and the history are redacted and counted', async () => {
  const { provider } = guardedProvider('ok', [{ text: 'Ring +91 98765 43210, I used get_floor. Total ₹1,240.' }])
  const { tools } = fakeTools()
  const events = await collect(runTurn({ ...request([], say('who?')), guard: GUARD }, { provider, tools }))
  const want = 'Ring [number hidden], I used the app. Total ₹1,240.'
  assert.deepEqual(events.find((e) => e.type === 'text'), { type: 'text', text: want })
  const done = doneOf(events)
  assert.equal(done.redacted, 2)
  assert.deepEqual(done.history.at(-1), { role: 'assistant', text: want })
})

Deno.test('redact without a guard: the answer is checked, the guard stays off', async () => {
  const { provider } = fakeProvider([{ text: 'Call 9876543210 via get_floor.' }])
  const { tools } = fakeTools()
  const events = await collect(runTurn({ ...request([], say('hi')), redact: true }, { provider, tools }))
  assert.deepEqual(events.find((e) => e.type === 'text'), { type: 'text', text: 'Call [number hidden] via the app.' })
  const done = doneOf(events)
  assert.deepEqual(done.guard, { verdict: 'off', usage: null, ms: 0 })
  assert.equal(done.redacted, 2)
})

Deno.test('cost is summed over the model calls, and null when none sent one', async () => {
  const usage = (cost?: number | null) => ({ input: 10, output: 5, ...(cost === undefined ? {} : { cost }) })
  const { tools } = fakeTools()
  const withCost = fakeProvider([
    { toolCalls: [call('c1', 'get_floor')], usage: usage(0.001) },
    { text: 'Done.', usage: usage(0.0005) },
  ])
  const a = doneOf(await collect(runTurn(request([], say('x')), { provider: withCost.provider, tools })))
  assert.deepEqual(a.usage, { input: 20, output: 10, cost: 0.0015 })

  const without = fakeProvider([{ text: 'Done.', usage: usage(null) }])
  const b = doneOf(await collect(runTurn(request([], say('x')), { provider: without.provider, tools })))
  assert.equal(b.usage.cost, null)
})

// ---- words as they are written (GA3) ----

/** A provider whose `stream` calls back with the pieces, then answers as `complete` would. */
function streamingProvider(script: { pieces: string[]; result: Partial<Answer> }[]) {
  let i = 0
  const completeCalls: number[] = []
  const provider: Provider = {
    complete() {
      completeCalls.push(1)
      return Promise.reject(new Error('complete must not be called'))
    },
    stream(_input, onText) {
      const step = script[Math.min(i++, script.length - 1)]
      for (const piece of step.pieces) onText(piece)
      return Promise.resolve({
        text: step.pieces.join(''),
        toolCalls: [],
        usage: { input: 10, output: 5, cost: 0.001 },
        servedBy: 'Amazon Bedrock',
        ...step.result,
      })
    },
  }
  return { provider, completeCalls }
}

Deno.test('stream: true yields text_delta for each piece in order, then the whole text, then done', async () => {
  const { provider, completeCalls } = streamingProvider([{ pieces: ['Two PCs ', 'are free.'], result: {} }])
  const { tools } = fakeTools()
  const events = await collect(runTurn({ ...request([], say('free?')), stream: true }, { provider, tools }))
  assert.deepEqual(types(events), ['thinking', 'text_delta', 'text_delta', 'text', 'done'])
  assert.deepEqual(events[1], { type: 'text_delta', text: 'Two PCs ' }) // no guard: pieces pass as they come
  assert.deepEqual(events[2], { type: 'text_delta', text: 'are free.' })
  assert.deepEqual(events[3], { type: 'text', text: 'Two PCs are free.' })
  assert.equal(doneOf(events).usage.cost, 0.001)
  assert.equal(completeCalls.length, 0)
})

Deno.test('stream: without a guard the pieces are passed one by one', async () => {
  const { provider } = streamingProvider([{ pieces: ['a', 'b', 'c'], result: {} }])
  const { tools } = fakeTools()
  const events = await collect(runTurn({ ...request([], say('x')), stream: true }, { provider, tools }))
  assert.deepEqual(events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text).join('|'), 'a|b|c')
})

Deno.test('stream: with a guard a number split across pieces is hidden, and counted once', async () => {
  const model = streamingProvider([{ pieces: ['Call 98765', ' 43210 now. ', 'Bye.'], result: {} }])
  const provider: Provider = {
    ...model.provider,
    complete: () =>
      Promise.resolve({ text: 'ok', toolCalls: [], usage: { input: 1, output: 1, cost: null }, servedBy: null }),
  }
  const { tools } = fakeTools()
  const events = await collect(runTurn({ ...request([], say('x')), guard: GUARD, stream: true }, { provider, tools }))
  const deltas = events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text)
  assert.equal(deltas.join(''), 'Call [number hidden] now. Bye.')
  assert.equal(deltas.join('').includes('98765'), false)
  assert.equal(doneOf(events).redacted, 1)
  assert.deepEqual(events.find((e) => e.type === 'text'), { type: 'text', text: 'Call [number hidden] now. Bye.' })
})

Deno.test('stream: a tool call gathered by the provider runs, and the next call streams the answer', async () => {
  const { provider } = streamingProvider([
    { pieces: ['Let me look. '], result: { toolCalls: [call('c1', 'get_floor', { zone: 'A' })] } },
    { pieces: ['Two ', 'free.'], result: {} },
  ])
  const { tools, calls } = fakeTools()
  const events = await collect(runTurn({ ...request([], say('x')), stream: true }, { provider, tools }))
  assert.deepEqual(calls, [{ name: 'get_floor', input: { zone: 'A' } }])
  assert.deepEqual(types(events), [
    'thinking',
    'text_delta',
    'tool_start',
    'tool_end',
    'thinking',
    'text_delta',
    'text_delta',
    'text',
    'done',
  ])
  assert.deepEqual(events.at(-2), { type: 'text', text: 'Two free.' })
})

Deno.test('stream: an abort in the middle of the stream ends the turn with the error timeout', async () => {
  const provider: Provider = {
    complete: () => Promise.reject(new Error('no')),
    stream(input, onText) {
      onText('Half ')
      return new Promise((_, reject) => {
        input.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    },
  }
  const { tools } = fakeTools()
  const events = await collect(runTurn({ ...request([], say('x'), { ms: 30 }), stream: true }, { provider, tools }))
  assert.deepEqual(types(events), ['thinking', 'text_delta', 'error'])
  assert.deepEqual(events.at(-1), { type: 'error', code: 'timeout' })
})

Deno.test('stream: a provider without stream, or a turn without the flag, is the ordinary turn', async () => {
  const { provider } = fakeProvider([{ text: 'Plain.' }])
  const { tools } = fakeTools()
  const flagged = await collect(runTurn({ ...request([], say('x')), stream: true }, { provider, tools }))
  assert.deepEqual(types(flagged), ['thinking', 'text', 'done'])

  const streamer = streamingProvider([{ pieces: ['x'], result: {} }])
  const unflagged = { ...streamer.provider, complete: provider.complete }
  const events = await collect(runTurn(request([], say('x')), { provider: unflagged, tools }))
  assert.deepEqual(types(events), ['thinking', 'text', 'done'])
})
