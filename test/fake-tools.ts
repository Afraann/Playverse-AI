// A fake café tool server for building against. Speaks the tool protocol (GET list, POST <name>, POST _confirm).
// Any bearer token is accepted. Run: deno task fake-tools   (port 8788; override with PORT)

import type { Proposal, ToolResult, ToolSpec } from '../server/types.ts'

const none = { type: 'object', properties: {} }

export const SPECS: (ToolSpec & { kind?: 'retrieval' })[] = [
  {
    name: 'get_floor',
    description: 'The PCs and consoles and who is on them.',
    input: none,
    risk: 'read',
    label: 'Checking the floor…',
  },
  {
    name: 'get_today',
    description: "Today's figures.",
    input: none,
    risk: 'read',
    label: 'Checking today…',
  },
  {
    name: 'get_dues',
    description: 'Who owes the café money.',
    input: none,
    risk: 'read',
    label: 'Checking dues…',
  },
  {
    name: 'pause_session',
    description: 'Pause the session on a PC. Needs a spoken yes.',
    input: {
      type: 'object',
      properties: { pc: { type: 'integer', description: 'The PC number' } },
      required: ['pc'],
    },
    risk: 'confirm',
    label: 'Preparing the pause…',
  },
  {
    name: 'record_expense',
    description: 'Record an expense. Needs a tap on the card.',
    input: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: 'Rupees' },
        note: { type: 'string', description: 'What it was for' },
      },
      required: ['amount', 'note'],
    },
    risk: 'confirm',
    label: 'Preparing the expense…',
  },
  {
    name: 'search_guide',
    description: 'Search the guide of the made-up app for how to do something. Answer only from what it returns.',
    input: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 2, maxLength: 200 } },
      required: ['query'],
      additionalProperties: false,
    },
    risk: 'read',
    kind: 'retrieval',
    label: 'Looking in the guide…',
  },
]

const GUIDE = [
  { id: 'timers.md#0@v1', source: 'Timers', heading: 'Start a timer', text: 'Open a table, then tap Start timer. The clock runs until you tap Stop.' },
  { id: 'payments.md#0@v1', source: 'Payments', heading: 'Take a payment', text: 'Tap Pay on the table, pick cash or card, then tap Done.' },
  { id: 'printing.md#0@v1', source: 'Printing', heading: 'Print a receipt', text: 'After a payment, tap Receipt and choose the printer.' },
]

function searchGuide(input: Record<string, unknown>): ToolResult {
  const query = String(input.query ?? '').toLowerCase()
  const base = { store: 'guide', model: 'fake-embed', timing: { embedMs: 12, searchMs: 3 } }
  if (query.includes('payroll')) return { ok: true, data: { covered: false, results: [], ...base } }
  const words = query.split(/\W+/).filter((w) => w.length > 2)
  const results = GUIDE.map((section) => {
    const hay = `${section.heading} ${section.text}`.toLowerCase()
    const hits = words.filter((w) => hay.includes(w)).length
    return { ...section, score: Math.min(0.95, 0.5 + 0.15 * hits) }
  }).sort((a, b) => b.score - a.score)
  return { ok: true, data: { covered: true, results, ...base } }
}

const FLOOR = {
  pcs: [
    { pc: 1, free: true },
    { pc: 2, free: true },
    { pc: 3, player: 'Ravi', minutesLeft: 40 },
    { pc: 4, player: 'Aman', minutesLeft: 75 },
    { pc: 5, free: true },
    { pc: 6, player: 'Sneha', minutesLeft: 10 },
  ],
  consoles: [
    { name: 'PS5 1', player: 'Karan', minutesLeft: 55, paused: false },
    { name: 'PS5 2', player: 'Dev', minutesLeft: 20, paused: true },
  ],
}
const TODAY = { takings: 'Rs 4,820', sessions: 23, expenses: 'Rs 650' }
const DUES = [
  { name: 'Rohit', owes: 'Rs 300' },
  { name: 'Meera', owes: 'Rs 150' },
  { name: 'Ishaan', owes: 'Rs 90' },
]

interface Pending {
  proposal: Proposal
  tapped: boolean
}
const pending = new Map<string, Pending>()

function propose(proposal: Proposal): ToolResult {
  pending.set(proposal.id, { proposal, tapped: false })
  return { ok: true, needsConfirmation: proposal }
}

function runTool(name: string, input: Record<string, unknown>): ToolResult {
  switch (name) {
    case 'get_floor':
      return { ok: true, data: FLOOR }
    case 'get_today':
      return { ok: true, data: TODAY }
    case 'get_dues':
      return { ok: true, data: DUES }
    case 'search_guide':
      return searchGuide(input)
    case 'pause_session': {
      const pc = Number(input.pc)
      return propose({
        id: crypto.randomUUID(),
        action: 'pause_session',
        args: { pc },
        summary: `Pause PC ${pc}?`,
        spokenYes: true,
      })
    }
    case 'record_expense':
      return propose({
        id: crypto.randomUUID(),
        action: 'record_expense',
        args: { amount: Number(input.amount), note: String(input.note ?? '') },
        summary: `Record Rs ${Number(input.amount)} for ${String(input.note ?? '')}?`,
        spokenYes: false,
      })
    default:
      return {
        ok: false,
        code: 'unknown_tool',
        message: 'There is no tool by that name',
      }
  }
}

function confirm(proposalId: string, ok: boolean): ToolResult {
  const entry = pending.get(proposalId)
  if (!entry) {
    return { ok: false, code: 'expired', message: 'That request has expired' }
  }
  if (!ok) {
    pending.delete(proposalId)
    return { ok: true, data: { done: false, message: 'Cancelled' } }
  }
  if (!entry.proposal.spokenYes && !entry.tapped) {
    return {
      ok: false,
      code: 'tap_required',
      message: 'Tap the card to confirm',
    }
  }
  pending.delete(proposalId)
  return {
    ok: true,
    data: {
      done: true,
      message: `Done: ${entry.proposal.summary.replace(/\?$/, '')}`,
    },
  }
}

const reply = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

export function handler(req: Request): Promise<Response> | Response {
  const url = new URL(req.url)
  if (!req.headers.get('Authorization')?.startsWith('Bearer ')) {
    return reply({ ok: false, code: 'unauthorised', message: 'No token' }, 401)
  }
  const path = url.pathname.replace(/\/+$/, '')
  const tap = path.match(/\/_tap\/([^/]+)$/)
  if (req.method === 'POST' && tap) {
    const entry = pending.get(tap[1])
    if (!entry) {
      return reply({
        ok: false,
        code: 'expired',
        message: 'That request has expired',
      })
    }
    entry.tapped = true
    return reply({ ok: true, data: { tapped: true } })
  }
  if (req.method === 'GET') {
    // Like the real tool server: only a chat token (one containing "chat") lists the guide search.
    const token = req.headers.get('Authorization') ?? ''
    return reply({ tools: token.includes('chat') ? SPECS : SPECS.filter((s) => s.kind !== 'retrieval') })
  }
  if (req.method !== 'POST') {
    return reply(
      { ok: false, code: 'bad_request', message: 'GET or POST' },
      405,
    )
  }
  const name = path.split('/').pop() ?? ''
  return req.json().then((body) => {
    if (name === '_confirm') {
      return reply(confirm(String(body?.proposalId), body?.ok === true))
    }
    return reply(runTool(name, body?.input ?? {}))
  }, () => reply({ ok: false, code: 'bad_request', message: 'Not JSON' }, 400))
}

if (import.meta.main) {
  const port = Number(Deno.env.get('PORT') ?? 8788)
  Deno.serve({ hostname: '127.0.0.1', port }, handler)
}
