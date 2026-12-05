// An OpenAI-compatible provider (OpenRouter), optionally pinned to named upstream providers.

import type { Message, ProviderConfig, ToolCall, ToolSpec } from '../types.ts'
import { type CompleteInput, type CompleteResult, type Provider, ProviderError } from './provider.ts'

type OpenAIConfig = Extract<ProviderConfig, { kind: 'openai' }>

interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

type WireMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: WireToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

interface WireResponse {
  provider?: unknown
  choices?: { message?: { content?: string | null; tool_calls?: WireToolCall[] } }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    cost?: unknown
    cost_details?: { upstream_inference_cost?: unknown } | null
  }
}

interface WireChunk {
  provider?: unknown
  error?: unknown
  choices?: {
    delta?: {
      content?: string | null
      tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]
    }
  }[]
  usage?: WireResponse['usage'] | null
}

export function toWireMessages(system: string, messages: Message[]): WireMessage[] {
  const out: WireMessage[] = [{ role: 'system', content: system }]
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.text })
    } else if (m.role === 'assistant') {
      const wire: WireMessage = { role: 'assistant', content: m.text || null }
      if (m.toolCalls && m.toolCalls.length > 0) {
        wire.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.input) },
        }))
      }
      out.push(wire)
    } else {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: JSON.stringify(m.result) })
    }
  }
  return out
}

export function toWireTools(tools: ToolSpec[]) {
  return tools.map((t) => ({
    type: 'function' as const,
    function: { name: t.name, description: t.description, parameters: t.input },
  }))
}

function parseInput(raw: string | undefined): Record<string, unknown> {
  const text = raw || '{}'
  try {
    const value = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // fall through
  }
  return { __invalid: text }
}

export function fromWireToolCalls(calls: WireToolCall[] | undefined): ToolCall[] {
  return (calls ?? []).map((c) => ({ id: c.id, name: c.function?.name, input: parseInput(c.function?.arguments) }))
}

const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
// OpenRouter's `cost` is what it charged; with the account's own provider key (BYOK) that is 0 and the provider's own
// price is in cost_details.upstream_inference_cost. The call's cost is the two together.
const costOf = (usage: WireResponse['usage'] | null | undefined): number | null => {
  const charged = finite(usage?.cost)
  const upstream = finite(usage?.cost_details?.upstream_inference_cost)
  return charged === null && upstream === null ? null : (charged ?? 0) + (upstream ?? 0)
}

const servedByOf = (provider: unknown): string | null => typeof provider === 'string' && provider ? provider : null

export function openaiProvider(config: OpenAIConfig): Provider {
  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`

  async function send(input: CompleteInput, stream: boolean): Promise<Response> {
    const { system, messages, tools, maxTokens, signal } = input
    const body: Record<string, unknown> = {
      model: input.model ?? config.model,
      messages: toWireMessages(system, messages),
      max_tokens: maxTokens,
      temperature: 0.2,
    }
    if (stream) {
      body.stream = true
      body.stream_options = { include_usage: true }
    }
    // OpenAI-style APIs reject tool_choice without tools, so both go only when there are tools.
    if (tools.length > 0) {
      body.tools = toWireTools(tools)
      body.tool_choice = 'auto'
    }
    if (config.onlyProviders && config.onlyProviders.length > 0) {
      body.provider = { only: config.onlyProviders, allow_fallbacks: false }
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
    if (!res.ok) {
      await res.body?.cancel()
      throw new ProviderError(res.status)
    }
    return res
  }

  return {
    async complete(input) {
      const res = await send(input, false)
      const data = (await res.json()) as WireResponse
      const message = data.choices?.[0]?.message ?? {}
      return {
        text: message.content ?? '',
        toolCalls: fromWireToolCalls(message.tool_calls),
        usage: {
          input: data.usage?.prompt_tokens ?? 0,
          output: data.usage?.completion_tokens ?? 0,
          cost: costOf(data.usage),
        },
        servedBy: servedByOf(data.provider),
      }
    },

    async stream(input, onText) {
      const res = await send(input, true)
      if (!res.body) throw new ProviderError(502)
      let text = ''
      let servedBy: string | null = null
      const last: { usage?: WireResponse['usage'] } = {}
      const pending = new Map<number, WireToolCall>()

      const take = (data: string) => {
        if (data === '[DONE]') return
        let chunk: WireChunk
        try {
          chunk = JSON.parse(data)
        } catch {
          return // a line that is not ours
        }
        if (chunk.error) throw new ProviderError(502) // the stream broke after it began: the status is not known
        servedBy = servedByOf(chunk.provider) ?? servedBy
        if (chunk.usage) last.usage = chunk.usage
        const delta = chunk.choices?.[0]?.delta
        if (!delta) return
        if (typeof delta.content === 'string' && delta.content) {
          text += delta.content
          onText(delta.content)
        }
        for (const piece of delta.tool_calls ?? []) {
          const at = piece.index ?? 0
          const call = pending.get(at) ?? { id: '', type: 'function' as const, function: { name: '', arguments: '' } }
          if (piece.id) call.id = piece.id
          if (piece.function?.name) call.function.name += piece.function.name
          if (piece.function?.arguments) call.function.arguments += piece.function.arguments
          pending.set(at, call)
        }
      }

      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ''
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += value
          let at: number
          while ((at = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, at).replace(/\r$/, '')
            buffer = buffer.slice(at + 1)
            if (line.startsWith('data:')) take(line.slice(5).trim())
          }
        }
        const rest = buffer.replace(/\r$/, '')
        if (rest.startsWith('data:')) take(rest.slice(5).trim())
      } finally {
        reader.cancel().catch(() => {})
      }

      const calls = [...pending.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call)
      const result: CompleteResult = {
        text,
        toolCalls: fromWireToolCalls(calls),
        usage: {
          input: last.usage?.prompt_tokens ?? 0,
          output: last.usage?.completion_tokens ?? 0,
          cost: costOf(last.usage),
        },
        servedBy,
      }
      return result
    },
  }
}
