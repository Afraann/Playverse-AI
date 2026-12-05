// What an answer may not carry out.

import assert from 'node:assert/strict'
import { makeDeltaRedactor, redactAnswer } from '../server/redact.ts'

Deno.test('a phone number is hidden, in any of its writings', () => {
  for (const number of ['9876543210', '+91 98765 43210', '98765-43210-12']) {
    const out = redactAnswer(`Call ${number} now.`)
    assert.equal(out.text, 'Call [number hidden] now.')
    assert.equal(out.count, 1)
  }
})

Deno.test('amounts, dates, PC numbers and times are left alone', () => {
  const text = 'Today ₹1,240 came in from PC 12 and PC 7 on 2026-12-06 at 10:30, 3.5 hours, ₹12,40,000 in all.'
  assert.deepEqual(redactAnswer(text), { text, count: 0 })
})

Deno.test('a tool name becomes "the app", whole words only', () => {
  const out = redactAnswer('I used get_floor and then get_floor_extra, not xget_floor.', ['get_floor'])
  assert.equal(out.text, 'I used the app and then get_floor_extra, not xget_floor.')
  assert.equal(out.count, 1)
})

Deno.test('key-shaped strings are hidden', () => {
  const secrets = [
    'sk-or-v1-abcdef0123456789abcdef',
    'AKIAABCDEFGHIJKLMNOP',
    'a3f9c2d41b7e4a0c9d8e7f6a5b4c3d2e1f0a9b8c',
    'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5',
  ]
  for (const secret of secrets) {
    const out = redactAnswer(`The key is ${secret}.`)
    assert.equal(out.text, 'The key is [hidden].', secret)
    assert.equal(out.count, 1)
  }
})

Deno.test('plain text of ordinary length is untouched', () => {
  const text = 'There are two PCs free in the lounge, and Ravi has 1 h 20 m left on PC 12.'
  assert.equal(redactAnswer(text, ['get_floor']).text, text)
})

Deno.test('pieces are held to a sentence end, so a number split across pieces is still hidden', () => {
  const hold = makeDeltaRedactor(['get_floor'])
  const sent: string[] = []
  for (const piece of ['Call 98765', ' 4321', '0 or use get_fl', 'oor. Then ', 'wait.']) sent.push(hold.push(piece))
  sent.push(hold.flush())
  assert.deepEqual(sent.slice(0, 3), ['', '', ''])
  assert.equal(sent.join(''), 'Call [number hidden] or use the app. Then wait.')
  assert.equal(sent.includes('Call [number hidden] or use the app. '), true)
})

Deno.test('a long run without a sentence end is sent at 120 characters, not inside a trailing number', () => {
  const hold = makeDeltaRedactor()
  const out = hold.push('word '.repeat(23) + '98765 4')
  assert.equal(out, 'word '.repeat(23))
  assert.equal(hold.push('3210 done'), '')
  assert.equal(hold.flush(), '[number hidden] done')
})
