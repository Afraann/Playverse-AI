import assert from 'node:assert/strict'
import type { Proposal } from '../server/types.ts'
import { handler } from './fake-tools.ts'

const call = async (path: string, body?: unknown, method = 'POST', token = 't') => {
  const res = await handler(
    new Request(`http://x${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  )
  return res.json()
}

const propose = async (
  name: string,
  input: Record<string, unknown>,
): Promise<Proposal> => {
  const out = await call(`/${name}`, { input })
  assert.equal(out.ok, true)
  assert.ok(out.needsConfirmation.id)
  return out.needsConfirmation
}

Deno.test('fake tools: pause_session is confirmed by a spoken yes', async () => {
  const p = await propose('pause_session', { pc: 3 })
  assert.equal(p.spokenYes, true)
  const done = await call('/_confirm', { proposalId: p.id, ok: true })
  assert.equal(done.ok, true)
  assert.equal(done.data.done, true)
  assert.equal(
    (await call('/_confirm', { proposalId: p.id, ok: true })).code,
    'expired',
  )
})

Deno.test('fake tools: record_expense needs a tap, and declining cancels', async () => {
  const p = await propose('record_expense', { amount: 200, note: 'milk' })
  assert.equal(p.spokenYes, false)
  assert.equal(
    (await call('/_confirm', { proposalId: p.id, ok: true })).code,
    'tap_required',
  )
  await call(`/_tap/${p.id}`, {})
  assert.equal(
    (await call('/_confirm', { proposalId: p.id, ok: true })).data.done,
    true,
  )
  const q = await propose('record_expense', { amount: 5, note: 'tea' })
  const no = await call('/_confirm', { proposalId: q.id, ok: false })
  assert.deepEqual(no, {
    ok: true,
    data: { done: false, message: 'Cancelled' },
  })
})

Deno.test('fake tools: an unknown id is expired; every tool input is flat; lists need a token', async () => {
  assert.equal(
    (await call('/_confirm', { proposalId: 'nope', ok: true })).code,
    'expired',
  )
  const { tools } = await call('/', undefined, 'GET')
  for (const t of tools) {
    for (
      const prop of Object.values(t.input.properties ?? {}) as {
        type: string
      }[]
    ) {
      assert.ok(['string', 'number', 'integer', 'boolean'].includes(prop.type))
    }
  }
  const res = await handler(new Request('http://x/', { method: 'GET' }))
  assert.equal(res.status, 401)
})

Deno.test('fake tools: search_guide lists as a retrieval tool and answers in the retrieval shape', async () => {
  const plain = await call('/', undefined, 'GET')
  assert.ok(!plain.tools.some((t: { name: string }) => t.name === 'search_guide'))
  const listed = await call('/', undefined, 'GET', 'chat-token')
  const spec = listed.tools.find((t: { name: string }) => t.name === 'search_guide')
  assert.equal(spec.risk, 'read')
  assert.equal(spec.kind, 'retrieval')
  assert.deepEqual(spec.input.required, ['query'])

  const found = await call('/search_guide', { input: { query: 'how do I take a payment' } })
  assert.equal(found.ok, true)
  assert.equal(found.data.covered, true)
  assert.equal(found.data.store, 'guide')
  assert.equal(found.data.model, 'fake-embed')
  assert.equal(found.data.results.length, 3)
  assert.equal(found.data.results[0].heading, 'Take a payment')
  for (const key of ['id', 'source', 'heading', 'text', 'score']) assert.ok(key in found.data.results[0])
  assert.equal(typeof found.data.timing.embedMs, 'number')
  assert.equal(typeof found.data.timing.searchMs, 'number')

  const none = await call('/search_guide', { input: { query: 'run payroll' } })
  assert.equal(none.data.covered, false)
  assert.deepEqual(none.data.results, [])
})
