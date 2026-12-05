// An OpenAI-compatible provider (OpenRouter), optionally pinned to named upstream providers.

import type { Message, ProviderConfig, ToolCall, ToolSpec } from '../types.ts'
import { type Provider, ProviderError } from './provider.ts'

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
  usage?: { prompt_tokens?: number; completion_tokens?: number }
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

export function openaiProvider(config: OpenAIConfig): Provider {
  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`
  return {
    async complete({ system, messages, tools, maxTokens, signal }) {
      const body: Record<string, unknown> = {
        model: config.model,
        messages: toWireMessages(system, messages),
        max_tokens: maxTokens,
        temperature: 0.2,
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

      const data = (await res.json()) as WireResponse
      const message = data.choices?.[0]?.message ?? {}
      return {
        text: message.content ?? '',
        toolCalls: fromWireToolCalls(message.tool_calls),
        usage: { input: data.usage?.prompt_tokens ?? 0, output: data.usage?.completion_tokens ?? 0 },
        servedBy: typeof data.provider === 'string' && data.provider ? data.provider : null,
      }
    },
  }
}
