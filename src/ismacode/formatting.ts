import { IsmaError, IsmaSandboxError } from './errors.js'
import { MAX_STRING_LENGTH, readField } from './shared.js'
import {
  displayValue,
  explicitMemoryName,
  explicitMemoryReference,
  normalizeMemoryName,
  normalizeText,
} from './text.js'
import type { IsmaValue } from './types.js'

/** comparte el formato de plantillas entre el intérprete y el jit. */
export function renderTextWithMemory(
  text: string,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
): string {
  const rendered = renderTextInner(text, memory, line)
  if (rendered.length > MAX_STRING_LENGTH)
    throw new IsmaSandboxError(`El texto supera el límite seguro de ${MAX_STRING_LENGTH} caracteres.`, { line })
  return rendered
}

function renderTextInner(
  text: string,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
): string {
  const quoted = text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith('“') && text.endsWith('”')))
  const unquoted = quoted ? text.slice(1, -1) : text

  if (unquoted.includes('{') || unquoted.includes('\\}')) {
    let length = unquoted.length
    if (length > MAX_STRING_LENGTH) throw new IsmaSandboxError('El texto supera el límite seguro.', { line })
    return unquoted.replace(/\\[\\{}]|\{([^{}]+)\}/g, (full, inner: string | undefined) => {
      const replacement = inner === undefined
        ? (full === '\\\\' ? full : full.slice(1))
        : resolveBracedToken(inner, memory, line) ?? full
      length += replacement.length - full.length
      if (length > MAX_STRING_LENGTH) throw new IsmaSandboxError('El texto supera el límite seguro.', { line })
      return replacement
    })
  }

  if (quoted) return unquoted

  const exactName = normalizeMemoryName(unquoted)
  if (memory.has(exactName))
    return displayValue(memory.get(exactName) as IsmaValue)

  const fieldMatch = unquoted.match(/^el\s+campo\s+(.+)\s+de\s+(.+)$/i)
  if (fieldMatch) {
    const value = resolveMemoryPath(fieldMatch[2], memory, line, true) as IsmaValue
    return displayValue(readField(value, fieldMatch[1], line))
  }

  const normalized = normalizeText(unquoted)
  const keysMatch = normalized.match(/^los campos de (.+)$/)
  if (keysMatch) {
    const name = normalizeMemoryName(keysMatch[1])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    const value = memory.get(name) as IsmaValue
    if (value === null || Array.isArray(value) || typeof value !== 'object')
      throw new IsmaError(`'${name}' no es un objeto con campos.`, { line })
    return displayValue(Object.keys(value))
  }

  const fieldCountMatch = normalized.match(
    /^(?:cuant(?:os|as) campos hay en|(?:la |el )?(?:cantidad|numero) de campos (?:de|en)) (.+)$/,
  )
  if (fieldCountMatch) {
    const name = normalizeMemoryName(fieldCountMatch[1])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    const value = memory.get(name) as IsmaValue
    if (value === null || Array.isArray(value) || typeof value !== 'object')
      throw new IsmaError(`'${name}' no es un objeto con campos.`, { line })
    return String(Object.keys(value).length)
  }

  const firstItemMatch = normalized.match(/^(?:el )?primer(?:o)?(?: elemento)? de (.+)$/)
  if (firstItemMatch) {
    const name = normalizeMemoryName(firstItemMatch[1])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    const value = memory.get(name) as IsmaValue
    if (!Array.isArray(value)) throw new IsmaError(`'${name}' no es una lista.`, { line })
    if (value.length === 0)
      throw new IsmaError('La lista está vacía y no tiene elementos para leer.', { line })
    return displayValue(value[0])
  }

  const lastItemMatch = normalized.match(/^(?:el )?ultimo(?: elemento)? de (.+)$/)
  if (lastItemMatch) {
    const name = normalizeMemoryName(lastItemMatch[1])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    const value = memory.get(name) as IsmaValue
    if (!Array.isArray(value)) throw new IsmaError(`'${name}' no es una lista.`, { line })
    if (value.length === 0)
      throw new IsmaError('La lista está vacía y no tiene elementos para leer.', { line })
    return displayValue(value[value.length - 1])
  }

  const indexItemMatch = normalized.match(/^el elemento (.+?) de (.+)$/)
  if (indexItemMatch) {
    const positionSource = indexItemMatch[1].trim()
    const name = normalizeMemoryName(indexItemMatch[2])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    const value = memory.get(name) as IsmaValue
    if (!Array.isArray(value)) throw new IsmaError(`'${name}' no es una lista.`, { line })
    if (value.length === 0)
      throw new IsmaError('La lista está vacía y no tiene elementos para leer.', { line })
    let rawIndex: IsmaValue
    if (/^-?\d+(?:[.,]\d+)?$/.test(positionSource)) {
      rawIndex = Number(positionSource.replace(',', '.'))
    } else {
      const explicitRef = positionSource.match(/^(?:el valor de|lo guardado como) (.+)$/)
      const positionName = normalizeMemoryName(explicitRef ? explicitRef[1] : positionSource)
      if (!memory.has(positionName))
        throw new IsmaError(`Todavía no has guardado '${positionName}'.`, { line })
      rawIndex = memory.get(positionName) as IsmaValue
    }
    if (typeof rawIndex !== 'number' || !Number.isInteger(rawIndex) || rawIndex < 1)
      throw new IsmaError('La posición de un elemento debe ser un número entero a partir de 1.', { line })
    if (rawIndex > value.length)
      throw new IsmaError(`La lista solo tiene ${value.length} ${value.length === 1 ? 'elemento' : 'elementos'}; no existe la posición ${rawIndex}.`, { line })
    return displayValue(value[rawIndex - 1])
  }

  const countMatch = normalized.match(
    /^(?:cuant(?:os|as) (?:elementos|cosas) hay en|(?:la |el )?(?:cantidad|numero) de elementos? (?:de|en)) (.+)$/,
  )
  if (countMatch) {
    const name = normalizeMemoryName(countMatch[1])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    const value = memory.get(name) as IsmaValue
    if (!Array.isArray(value)) throw new IsmaError(`'${name}' no es una lista.`, { line })
    return String(value.length)
  }

  const reference = explicitMemoryReference(unquoted)
  if (!reference) return unquoted
  if (!memory.has(reference.name))
    throw new IsmaError(`Todavía no has guardado '${reference.name}'.`, { line })
  return `${reference.prefix}${displayValue(memory.get(reference.name) as IsmaValue)}`.trimEnd()
}

function resolveMemoryPath(
  path: string,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
  strict: boolean,
): IsmaValue | undefined {
  const parts = path.trim().split('.')
  const name = normalizeMemoryName(parts.shift() ?? '')
  if (!memory.has(name)) {
    if (!strict) return undefined
    throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
  }
  let value = memory.get(name) as IsmaValue
  for (const field of parts) value = readField(value, field.trim(), line)
  return value
}

export function resolveBracedToken(
  token: string,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
  strict = true,
): string | null {
  const trimmed = token.trim()
  const explicitName = explicitMemoryName(trimmed)
  if (explicitName) {
    if (!memory.has(explicitName)) {
      if (!strict) return null
      throw new IsmaError(`Todavía no has guardado '${explicitName}'.`, { line })
    }
    return displayValue(memory.get(explicitName) as IsmaValue)
  }
  const fieldMatch = trimmed.match(/^el\s+campo\s+(.+)\s+de\s+(.+)$/i)
  if (fieldMatch) {
    const value = resolveMemoryPath(fieldMatch[2], memory, line, strict)
    return value === undefined ? null : displayValue(readField(value, fieldMatch[1], line))
  }
  if (trimmed.includes('.')) {
    const value = resolveMemoryPath(trimmed, memory, line, strict)
    return value === undefined ? null : displayValue(value)
  }
  const exact = normalizeMemoryName(trimmed)
  if (memory.has(exact)) return displayValue(memory.get(exact) as IsmaValue)
  if (!strict) return null
  throw new IsmaError(`Todavía no has guardado '${exact}'.`, { line })
}
