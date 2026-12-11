export class IsmaError extends Error {
  readonly line?: number
  readonly hint?: string

  constructor(message: string, options: { line?: number; hint?: string } = {}) {
    super(message)
    this.name = 'IsmaError'
    this.line = options.line
    this.hint = options.hint
  }

  format(): string {
    const location = this.line ? `En la línea ${this.line}: ` : ''
    const suggestion = this.hint ? `\nSugerencia: ${this.hint}` : ''
    return `${location}${this.message}${suggestion}`
  }
}

function levenshtein(a: string, b: string): number {
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  let curr = new Array<number>(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    for (let j = 1; j <= b.length; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + c)
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[b.length]
}

export function findClosestMatch(
  target: string,
  candidates: Iterable<string>,
): string | undefined {
  const needle = target.trim().toLocaleLowerCase('es')
  if (!needle) return undefined
  let best: string | undefined
  let bestDist = Infinity
  for (const cand of candidates) {
    const s = cand.trim().toLocaleLowerCase('es')
    if (!s || s === needle) continue
    const d = levenshtein(needle, s)
    const maxDist =
      needle.length <= 4 ? 2 : Math.max(2, Math.floor(needle.length * 0.45))
    if (d <= maxDist && d < bestDist) {
      bestDist = d
      best = cand
    }
  }
  return best
}
