import type { IsmaValue } from './types.js'

const NORMALIZE_CACHE_LIMIT = 4096
const normalizeCache = new Map<string, string>()

export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__definegetter__',
  '__definesetter__',
  '__lookupgetter__',
  '__lookupsetter__',
])

export function isForbiddenKey(key: string): boolean {
  const lower = key.trim().toLowerCase()
  return FORBIDDEN_KEYS.has(lower)
}

function isPureAscii(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 127) return false
  }
  return true
}

export function normalizeText(value: string): string {
  const hit = normalizeCache.get(value)
  if (hit !== undefined) return hit

  let s = value
  if (isPureAscii(s)) {
    s = s.toLowerCase().replace(/\s+/g, ' ').trim()
  } else {
    s = s.replace(/ñ/g, '\uE000').replace(/Ñ/g, '\uE001')
    s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    s = s.replace(/\uE000/g, 'ñ').replace(/\uE001/g, 'Ñ')
    s = s.toLocaleLowerCase('es').replace(/\s+/g, ' ').trim()
  }
  const result = s

  if (normalizeCache.size >= NORMALIZE_CACHE_LIMIT) {
    normalizeCache.clear()
  }
  normalizeCache.set(value, result)
  return result
}

export function normalizeMemoryName(value: string): string {
  return normalizeText(value.replace(/[.,;:!?]+$/g, ''))
}

export function displayValue(value: IsmaValue): string {
  if (Array.isArray(value)) return value.map(displayValue).join(', ')
  if (value === true) return 'verdadero'
  if (value === false) return 'falso'
  if (value === null) return 'nulo'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}
