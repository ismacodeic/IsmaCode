import { IsmaSandboxError } from './errors.js'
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
    s = s.normalize('NFD').replace(/([nN])\u0303|[\u0300-\u036f]/g, (_match, enye: string | undefined) => enye ? (enye === 'n' ? 'ñ' : 'Ñ') : '')
    s = s.toLocaleLowerCase('es').replace(/\s+/g, ' ').trim()
  }
  const result = s

  if (normalizeCache.size >= NORMALIZE_CACHE_LIMIT) {
    normalizeCache.clear()
  }
  normalizeCache.set(value, result)
  return result
}

export function isCommentLine(source: string): boolean {
  const trimmed = source.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('#') || trimmed.startsWith('//')) return true
  const normalized = normalizeText(trimmed)
  return normalized.startsWith('nota:') || normalized.startsWith('comentario:')
}

export function normalizeMemoryName(value: string): string {
  return normalizeText(value.replace(/[.,;:!?]+$/g, ''))
}

export function explicitMemoryReference(
  value: string,
): { name: string; prefix: string } | undefined {
  const match = value.match(
    /(?:el\s+valor\s+de|lo\s+guardado\s+como|lo\s+que\s+guardaste\s+como)\s+([\p{L}\p{N}_ -]+?)[.,;:!?]*$/iu,
  )
  if (!match || match.index === undefined) return undefined
  const name = normalizeMemoryName(match[1])
  if (!name) return undefined
  return { name, prefix: value.slice(0, match.index) }
}

export function explicitMemoryName(value: string): string | undefined {
  const match = normalizeText(value).match(
    /^(?:el valor de|lo guardado como|lo que guardaste como) (.+)$/,
  )
  if (!match) return undefined
  const name = normalizeMemoryName(match[1])
  return name || undefined
}

// armamos la salida por partes y paramos si el valor se hace demasiado grande.
const MAX_FORMAT_CHARS = 500_000
const MAX_FORMAT_NODES = 100_000
const MAX_FORMAT_DEPTH = 100

// el motor es síncrono; restaurar el plazo anterior permite ejecuciones anidadas
// sin perder el plazo de la ejecución exterior.
let formatDeadline: number | undefined
export function withFormatTimeLimit<T>(maxTimeMs: number | undefined, action: () => T): T {
  const previous = formatDeadline
  if (maxTimeMs !== undefined) {
    const deadline = Date.now() + maxTimeMs
    formatDeadline = previous === undefined ? deadline : Math.min(previous, deadline)
  }
  try { return action() }
  finally { formatDeadline = previous }
}

let graphemeSegmenter: Intl.Segmenter | undefined
export function countTextGraphemes(text: string): number {
  if (text.length > MAX_FORMAT_CHARS)
    throw new IsmaSandboxError('El texto supera el límite seguro de 500000 caracteres.')
  graphemeSegmenter ??= new Intl.Segmenter('es', { granularity: 'grapheme' })
  let count = 0
  for (const _segment of graphemeSegmenter.segment(text)) {
    count++
    if ((count & 255) === 0 && formatDeadline !== undefined && Date.now() > formatDeadline)
      throw new IsmaSandboxError('El programa superó el tiempo máximo al contar caracteres.')
  }
  return count
}

type FormatState = { parts: string[]; length: number; nodes: number; active: WeakSet<object> }
function appendFormat(state: FormatState, text: string): void {
  state.length += text.length
  if (state.length > MAX_FORMAT_CHARS) throw new IsmaSandboxError('El texto supera el límite seguro de 500000 caracteres.')
  state.parts.push(text)
}
function enterFormat(state: FormatState, value: IsmaValue, depth: number): boolean {
  if (formatDeadline !== undefined && (state.nodes & 63) === 0 && Date.now() > formatDeadline) {
    throw new IsmaSandboxError('El programa superó el tiempo máximo durante el formato de valores.')
  }
  if (++state.nodes > MAX_FORMAT_NODES || depth > MAX_FORMAT_DEPTH) {
    throw new IsmaSandboxError('El valor supera el límite seguro de formato.')
  }
  if (value !== null && typeof value === 'object') {
    if (state.active.has(value)) throw new IsmaSandboxError('No se puede formatear un valor circular.')
    state.active.add(value)
    return true
  }
  return false
}
function writeJson(state: FormatState, value: IsmaValue, depth: number, pretty: boolean): void {
  const object = enterFormat(state, value, depth)
  try {
    if (!object) {
      if (typeof value === 'string' && value.length > MAX_FORMAT_CHARS - state.length) {
        throw new IsmaSandboxError('El texto supera el límite seguro de 500000 caracteres.')
      }
      appendFormat(state, JSON.stringify(value))
      return
    }
    const isArray = Array.isArray(value)
    const keys = isArray ? [] : Object.keys(value as object)
    const size = isArray ? (value as IsmaValue[]).length : keys.length
    if (size > MAX_FORMAT_NODES - state.nodes) throw new IsmaSandboxError('El valor supera el límite seguro de formato.')
    appendFormat(state, isArray ? '[' : '{')
    const record = value as Record<string, IsmaValue>
    for (let i = 0; i < size; i++) {
      if (i) appendFormat(state, ',')
      if (pretty) appendFormat(state, '\n' + '  '.repeat(depth + 1))
      if (!isArray) {
        const key = keys[i]
        if (key.length > MAX_FORMAT_CHARS - state.length) throw new IsmaSandboxError('El texto supera el límite seguro de 500000 caracteres.')
        appendFormat(state, JSON.stringify(key) + (pretty ? ': ' : ':'))
      }
      const child = isArray ? (value as IsmaValue[])[i] ?? null : record[keys[i]]
      writeJson(state, child, depth + 1, pretty)
    }
    if (pretty && size) appendFormat(state, '\n' + '  '.repeat(depth))
    appendFormat(state, isArray ? ']' : '}')
  } finally { if (object) state.active.delete(value as object) }
}
export function boundedJsonStringify(value: IsmaValue, pretty = false): string {
  const state: FormatState = { parts: [], length: 0, nodes: 0, active: new WeakSet() }
  writeJson(state, value, 0, pretty)
  return state.parts.join('')
}

export function displayValue(value: IsmaValue): string {
  const state: FormatState = { parts: [], length: 0, nodes: 0, active: new WeakSet() }
  function write(item: IsmaValue, depth: number): void {
    if (!Array.isArray(item)) {
      if (item !== null && typeof item === 'object') { writeJson(state, item, depth, false); return }
      enterFormat(state, item, depth)
      const text = item === true ? 'verdadero' : item === false ? 'falso' : item === null ? 'nulo' : String(item)
      appendFormat(state, text)
      return
    }
    enterFormat(state, item, depth)
    try {
      for (let i = 0; i < item.length; i++) {
        if (i) appendFormat(state, ', ')
        write(item[i], depth + 1)
      }
    } finally { state.active.delete(item) }
  }
  write(value, 0)
  return state.parts.join('')
}
