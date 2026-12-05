// The tool client: lists and calls an app's tools over the tool protocol, only at origins the server allows.

import { AgentError } from './errors.ts'
import type { ToolResult, ToolSpec } from './types.ts'

export interface ToolClient {
  list(): Promise<ToolSpec[]>
  call(name: string, input: Record<string, unknown>): Promise<ToolResult>
}

/** The client the voice gateway uses: the loop's client, plus confirming a proposal. */
export interface ConfirmingToolClient extends ToolClient {
  /** Runs (ok) or declines (not ok) the proposal with this id. */
  confirm(proposalId: string, ok: boolean): Promise<ToolResult>
}

const NAME = /^[a-z_]{1,40}$/
const TIMEOUT_MS = 6000

const noAnswer = (): ToolResult => ({ ok: false, code: 'tool_failed', message: 'The tool did not answer', retryable: true })

/** `ALLOWED_TOOL_ORIGINS` (comma-separated) as a list of origins; entries that are not URLs are dropped. */
export function parseOrigins(text: string | undefined): string[] {
  const origins: string[] = []
  for (const part of (text ?? '').split(',')) {
    const origin = originOf(part.trim())
    if (origin) origins.push(origin)
  }
  return origins
}

function originOf(url: string): string | null {
  try {
    const origin = new URL(url).origin
    return origin === 'null' ? null : origin
  } catch {
    return null
  }
}

export function toolClient(
  tools: { url: string; token: string },
  allowedOrigins: string[],
  options: { timeoutMs?: number } = {},
): ConfirmingToolClient {
  const origin = originOf(tools.url)
  if (!origin || !allowedOrigins.includes(origin)) throw new AgentError('bad_request', 'tool origin not allowed')

  const base = tools.url.replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS

  // No redirects: the token is never sent anywhere but the allowed origin.
  const send = (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { ...init.headers, Authorization: `Bearer ${tools.token}` },
    })

  return {
    async list() {
      let body: unknown
      try {
        const res = await send(base)
        if (!res.ok) throw new Error(String(res.status))
        body = await res.json()
      } catch {
        throw new AgentError('tools_failed')
      }
      const specs = (body as { tools?: unknown })?.tools
      if (!Array.isArray(specs)) throw new AgentError('tools_failed')
      return specs.filter((s): s is ToolSpec => typeof s?.name === 'string' && NAME.test(s.name))
    },

    async call(name, input) {
      if (!NAME.test(name)) return { ok: false, code: 'unknown_tool', message: 'There is no tool by that name' }
      try {
        const res = await send(`${base}/${name}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ input }),
        })
        const result = await res.json()
        return typeof result?.ok === 'boolean' ? (result as ToolResult) : noAnswer()
      } catch {
        return noAnswer()
      }
    },

    async confirm(proposalId, ok) {
      try {
        const res = await send(`${base}/_confirm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ proposalId, ok }),
        })
        const result = await res.json()
        return typeof result?.ok === 'boolean' ? (result as ToolResult) : noAnswer()
      } catch {
        return noAnswer()
      }
    },
  }
}
