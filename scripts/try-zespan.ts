// Sends one made-up turn to Zespan, to check the key and the address: no model is called and no tool server is used.
// Usage: deno run --env-file=.env.local --allow-net --allow-env scripts/try-zespan.ts
// Prints what Zespan answered. Never prints the key. The trace shows in Zespan as the session 'try-zespan'.

import { observerFromEnv } from '../server/observe.ts'

const observer = observerFromEnv((name) => Deno.env.get(name))
if (!observer.enabled) {
  console.error('ZESPAN_API_KEY is not set (check .env.local).')
  Deno.exit(1)
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const model = 'anthropic/claude-haiku-5.5'

const trace = observer.turn({
  provider: { kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model, apiKey: 'not-used' },
  inputKind: 'say',
  sessionId: 'try-zespan',
})

let asked = 0
const provider = trace.provider({
  async complete() {
    await pause(300)
    asked += 1
    return asked === 1
      ? {
          text: '',
          toolCalls: [{ id: 'call_1', name: 'get_floor', input: {} }],
          usage: { input: 900, output: 20 },
          servedBy: 'Amazon Bedrock',
        }
      : { text: 'PC 3 is free.', toolCalls: [], usage: { input: 960, output: 12 }, servedBy: 'Amazon Bedrock' }
  },
})
const tools = trace.tools({
  async list() {
    await pause(40)
    return [{ name: 'get_floor', description: 'The floor now.', input: {}, risk: 'read', label: 'Checking the floor…' }]
  },
  async call() {
    await pause(120)
    return { ok: true, data: { free: ['PC 3'] } }
  },
})

const input = {
  system: 'A made-up turn, to try the tracing.',
  messages: [{ role: 'user' as const, text: 'Is PC 3 free?' }],
  tools: await tools.list(),
  maxTokens: 600,
  signal: AbortSignal.timeout(5000),
}
await provider.complete(input)
await tools.call('get_floor', {})
await provider.complete(input)
trace.event({ type: 'text', text: 'PC 3 is free.' })
trace.event({
  type: 'done',
  history: [],
  outcome: 'answered',
  usage: { input: 1860, output: 32 },
  model,
  servedBy: 'Amazon Bedrock',
  toolNames: ['get_floor'],
})
trace.end()
await observer.flush()

const { sent, failed, lastProblem } = observer.stats()
console.log(failed === 0 ? `Zespan took ${sent} spans.` : `Zespan did not take ${failed} spans: ${lastProblem}.`)
Deno.exit(failed === 0 ? 0 : 1)
