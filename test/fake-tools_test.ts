import assert from 'node:assert/strict'
import type { Proposal } from '../server/types.ts'
import { handler } from './fake-tools.ts'

const call = async (path: string, body?: unknown, method = 'POST') => {
  const res = await handler(
    new Request(`http://x${path}`, {
      method,
      headers: {
        Authorization: 'Bearer t',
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
