// What the answer is not allowed to carry out: long numbers, key-shaped strings and the app's tool names.

const KEY_LIKE = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]{32,}(?![A-Za-z0-9+/=_-])/g, // 32+ of hex or base64, no spaces
]
const NUMBER_RUN = /\+?\d(?:[ -]?\d)+/g // digits, with a space or a dash between, a leading + allowed
const MIN_DIGITS = 10

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** `text` with long numbers, key-shaped strings and the tool names hidden; `count` is how many were hidden. */
export function redactAnswer(text: string, toolNames: string[] = []): { text: string; count: number } {
  let count = 0
  let out = text

  const names = [...new Set(toolNames.filter((name) => name.length > 0))].sort((a, b) => b.length - a.length)
  if (names.length > 0) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_])(?:${names.map(escape).join('|')})(?![A-Za-z0-9_])`, 'g')
    out = out.replace(pattern, () => (count++, 'the app'))
  }
  for (const pattern of KEY_LIKE) out = out.replace(pattern, () => (count++, '[hidden]'))
  out = out.replace(NUMBER_RUN, (run) => {
    if (run.replace(/\D/g, '').length < MIN_DIGITS) return run
    count++
    return '[number hidden]'
  })
  return { text: out, count }
}

/**
 * Holds streamed pieces until a sentence end, a newline or 120 characters, so a number split across pieces is
 * still seen whole. `push` returns what can be sent now (already redacted); `flush` returns the rest.
 */
export function makeDeltaRedactor(toolNames: string[] = []) {
  const MAX_HELD = 120
  let held = ''
  const clean = (text: string) => redactAnswer(text, toolNames).text
  return {
    push(piece: string): string {
      held += piece
      let cut = -1
      for (const m of held.matchAll(/[.!?](?=\s)\s?|\n/g)) cut = m.index + m[0].length
      if (cut < 0 && held.length >= MAX_HELD) {
        // Never cut inside a trailing run of digits, or between a word and the rest of it.
        const digits = held.search(/\+?\d[\d +-]*$/)
        const space = held.lastIndexOf(' ')
        cut = digits > 0 ? digits : space > 0 ? space + 1 : held.length
      }
      if (cut <= 0) return ''
      const out = held.slice(0, cut)
      held = held.slice(cut)
      return clean(out)
    },
    flush(): string {
      const out = held
      held = ''
      return clean(out)
    },
  }
}
