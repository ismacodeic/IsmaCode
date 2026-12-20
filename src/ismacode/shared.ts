import { IsmaError, IsmaSandboxError } from './errors.js'
import { normalizeText } from './text.js'
import type { ArithmeticOperator, ComparisonOperator, IsmaValue } from './types.js'

// límites y helpers compartidos por el intérprete y el jit para no desincronizarlos.

export const MAX_LIST_ITEMS = 100_000
export const MAX_OBJECT_FIELDS = 10_000
export const MAX_WHILE_ITERATIONS = 100_000
export const MAX_CALL_DEPTH = 100
export const MAX_OUTPUT_LINES = 200_000
export const MAX_OUTPUT_CHARS = 10_000_000
export const MAX_STRING_LENGTH = 500_000
export const MAX_JSON_DEPTH = 100
export const MAX_JSON_VALUES = 100_000
export const MAX_JSON_TEXT_BYTES = 10_000_000
export const MAX_TRACE_EVENTS = 100_000
export const DEFAULT_MAX_STEPS = 250_000


export function calculate(
  left: IsmaValue,
  operator: ArithmeticOperator,
  right: IsmaValue,
  line: number,
): IsmaValue {
  if (operator === 'sumar' && Array.isArray(left) && Array.isArray(right)) {
    if (left.length + right.length > MAX_LIST_ITEMS)
      throw new IsmaSandboxError(`La lista supera el límite seguro de ${MAX_LIST_ITEMS} elementos.`, { line })
    return [...left, ...right]
  }
  if (operator === 'sumar' && typeof left === 'string' && typeof right === 'string') {
    if (left.length + right.length > MAX_STRING_LENGTH)
      throw new IsmaSandboxError(`El texto supera el límite seguro de ${MAX_STRING_LENGTH} caracteres.`, { line })
    return left + right
  }
  if (typeof left !== 'number' || typeof right !== 'number') {
    throw new IsmaError('Para hacer cálculos necesito números.', { line })
  }
  if ((operator === 'dividir' || operator === 'modulo') && right === 0) {
    throw new IsmaError('No puedo dividir entre cero.', { line })
  }
  let res: number
  if (operator === 'sumar') res = left + right
  else if (operator === 'restar') res = left - right
  else if (operator === 'multiplicar') res = left * right
  else if (operator === 'modulo') res = left % right
  else res = left / right

  if (!Number.isFinite(res)) {
    throw new IsmaError(
      'El cálculo produce un número fuera del límite permitido.',
      { line },
    )
  }
  return res === 0 ? 0 : res
}

export function randomInteger(min: IsmaValue, max: IsmaValue, line: number): number {
  if (typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(min) || !Number.isFinite(max))
    throw new IsmaError('Para elegir un número al azar necesito dos números finitos.', { line })
  const low = Math.ceil(Math.min(min, max))
  const high = Math.floor(Math.max(min, max))
  if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high) || high < low || !Number.isSafeInteger(high - low + 1))
    throw new IsmaError('El intervalo aleatorio debe contener enteros seguros.', { line })
  return Math.floor(Math.random() * (high - low + 1)) + low
}

export function cloneRecord(
  record: Readonly<Record<string, IsmaValue>>,
  omitKey?: string,
): Record<string, IsmaValue> {
  // sin prototipo, __proto__ se queda como dato y no activa nada especial.
  const copy: Record<string, IsmaValue> = Object.create(null) as any
  for (const key of Object.keys(record)) {
    if (key !== omitKey) copy[key] = record[key]
  }
  return copy
}

export function valuesEqual(left: IsmaValue, right: IsmaValue, exactStrings = false): boolean {
  const pending: Array<[IsmaValue, IsmaValue]> = [[left, right]]
  const seen = new WeakMap<object, WeakSet<object>>()
  let comparisons = 0
  while (pending.length) {
    if (++comparisons > 100_000) {
      throw new IsmaSandboxError('La comparación supera el límite seguro de valores.')
    }
    const [a, b] = pending.pop()!
    if (a === b) continue
    if (typeof a === 'string' && typeof b === 'string') {
      if (exactStrings ? a !== b : normalizeText(a) !== normalizeText(b)) return false
      continue
    }
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
    if (Array.isArray(a) !== Array.isArray(b)) return false
    let partners = seen.get(a)
    if (partners?.has(b)) continue
    if (!partners) { partners = new WeakSet<object>(); seen.set(a, partners) }
    partners.add(b)
    const keys = Object.keys(a)
    if (keys.length !== Object.keys(b).length) return false
    if (comparisons + pending.length + keys.length > 100_000) {
      throw new IsmaSandboxError('La comparación supera el límite seguro de valores.')
    }
    const leftRecord = a as Record<string, IsmaValue>
    const rightRecord = b as Record<string, IsmaValue>
    for (const key of keys) {
      if (!Object.hasOwn(b, key)) return false
      pending.push([leftRecord[key], rightRecord[key]])
    }
  }
  return true
}

export function compareValues(
  left: IsmaValue,
  operator: ComparisonOperator,
  right: IsmaValue,
  line: number,
): boolean {
  if (operator === 'esta-vacio' || operator === 'no-esta-vacio') {
    let empty = false
    if (left === null) empty = true
    else if (typeof left === 'string') empty = left.trim().length === 0
    else if (Array.isArray(left)) empty = left.length === 0
    else if (typeof left === 'object') empty = Object.keys(left).length === 0
    return operator === 'esta-vacio' ? empty : !empty
  }
  if (operator === 'empieza-por' || operator === 'termina-en') {
    if (typeof left !== 'string' || typeof right !== 'string')
      throw new IsmaError('Para comprobar cómo empieza o termina un texto necesito dos textos.', { line })
    const a = normalizeText(left)
    const b = normalizeText(right)
    return operator === 'empieza-por' ? a.startsWith(b) : a.endsWith(b)
  }
  if (operator === 'tiene-campo' || operator === 'no-tiene-campo') {
    if (left === null || Array.isArray(left) || typeof left !== 'object')
      throw new IsmaError('Solo un objeto puede tener campos.', { line })
    if (typeof right !== 'string')
      throw new IsmaError('El nombre del campo debe ser un texto.', { line })
    const target = normalizeText(right)
    const hasField = Object.keys(left).some(key => normalizeText(key) === target)
    return operator === 'tiene-campo' ? hasField : !hasField
  }
  if (operator === 'contiene' || operator === 'no-contiene' || operator === 'contiene-exacto' || operator === 'no-contiene-exacto') {
    const exact = operator === 'contiene-exacto' || operator === 'no-contiene-exacto'
    const positive = operator === 'contiene' || operator === 'contiene-exacto'
    if (Array.isArray(left)) {
      const contains = left.some(value => valuesEqual(value, right, exact))
      return positive ? contains : !contains
    }
    if (typeof left === 'string') {
      if (typeof right !== 'string')
        throw new IsmaError('Para comprobar si un texto contiene otro necesito texto.', { line })
      const contains = exact ? left.includes(right) : normalizeText(left).includes(normalizeText(right))
      return positive ? contains : !contains
    }
    throw new IsmaError('Solo una lista o un texto pueden contener elementos.', { line })
  }
  if (operator === 'mayor' || operator === 'menor' || operator === 'mayor-o-igual' || operator === 'menor-o-igual') {
    if (typeof left !== 'number' || typeof right !== 'number')
      throw new IsmaError('Para comparar tamaños necesito dos números.', { line })
    if (!Number.isFinite(left) || !Number.isFinite(right))
      throw new IsmaError('Para comparar tamaños necesito dos números finitos.', { line })
    if (operator === 'mayor') return left > right
    if (operator === 'menor') return left < right
    if (operator === 'mayor-o-igual') return left >= right
    return left <= right
  }
  const equal = valuesEqual(left, right)
  return operator === 'igual' ? equal : !equal
}

export function readField(
  value: IsmaValue,
  field: string,
  line: number,
): IsmaValue {
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new IsmaError(
      'Solo los datos JSON con campos permiten consultar un campo.',
      { line },
    )
  }
  if (Object.hasOwn(value, field)) return value[field]
  const target = normalizeText(field)
  let foundKey: string | null = null
  for (const key of Object.keys(value)) {
    if (normalizeText(key) === target) {
      if (foundKey !== null) {
        throw new IsmaError(
          `El campo '${field}' es ambiguo porque aparece con distintas mayúsculas o tildes.`,
          { line },
        )
      }
      foundKey = key
    }
  }
  if (foundKey === null)
    throw new IsmaError(`Los datos JSON no tienen el campo '${field}'.`, {
      line,
    })
  return value[foundKey]
}

export function convertJsonValue(
  value: unknown,
  line: number,
  depth = 0,
  state: { count: number; bytes?: number } = { count: 0, bytes: 0 },
): IsmaValue {
  state.count++
  if (state.count > MAX_JSON_VALUES) {
    throw new IsmaError(
      `El JSON supera el límite de ${MAX_JSON_VALUES} valores.`,
      { line },
    )
  }
  if (depth > MAX_JSON_DEPTH) {
    throw new IsmaError(
      `El JSON supera el límite de ${MAX_JSON_DEPTH} niveles.`,
      { line },
    )
  }
  const addText = (text: string) => {
    if (text.length > MAX_STRING_LENGTH)
      throw new IsmaError(`El JSON supera el límite de ${MAX_STRING_LENGTH} caracteres por texto.`, { line })
    state.bytes = (state.bytes ?? 0) + new TextEncoder().encode(text).length
    if (state.bytes > MAX_JSON_TEXT_BYTES)
      throw new IsmaError(`El JSON supera el límite de ${MAX_JSON_TEXT_BYTES} bytes de texto.`, { line })
  }
  if (typeof value === 'string') { addText(value); return value }
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new IsmaError(
        'El JSON contiene un número fuera del límite permitido.',
        { line },
      )
    return value
  }
  if (Array.isArray(value))
    return value.map((item) => convertJsonValue(item, line, depth + 1, state))
  if (typeof value === 'object') {
    const record: Record<string, IsmaValue> = Object.create(null) as any
    const keys = Object.keys(value)
    if (keys.length > MAX_OBJECT_FIELDS)
      throw new IsmaError(`El JSON supera el límite de ${MAX_OBJECT_FIELDS} campos.`, { line })
    for (const key of keys) {
      addText(key)
      const item = (value as Record<string, unknown>)[key]
      record[key] = convertJsonValue(item, line, depth + 1, state)
    }
    return record
  }
  throw new IsmaError('El JSON contiene un valor que IsmaCode no admite.', {
    line,
  })
}

export function parseJson(text: string, line: number, origin: 'texto' | 'archivo' = 'texto'): IsmaValue {
  try {
    return convertJsonValue(JSON.parse(text), line)
  } catch (err) {
    if (err instanceof IsmaError) throw err
    throw new IsmaError(`El ${origin} no contiene JSON válido.`, { line })
  }
}
