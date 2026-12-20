export class IsmaError extends Error {
  readonly line?: number
  readonly file?: string
  readonly hint?: string

  constructor(message: string, options: { line?: number; file?: string; hint?: string } = {}) {
    super(message)
    this.name = 'IsmaError'
    this.line = options.line
    this.file = options.file
    this.hint = options.hint
  }

  format(): string {
    const location = this.file
      ? this.line ? `En ${this.file}, línea ${this.line}: ` : `En ${this.file}: `
      : this.line ? `En la línea ${this.line}: ` : ''
    const suggestion = this.hint ? `\nSugerencia: ${this.hint}` : ''
    return `${location}${this.message}${suggestion}`
  }
}

export class IsmaSandboxError extends IsmaError {}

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
  // acotamos las sugerencias para que nombres enormes o miles de opciones no se coman la cpu.
  if (!needle || needle.length > 256) return undefined
  const maxDist = needle.length <= 4 ? 2 : Math.max(2, Math.floor(needle.length * 0.45))
  let budget = 2_000_000
  let best: string | undefined
  let bestDist = Infinity
  for (const cand of candidates) {
    const s = cand.trim().toLocaleLowerCase('es')
    if (!s || s === needle || Math.abs(s.length - needle.length) > maxDist) continue
    const cost = s.length * needle.length
    if (cost > budget) break
    budget -= cost
    const d = levenshtein(needle, s)
    if (d <= maxDist && d < bestDist) {
      bestDist = d
      best = cand
    }
  }
  return best
}
