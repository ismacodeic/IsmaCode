import { IsmaError } from './errors.js'
import { normalizeText } from './text.js'
import type { ArithmeticOperator, IsmaValue } from './types.js'

// saque todas estas constantes y helpers aqui pq las tenia duplicadas en runtime.ts y jit.ts
// y cada vez q cambiaba un limite se me olvidaba cambiarlo en el otro archivo lol

export const MAX_LIST_ITEMS = 100_000
export const MAX_OBJECT_FIELDS = 10_000
export const MAX_WHILE_ITERATIONS = 100_000
export const MAX_CALL_DEPTH = 100
export const MAX_OUTPUT_LINES = 200_000
export const MAX_OUTPUT_CHARS = 10_000_000
export const MAX_STRING_LENGTH = 500_000
export const MAX_JSON_DEPTH = 100
export const MAX_JSON_VALUES = 100_000
export const MAX_TRACE_EVENTS = 100_000
export const DEFAULT_MAX_STEPS = 250_000


export function calculate(
  left: IsmaValue,
  operator: ArithmeticOperator,
  right: IsmaValue,
  line: number,
): number {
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
  return res
}

export function cloneRecord(
  record: Readonly<Record<string, IsmaValue>>,
  omitKey?: string,
): Record<string, IsmaValue> {
  // uso Object.create(null) para q nadie pueda meter __proto__ ni mierdas raras
  const copy: Record<string, IsmaValue> = Object.create(null) as any
  for (const key of Object.keys(record)) {
    if (key !== omitKey) copy[key] = record[key]
  }
  return copy
}

export function valuesEqual(left: IsmaValue, right: IsmaValue): boolean {
  if (left === right) return true
  if (typeof left === 'string' && typeof right === 'string') {
    return normalizeText(left) === normalizeText(right)
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (
      !Array.isArray(left) ||
      !Array.isArray(right) ||
      left.length !== right.length
    )
      return false
    for (let i = 0; i < left.length; i++) {
      if (!valuesEqual(left[i], right[i])) return false
    }
    return true
  }
  if (
    left !== null &&
    right !== null &&
    typeof left === 'object' &&
    typeof right === 'object'
  ) {
    const leftKeys = Object.keys(left)
    let rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    for (const key of leftKeys) {
      if (!Object.hasOwn(right, key) || !valuesEqual(left[key], right[key]))
        return false
    }
    return true
  }
  return false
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
  state = { count: 0 },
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
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return value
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
    for (const [key, item] of Object.entries(value)) {
      record[key] = convertJsonValue(item, line, depth + 1, state)
    }
    return record
  }
  throw new IsmaError('El JSON contiene un valor que IsmaCode no admite.', {
    line,
  })
}

export function parseJson(text: string, line: number): IsmaValue {
  try {
    return convertJsonValue(JSON.parse(text), line)
  } catch (err) {
    if (err instanceof IsmaError) throw err
    throw new IsmaError('El archivo no contiene JSON válido.', { line })
  }
}
