// Tries each model id given on the command line: one OpenRouter request with one tool, pinned to Amazon Bedrock.
// Usage: deno run --env-file=.env.local --allow-net --allow-env scripts/try-model.ts <model-id> [<model-id> ...]
// Prints per model: HTTP status, whether a tool call came back, the serving provider, usage and milliseconds.
// Never prints the key or the response body.

const KEY = Deno.env.get('AWS_MODEL_KEY')
if (!KEY) {
  console.error('AWS_MODEL_KEY is not set (check .env.local).')
  Deno.exit(1)
}

const models = Deno.args
if (models.length === 0) {
  console.error('Give at least one model id, e.g. anthropic/claude-haiku-5.5')
  Deno.exit(1)
}

const URL_BASE = 'https://openrouter.ai/api/v1/chat/completions'

for (const model of models) {
  const body = {
    model,
    messages: [{ role: 'user', content: 'What time is it? Use the tool.' }],
    tools: [
      {
        type: 'function',
        function: {
          name: 'get_time',
          description: 'Returns the current time.',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
      },
    ],
    tool_choice: 'auto',
    max_tokens: 200,
    temperature: 0.2,
    provider: { only: ['amazon-bedrock'], allow_fallbacks: false },
  }

  const started = performance.now()
  let status = 0
  let line = ''
  try {
    const res = await fetch(URL_BASE, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    status = res.status
    const ms = Math.round(performance.now() - started)
    const data = await res.json().catch(() => null)
    if (!res.ok || !data) {
      line = `${model}: HTTP ${status}, no answer (${ms} ms)`
    } else {
      const calls = data?.choices?.[0]?.message?.tool_calls ?? []
      const toolCalled = calls.some((c: { function?: { name?: string } }) => c?.function?.name === 'get_time')
      line = [
        `${model}:`,
        `HTTP ${status}`,
        `tool call: ${toolCalled ? 'yes' : 'no'}`,
        `provider: ${data.provider ?? 'not in answer'}`,
        `usage: ${JSON.stringify(data.usage ?? {})}`,
        `${ms} ms`,
      ].join(' | ')
    }
  } catch {
    line = `${model}: request failed (network), ${Math.round(performance.now() - started)} ms`
  }
  console.log(line)
}
