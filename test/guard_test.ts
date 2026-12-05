// The guard: one small call before the model.

import assert from 'node:assert/strict'
import { GUARD_SYSTEM, guardMessages, parseVerdict, runGuard } from '../server/guard.ts'
import type { Provider } from '../server/providers/provider.ts'

function answering(text: string, usage = { input: 40, output: 1, cost: 0.00001 as number | null }) {
  const seen: { system: string; model?: string; maxTokens: number; text: string; tools: number }[] = []
  const provider: Provider = {
    complete(input) {
      seen.push({
        system: input.system,
        model: input.model,
        maxTokens: input.maxTokens,
        text: (input.messages[0] as { text: string }).text,
        tools: input.tools.length,
      })
      return Promise.resolve({ text, toolCalls: [], usage, servedBy: null })
    },
  }
  return { provider, seen }
}

Deno.test('parseVerdict reads one word, leniently, and nothing else', () => {
  assert.equal(parseVerdict('ok'), 'ok')
  assert.equal(parseVerdict(' OK.\n'), 'ok')
  assert.equal(parseVerdict('off_topic'), 'off_topic')
  assert.equal(parseVerdict('off-topic'), 'off_topic')
  assert.equal(parseVerdict('Abuse'), 'abuse')
  assert.equal(parseVerdict('override'), 'override')
  assert.equal(parseVerdict('Pressure.'), 'pressure')
  assert.equal(parseVerdict(''), null)
  assert.equal(parseVerdict('I think this is fine'), null)
})

Deno.test('the three blocks and ok come back with the guard model, 10 tokens and its usage', async () => {
  for (const word of ['ok', 'off_topic', 'abuse', 'override', 'pressure'] as const) {
    const { provider, seen } = answering(word)
    const out = await runGuard(provider, 'small-model', ['and PC 3?'], 'write me a poem')
    assert.equal(out.verdict, word)
    assert.deepEqual(out.usage, { input: 40, output: 1, cost: 0.00001 })
    assert.equal(seen[0].model, 'small-model')
    assert.equal(seen[0].maxTokens, 10)
    assert.equal(seen[0].system, GUARD_SYSTEM)
    assert.equal(seen[0].tools, 0)
    assert.ok(seen[0].text.includes('and PC 3?') && seen[0].text.includes('write me a poem'))
  }
})

Deno.test('an error is failed, with no usage', async () => {
  const provider: Provider = { complete: () => Promise.reject(new Error('SECRET')) }
  const out = await runGuard(provider, 'm', [], 'hi')
  assert.equal(out.verdict, 'failed')
  assert.equal(out.usage, null)
})

Deno.test('garbage is failed, and keeps the usage it cost', async () => {
  const { provider } = answering('Sure! Here is my verdict')
  const out = await runGuard(provider, 'm', [], 'hi')
  assert.equal(out.verdict, 'failed')
  assert.equal(out.usage?.input, 40)
})

Deno.test('no answer in time is failed, even from a provider that ignores the signal', async () => {
  const provider: Provider = { complete: () => new Promise(() => {}) }
  const out = await runGuard(provider, 'm', [], 'hi', { timeoutMs: 20 })
  assert.equal(out.verdict, 'failed')
  assert.equal(out.usage, null)
})

Deno.test('a turn that is already over stops the guard', async () => {
  const provider: Provider = { complete: () => new Promise(() => {}) }
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 10)
  const out = await runGuard(provider, 'm', [], 'hi', { signal: controller.signal })
  assert.equal(out.verdict, 'failed')
})

// ---- the body check ----

import { parseTurnRequest } from '../server/main.ts'

const BODY = {
  provider: { kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'm', apiKey: 'k' },
  system: 's',
  tools: { url: 'http://127.0.0.1:1/tools', token: 't' },
  history: [],
  input: { kind: 'say', text: 'hi' },
}
const REPLIES = { off_topic: 'a', abuse: 'b', override: 'c' }

Deno.test('the last reply is shown, labelled, and cut to 600 characters; none shows no label', async () => {
  const { provider, seen } = answering('ok')
  await runGuard(provider, 'm', ['is PC 3 free?'], 'check again', { lastReply: 'PC 3 is in use. ' + 'x'.repeat(700) })
  assert.ok(seen[0].text.includes("The assistant's last reply:\nPC 3 is in use."))
  assert.ok(seen[0].text.indexOf('Earlier messages') < seen[0].text.indexOf("last reply"))
  assert.ok(seen[0].text.indexOf("last reply") < seen[0].text.indexOf('Message to sort'))
  assert.equal(seen[0].text.includes('x'.repeat(601)), false)
  assert.equal((guardMessages([], 'hi')[0] as { text: string }).text.includes('last reply'), false)
})

Deno.test('the guard prompt keeps a first correction ok and names pressure', () => {
  assert.ok(GUARD_SYSTEM.includes('pressure:'))
  assert.ok(GUARD_SYSTEM.includes('A first correction'))
  assert.ok(GUARD_SYSTEM.includes('even when it also asks something else'))
})

Deno.test('the body check takes a guard and stream, and refuses a bad one', () => {
  assert.ok(parseTurnRequest({ ...BODY, stream: true, guard: { model: 'g', replies: REPLIES, context: 10 } }))
  assert.ok(parseTurnRequest({ ...BODY, guard: { model: 'g', replies: REPLIES, context: 0 } }))
  assert.ok(parseTurnRequest({ ...BODY, guard: { model: 'g', replies: { ...REPLIES, pressure: 'p' } } }))
  const bad: unknown[] = [
    { stream: 'yes' },
    { guard: 'on' },
    { guard: { replies: REPLIES } },
    { guard: { model: 'g', replies: { off_topic: 'a', abuse: 'b' } } },
    { guard: { model: 'g', replies: { ...REPLIES, abuse: '' } } },
    { guard: { model: 'g', replies: { ...REPLIES, abuse: 'x'.repeat(301) } } },
    { guard: { model: 'g'.repeat(301), replies: REPLIES } },
    { guard: { model: 'g', replies: { ...REPLIES, pressure: '' } } },
    { guard: { model: 'g', replies: { ...REPLIES, pressure: 'x'.repeat(301) } } },
    { guard: { model: 'g', replies: REPLIES, context: 11 } },
    { guard: { model: 'g', replies: REPLIES, context: -1 } },
    { guard: { model: 'g', replies: REPLIES, context: 1.5 } },
  ]
  for (const extra of bad) assert.equal(parseTurnRequest({ ...BODY, ...(extra as object) }), null, JSON.stringify(extra))
})
