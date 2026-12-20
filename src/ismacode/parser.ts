import {
  parseGameBlock,
  parseGameHeader,
  parseWebElementLine,
  parseWebHeader,
} from './builders.js'
import { findClosestMatch, IsmaError } from './errors.js'
import { explicitMemoryName, isCommentLine, normalizeMemoryName, normalizeText } from './text.js'
import type {
  ArithmeticOperator,
  ComparisonOperator,
  ConditionNode,
  Expression,
  Instruction,
  IsmaFunction,
  MatchCase,
  MatchPattern,
  PipelineStep,
  Program,
  SchemaFieldSpec,
  SchemaFieldType,
  WebElementSpec,
} from './types.js'

// aquí viven las reglas del lenguaje; ojo al mover una regex, que el orden a veces importa.

const PRINT_WORDS = [
  'muestra por pantalla',
  'muestra en pantalla',
  'imprime en pantalla',
  'responde con',
  'dime',
  'di',
  'decir',
  'muestra',
  'muestrame',
  'enseña',
  'enseñame',
  'ensena',
  'ensename',
  'escribe',
  'imprime',
  'anuncia',
]


function stripPolitePrefix(source: string): string {
  return source
    .trim()
    .replace(
      /^(?:por\s+favor\s*,?\s*|ahora\s*,?\s*|luego\s*,?\s*|despu[eé]s\s*,?\s*|entonces\s*,?\s*|tambi[eé]n\s*,?\s*)/i,
      '',
    )
    .trim()
}

// tapamos los literales sin cambiar posiciones, así buscamos separadores sin partir texto citado.
function maskQuoted(source: string): string {
  const chars = source.split('')
  let closing = ''
  let escaped = false
  for (let i = 0; i < chars.length; i++) {
    const ch = source[i]
    if (closing) {
      chars[i] = '\u0001'
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === closing) closing = ''
    } else if (ch === '"' || ch === "'" || ch === '“') {
      closing = ch === '“' ? '”' : ch
      chars[i] = '\u0001'
    }
  }
  return chars.join('')
}

function hasUnclosedQuote(source: string): boolean {
  let closing = ''
  let escaped = false
  for (const ch of source) {
    if (closing) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === closing) closing = ''
    } else if (ch === '"' || ch === "'" || ch === '“') closing = ch === '“' ? '”' : ch
  }
  return Boolean(closing)
}

function isQuoted(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length < 2 || !['"', "'", '“'].includes(trimmed[0])) return false
  const closing = trimmed[0] === '“' ? '”' : trimmed[0]
  let escaped = false
  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (escaped) escaped = false
    else if (ch === '\\') escaped = true
    else if (ch === closing) return i === trimmed.length - 1
  }
  return false
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim()
  return isQuoted(trimmed) ? trimmed.slice(1, -1) : trimmed
}
function parseFilePath(value: string, line: number): string {
  const trimmed = value.trim()
  if (/^["'“”]/.test(trimmed) && !isQuoted(trimmed))
    throw new IsmaError('La ruta del archivo tiene una comilla sin cerrar.', { line })
  return stripMatchingQuotes(trimmed)
}
function parseLiteral(value: string): Extract<Expression, { kind: 'literal' }> {
  const trimmed = value.trim()
  const quoted = isQuoted(trimmed)
  if (trimmed === '"' || trimmed === "'" || trimmed === '“' || trimmed === '”') {
    throw new IsmaError('La cadena tiene una comilla sin cerrar.')
  }
  const cleaned = quoted ? trimmed.slice(1, -1) : trimmed
  if (quoted) {
    const decoded = cleaned.replace(/\\(u[0-9a-fA-F]{4}|[nrt\\"'])/g, (_match, escape: string) => {
      if (escape[0] === 'u') return String.fromCharCode(parseInt(escape.slice(1), 16))
      const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', '\\': '\\', '"': '"', "'": "'" }
      return escapes[escape]
    })
    return { kind: 'literal', value: decoded }
  }
  const normalized = normalizeText(cleaned)
  if (/^-?\d+(?:[.,]\d+)?$/.test(cleaned)) {
    return { kind: 'literal', value: Number(cleaned.replace(',', '.')) }
  }
  if (['verdadero', 'cierto', 'si'].includes(normalized))
    return { kind: 'literal', value: true }
  if (['falso', 'no'].includes(normalized))
    return { kind: 'literal', value: false }
  if (normalized === 'nulo' || normalized === 'nada')
    return { kind: 'literal', value: null }
  return { kind: 'literal', value: cleaned }
}

function parseReferenceOrLiteral(
  value: string,
  preferMemory = false,
  allowMaybeMemory = false,
): Expression {
  const trimmed = value.trim()
  if ((trimmed.startsWith('\"') || trimmed.startsWith("'") || trimmed.startsWith('“')) && hasUnclosedQuote(trimmed)) throw new IsmaError('La cadena tiene una comilla sin cerrar.')
  const explicitReference = explicitMemoryName(trimmed)
  if (explicitReference) return { kind: 'memory', name: explicitReference }
  const quoted = isQuoted(trimmed)
  const literal = parseLiteral(trimmed)
  if (!quoted && typeof literal.value === 'string') {
    if (preferMemory)
      return { kind: 'memory', name: normalizeMemoryName(trimmed) }
    if (allowMaybeMemory)
      return {
        kind: 'maybe-memory',
        name: normalizeMemoryName(trimmed),
        raw: literal.value,
      }
  }
  return literal
}

function splitNaturalItems(
  value: string,
  line: number,
  label: string,
): string[] {
  const masked = maskQuoted(value)
  const separators = /,|\s+(?:y|e)\s+/gi
  const items: string[] = []
  let start = 0
  let depth = 0
  let scan = 0
  for (const match of masked.matchAll(separators)) {
    const index = match.index
    while (scan < index) {
      if (masked[scan] === '[') depth++
      else if (masked[scan] === ']') depth--
      scan++
    }
    if (depth > 0) continue
    items.push(value.slice(start, index).trim())
    start = index + match[0].length
  }
  items.push(value.slice(start).trim())
  if (items.some((item) => !item))
    throw new IsmaError(`${label} contiene un elemento vacío.`, { line })
  return items
}

function parseListItems(value: string, line: number): Expression[] {
  // el punto y coma también separa listas con decimales escritos con coma;
  // [1,2,3] conserva su lectura de siempre.
  const masked = maskQuoted(value)
  const separators: number[] = []
  let depth = 0
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === '[') depth++
    else if (masked[i] === ']') depth--
    else if (masked[i] === ';' && depth === 0) separators.push(i)
  }
  let items: string[]
  if (separators.length) {
    let start = 0
    items = []
    for (const index of separators) {
      items.push(value.slice(start, index).trim())
      start = index + 1
    }
    items.push(value.slice(start).trim())
    if (items.some(item => !item)) throw new IsmaError('La lista contiene un elemento vacío.', { line })
  } else items = splitNaturalItems(value, line, 'La lista')
  if (items.length > 10_000)
    throw new IsmaError(
      'Una lista no puede comenzar con más de 10000 elementos.',
      { line },
    )
  return items.map((item) => parseExpression(item, line, false, true))
}

function parseObjectFields(
  value: string,
  line: number,
): Array<{ name: string; value: Expression } | { key: Expression; value: Expression }> {
  const entries = splitNaturalItems(value, line, 'El objeto')
  if (entries.length > 10_000)
    throw new IsmaError(
      'Un objeto no puede comenzar con más de 10000 campos.',
      { line },
    )
  const fields = entries.map((entry) => {
    const masked = maskQuoted(entry)
    let depth = 0
    let separator = -1
    for (let i = 0; i < masked.length; i++) {
      if (masked[i] === '[' || masked[i] === '(') depth++
      else if (masked[i] === ']' || masked[i] === ')') depth--
      else if (masked[i] === ':' && depth === 0) { separator = i; break }
    }
    if (separator <= 0 || separator === entry.length - 1) {
      throw new IsmaError(`No entiendo el campo '${entry}'.`, {
        line,
        hint: 'Escribe cada campo como "nombre: valor" o "[clave]: valor".',
      })
    }
    const rawName = entry.slice(0, separator).trim()
    const source = entry.slice(separator + 1).trim()
    if (rawName.startsWith('[') && rawName.endsWith(']')) {
      const keySource = rawName.slice(1, -1).trim()
      if (!keySource) throw new IsmaError('La clave dinámica del objeto está vacía.', { line })
      return { key: parseExpression(keySource, line, true, false), value: parseExpression(source, line) }
    }
    const name = normalizeText(rawName)
    if (!name)
      throw new IsmaError('Un campo del objeto no tiene nombre.', { line })
    return { name, value: parseExpression(source, line) }
  })
  const names = fields.flatMap((field) => 'name' in field ? [field.name] : [])
  if (new Set(names).size !== names.length) {
    throw new IsmaError('El objeto repite un campo.', {
      line,
      hint: 'Usa un nombre distinto para cada campo.',
    })
  }
  return fields
}

function parseCall(
  source: string,
  line: number,
): { name: string; arguments: Expression[] } {
  let match = source.trim().match(/^(.+?)(?:\s+con\s+(.+))?$/i)
  if (!match)
    throw new IsmaError('La llamada a la tarea está incompleta.', { line })
  const name = normalizeMemoryName(match[1])
  if (!name) throw new IsmaError('Falta el nombre de la tarea.', { line })
  const argumentsList = match[2]
    ? splitNaturalItems(match[2], line, 'La lista de argumentos').map((item) =>
        parseExpression(item, line, false, true),
      )
    : []
  return { name, arguments: argumentsList }
}

// el análisis es síncrono; el finally devuelve la profundidad aunque falle.
const MAX_INLINE_DEPTH = 64
let expressionDepth = 0
let instructionDepth = 0
let conditionDepth = 0
let conditionNodes = 0
const MAX_CONDITION_NODES = 512
class ConditionComplexityError extends IsmaError {}

function parseExpression(
  value: string,
  line: number,
  preferMemory = false,
  allowMaybeMemory = true,
): Expression {
  if (expressionDepth >= MAX_INLINE_DEPTH) throw new IsmaError('La expresión supera el límite de 64 niveles.', { line })
  expressionDepth++
  try { return parseExpressionInner(value, line, preferMemory, allowMaybeMemory) }
  finally { expressionDepth-- }
}

type ArithmeticSplit = { index: number; length: number; operator: ArithmeticOperator; precedence: number }
const ARITHMETIC_SPLIT_PATTERN = /\s+(sumado\s+a|multiplicado\s+por|dividido\s+entre|m[aá]s|menos|por|entre|m[oó]dulo)\s+/gi
const ARITHMETIC_OPERATOR_INFO: Record<string, { operator: ArithmeticOperator; precedence: number }> = {
  mas: { operator: 'sumar', precedence: 1 },
  'sumado a': { operator: 'sumar', precedence: 1 },
  menos: { operator: 'restar', precedence: 1 },
  'multiplicado por': { operator: 'multiplicar', precedence: 2 },
  por: { operator: 'multiplicar', precedence: 2 },
  'dividido entre': { operator: 'dividir', precedence: 2 },
  entre: { operator: 'dividir', precedence: 2 },
  modulo: { operator: 'modulo', precedence: 2 },
}

function findTopLevelArithmeticSplits(value: string, line: number): ArithmeticSplit[] {
  const masked = maskQuoted(value)
  const matches = [...masked.matchAll(ARITHMETIC_SPLIT_PATTERN)]
  if (matches.length === 0) return []
  const splits: ArithmeticSplit[] = []
  let depth = 0
  let cursor = 0
  for (const match of matches) {
    const index = match.index ?? 0
    while (cursor < index) {
      if (masked[cursor] === '(') depth++
      else if (masked[cursor] === ')' && --depth < 0)
        throw new IsmaError('Los paréntesis del cálculo no están equilibrados.', { line })
      cursor++
    }
    const info = ARITHMETIC_OPERATOR_INFO[normalizeText(match[1])]
    if (depth === 0 && info)
      splits.push({ index, length: match[0].length, ...info })
    cursor = index + match[0].length
  }
  while (cursor < masked.length) {
    if (masked[cursor] === '(') depth++
    else if (masked[cursor] === ')' && --depth < 0)
      throw new IsmaError('Los paréntesis del cálculo no están equilibrados.', { line })
    cursor++
  }
  if (depth !== 0) throw new IsmaError('Los paréntesis del cálculo no están equilibrados.', { line })
  return splits
}

function unwrapExpressionGroup(value: string, line: number): string | undefined {
  if (!value.startsWith('(')) return undefined
  const masked = maskQuoted(value)
  let depth = 0
  let wrapsWholeValue = true
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === '(') depth++
    else if (masked[i] === ')') {
      if (--depth < 0) throw new IsmaError('Los paréntesis del cálculo no están equilibrados.', { line })
      if (depth === 0 && i !== masked.length - 1) wrapsWholeValue = false
    }
  }
  if (depth !== 0) throw new IsmaError('Los paréntesis del cálculo no están equilibrados.', { line })
  if (!wrapsWholeValue) return undefined
  const inner = value.slice(1, -1).trim()
  if (!inner) throw new IsmaError('Los paréntesis del cálculo no pueden estar vacíos.', { line })
  return inner
}

function parseExpressionInner(
  value: string,
  line: number,
  preferMemory = false,
  allowMaybeMemory = true,
): Expression {
  const trimmed = value.trim()
  const normalized = normalizeText(trimmed)
  if ((trimmed.startsWith('\"') || trimmed.startsWith("'") || trimmed.startsWith('“')) && hasUnclosedQuote(trimmed)) {
    throw new IsmaError('La cadena tiene una comilla sin cerrar.', { line })
  }
  if (isQuoted(trimmed)) return parseLiteral(trimmed)
  const grouped = unwrapExpressionGroup(trimmed, line)
  if (grouped !== undefined) return parseExpression(grouped, line, preferMemory, allowMaybeMemory)
  if (trimmed.startsWith('[')) {
    const masked = maskQuoted(trimmed)
    let depth = 0
    for (let i = 0; i < masked.length; i++) {
      if (masked[i] === '[') depth++
      else if (masked[i] === ']') depth--
      if (depth < 0 || (depth === 0 && i !== masked.length - 1))
        throw new IsmaError('La lista tiene corchetes o contenido inesperados.', { line })
    }
    if (depth !== 0) throw new IsmaError('Falta cerrar los corchetes de la lista.', { line })
    const inner = trimmed.slice(1, -1).trim()
    return { kind: 'list', items: inner ? parseListItems(inner, line) : [] }
  }

  let callMatch = trimmed.match(/^(?:el\s+)?resultado\s+de\s+(.+)$/i)
  if (callMatch) return { kind: 'call', ...parseCall(callMatch[1], line) }

  // ojo: si este regex se adelanta a callMatch, se come expresiones con "de".
  const toJsonMatch = trimmed.match(
    /^(?:en\s+json\s+|json\s+de\s+|convierte\s+)(.+?)(?:\s+a\s+json)?$/i,
  )
  if (
    toJsonMatch &&
    (normalized.startsWith('en json ') ||
      normalized.startsWith('json de ') ||
      normalized.endsWith(' a json'))
  ) {
    return {
      kind: 'to-json',
      value: parseExpression(toJsonMatch[1], line, true, true),
    }
  }
  const fromJsonMatch = trimmed.match(/^(?:desde\s+json|lee\s+json)\s+(.+)$/i)
  if (fromJsonMatch) {
    return {
      kind: 'from-json',
      value: parseExpression(fromJsonMatch[1], line, false, true),
    }
  }

  const randomNumMatch = normalized.match(
    /^(?:un )?numero (?:al azar|aleatorio) entre (.+?) y (.+)$/,
  )
  if (randomNumMatch) {
    return {
      kind: 'random-number',
      min: parseExpression(randomNumMatch[1], line, false, true),
      max: parseExpression(randomNumMatch[2], line, false, true),
    }
  }

  const randomItemMatch = normalized.match(
    /^(?:un elemento al azar de|algo al azar de|elige al azar de) (.+)$/,
  )
  if (randomItemMatch) {
    return {
      kind: 'random-item',
      source: parseReferenceOrLiteral(randomItemMatch[1], true),
    }
  }

  const upperMatch = trimmed.match(/^(?:en\s+may[uú]sculas|may[uú]sculas\s+de)\s+(.+)$/i)
  if (upperMatch)
    return {
      kind: 'transform',
      operation: 'mayusculas',
      value: parseExpression(upperMatch[1], line, false, true),
    }

  let lowerMatch = trimmed.match(/^(?:en\s+min[uú]sculas|min[uú]sculas\s+de)\s+(.+)$/i)
  if (lowerMatch)
    return {
      kind: 'transform',
      operation: 'minusculas',
      value: parseExpression(lowerMatch[1], line, false, true),
    }

  const roundMatch = normalized.match(
    /^(?:redondea|redondear|el redondeo de) (.+)$/,
  )
  if (roundMatch)
    return {
      kind: 'transform',
      operation: 'redondear',
      value: parseExpression(roundMatch[1], line, false, true),
    }

  const lengthMatch = trimmed.match(/^(?:la\s+)?longitud\s+de\s+(.+)$/i)
  if (lengthMatch)
    return {
      kind: 'transform',
      operation: 'longitud',
      value: parseExpression(lengthMatch[1], line, false, true),
    }

  if (/^(?:un )?objeto vacio$/.test(normalized))
    return { kind: 'object', fields: [] }
  let objectMatch = trimmed.match(/^(?:un\s+)?objeto\s+con\s+(.+)$/i)
  if (objectMatch)
    return { kind: 'object', fields: parseObjectFields(objectMatch[1], line) }
  if (/^(?:una )?lista vacia$/.test(normalized))
    return { kind: 'list', items: [] }
  const listMatch = trimmed.match(/^(?:una\s+)?lista\s+con\s+(.+)$/i)
  if (listMatch)
    return { kind: 'list', items: parseListItems(listMatch[1], line) }

  const fieldCountMatch = normalized.match(
    /^(?:la )?(?:cantidad|numero) de campos (?:de|en) (.+)$/,
  )
  if (fieldCountMatch) {
    return {
      kind: 'count',
      value: parseReferenceOrLiteral(fieldCountMatch[1], true),
      target: 'object',
    }
  }
  const countMatch = normalized.match(
    /^(?:la )?cantidad de (?:elementos? (?:de|en) )?(.+)$/,
  ) ?? normalized.match(
    /^(?:el )?numero de elementos? (?:de|en) (.+)$/,
  )
  if (countMatch)
    return {
      kind: 'count',
      value: { kind: 'memory', name: normalizeMemoryName(countMatch[1]) },
      target: 'list',
    }
  const keysMatch = normalized.match(/^los campos de (.+)$/)
  if (keysMatch) {
    return { kind: 'keys', source: parseReferenceOrLiteral(keysMatch[1], true) }
  }
  const firstItemMatch = normalized.match(
    /^(?:el )?primer(?:o)?(?: elemento)? de (.+)$/,
  )
  if (firstItemMatch) {
    return {
      kind: 'index',
      source: parseReferenceOrLiteral(firstItemMatch[1], true),
      position: 'first',
    }
  }
  const lastItemMatch = normalized.match(
    /^(?:el )?ultimo(?: elemento)? de (.+)$/,
  )
  if (lastItemMatch) {
    return {
      kind: 'index',
      source: parseReferenceOrLiteral(lastItemMatch[1], true),
      position: 'last',
    }
  }
  const indexItemMatch = normalized.match(/^el elemento (.+?) de (.+)$/)
  if (indexItemMatch) {
    return {
      kind: 'index',
      source: parseReferenceOrLiteral(indexItemMatch[2], true),
      position: parseExpression(indexItemMatch[1], line, true),
    }
  }
  const moduloMatch = normalized.match(/^(?:el )?resto de (.+?) entre (.+)$/)
  if (moduloMatch) {
    return {
      kind: 'calculation',
      left: parseReferenceOrLiteral(moduloMatch[1], true),
      operator: 'modulo',
      right: parseReferenceOrLiteral(moduloMatch[2], true),
    }
  }
  const fieldMatch = trimmed.match(/^el\s+campo\s+(.+)\s+de\s+(.+)$/i)
  if (fieldMatch) {
    return {
      kind: 'field',
      source: parseReferenceOrLiteral(fieldMatch[2], true),
      field: fieldMatch[1].trim(),
    }
  }

  if (!isQuoted(trimmed) && !/^-?\d+\.\d+$/.test(trimmed)) {
    const dotFieldPattern = /^[a-zA-ZáéíóúüñÁÉÍÓÚÜÑ][a-zA-ZáéíóúüñÁÉÍÓÚÜÑ0-9_]*(?:\.[a-zA-ZáéíóúüñÁÉÍÓÚÜÑ][a-zA-ZáéíóúüñÁÉÍÓÚÜÑ0-9_]*)+$/
    if (dotFieldPattern.test(trimmed)) {
      const [root, ...fields] = trimmed.split('.')
      let source: Expression = { kind: 'memory', name: normalizeMemoryName(root) }
      for (const field of fields) source = { kind: 'field', source, field }
      return source
    }
  }

  const operations = findTopLevelArithmeticSplits(trimmed, line)
  if (operations.length === 0)
    return parseReferenceOrLiteral(trimmed, preferMemory, allowMaybeMemory)
  let split = operations[0]
  for (const candidate of operations.slice(1))
    if (candidate.precedence < split.precedence ||
        (candidate.precedence === split.precedence && candidate.index > split.index))
      split = candidate
  const left = trimmed.slice(0, split.index).trim()
  const right = trimmed.slice(split.index + split.length).trim()
  if (!left || !right) throw new IsmaError('El cálculo está incompleto.', { line })
  return {
    kind: 'calculation',
    left: parseExpression(left, line, false, true),
    operator: split.operator,
    right: parseExpression(right, line, false, true),
  }
}
function parseAtomicCondition(source: string, line: number): ConditionNode {
  const rawTrimmed = source.trim()
  const normalized = normalizeText(rawTrimmed)

  const neverBelowMatch = normalized.match(
    /^(.+?) nunca (?:baje de|sea menor que|este por debajo de) (.+)$/,
  )
  if (neverBelowMatch) {
    return {
      kind: 'compare',
      left: parseReferenceOrLiteral(neverBelowMatch[1], true),
      operator: 'mayor-o-igual',
      right: parseExpression(neverBelowMatch[2], line),
    }
  }
  const neverAboveMatch = normalized.match(
    /^(.+?) nunca (?:supere|pase de|sea mayor que|suba de) (.+)$/,
  )
  if (neverAboveMatch) {
    return {
      kind: 'compare',
      left: parseReferenceOrLiteral(neverAboveMatch[1], true),
      operator: 'menor-o-igual',
      right: parseExpression(neverAboveMatch[2], line),
    }
  }
  const alwaysNormalized = normalized.replace(/\s+siempre\s+/g, ' ')

  const symMatch = maskQuoted(rawTrimmed).match(/^(.+?)\s*(>=|<=|!=|==|>|<)\s*(.+)$/)
  if (symMatch) {
    const symMap: Record<string, ComparisonOperator> = {
      '>=': 'mayor-o-igual',
      '<=': 'menor-o-igual',
      '!=': 'distinto',
      '==': 'igual',
      '>': 'mayor',
      '<': 'menor',
    }
    return {
      kind: 'compare',
      left: parseExpression(rawTrimmed.slice(0, symMatch[1].length), line, true, false),
      operator: symMap[symMatch[2]],
      right: parseExpression(rawTrimmed.slice(rawTrimmed.length - symMatch[3].length), line),
    }
  }

  const ageMatch = alwaysNormalized.match(
    /^tengo (mas de|menos de|exactamente|al menos|como minimo) (-?\d+(?:[.,]\d+)?) años?$/,
  )
  if (ageMatch) {
    const operators: Record<string, ComparisonOperator> = {
      'mas de': 'mayor',
      'menos de': 'menor',
      exactamente: 'igual',
      'al menos': 'mayor-o-igual',
      'como minimo': 'mayor-o-igual',
    }
    return {
      kind: 'compare',
      left: { kind: 'memory', name: 'mi edad' },
      operator: operators[ageMatch[1]],
      right: parseLiteral(ageMatch[2]),
    }
  }

  const emptyMatch = normalized.match(
    /^(.+?) (no esta|no este|esta|este) vaci[ao]$/,
  )
  if (emptyMatch) {
    return {
      kind: 'compare',
      left: parseReferenceOrLiteral(emptyMatch[1], true),
      operator: emptyMatch[2].startsWith('no ')
        ? 'no-esta-vacio'
        : 'esta-vacio',
      right: { kind: 'literal', value: true },
    }
  }

  const hasFieldMatch = normalized.match(
    /^(.+?) (no tiene|no tenga|tiene|tenga) el campo (.+)$/,
  )
  if (hasFieldMatch) {
    let field = normalizeText(hasFieldMatch[3])
    if (!field)
      throw new IsmaError('Falta el nombre del campo que quieres comprobar.', {
        line,
      })
    return {
      kind: 'compare',
      left: parseReferenceOrLiteral(hasFieldMatch[1], true),
      operator: hasFieldMatch[2].startsWith('no ')
        ? 'no-tiene-campo'
        : 'tiene-campo',
      right: { kind: 'literal', value: field },
    }
  }

  const startsWithMatch = normalized.match(
    /^(.+?) (?:empieza por|empiece por|comienza por|comienza con) (.+)$/,
  )
  if (startsWithMatch) {
    return {
      kind: 'compare',
      left: parseReferenceOrLiteral(startsWithMatch[1], true),
      operator: 'empieza-por',
      right: parseExpression(startsWithMatch[2], line),
    }
  }

  const endsWithMatch = normalized.match(
    /^(.+?) (?:termina en|termine en|acaba en|acabe en) (.+)$/,
  )
  if (endsWithMatch) {
    return {
      kind: 'compare',
      left: parseReferenceOrLiteral(endsWithMatch[1], true),
      operator: 'termina-en',
      right: parseExpression(endsWithMatch[2], line),
    }
  }

  const contentMatch = /\s+(no\s+)?(?:contiene|contenga|incluye|incluya)\s+(exactamente\s+)?/i.exec(maskQuoted(rawTrimmed))
  if (contentMatch && contentMatch.index > 0) {
    const left = rawTrimmed.slice(0, contentMatch.index)
    const right = rawTrimmed.slice(contentMatch.index + contentMatch[0].length)
    if (!right.trim()) throw new IsmaError('Falta el valor que debe contener.', { line })
    const negated = Boolean(contentMatch[1]), exact = Boolean(contentMatch[2])
    return {
      kind: 'compare',
      left: parseReferenceOrLiteral(left, true),
      operator: exact ? (negated ? 'no-contiene-exacto' : 'contiene-exacto') : (negated ? 'no-contiene' : 'contiene'),
      right: parseExpression(right, line),
    }
  }

  const betweenMatch = alwaysNormalized.match(
    /^(.+?) (?:esta|este|es|sea) entre (.+?) y (.+)$/,
  )
  if (betweenMatch) {
    const left = parseExpression(betweenMatch[1], line, true, false)
    const min = parseExpression(betweenMatch[2], line)
    const max = parseExpression(betweenMatch[3], line)
    return { kind: 'between', value: left, min, max }
  }

  const patterns: Array<[RegExp, ComparisonOperator]> = [
    [
      /^(.+?) (?:(?:es|sea) )?(?:mayor o igual que|como minimo|al menos|llega a|llegue a|no baja de|no baje de) (.+)$/,
      'mayor-o-igual',
    ],
    [
      /^(.+?) (?:(?:es|sea) )?(?:menor o igual que|como maximo|no supera|no supere) (.+)$/,
      'menor-o-igual',
    ],
    [
      /^(.+?) (?:(?:es|sea) )?(?:mas de|mayor que|supera|supere|pasa de|pase de) (.+)$/,
      'mayor',
    ],
    [
      /^(.+?) (?:(?:es|sea) )?(?:menos de|menor que|por debajo de|no llega a|no llegue a) (.+)$/,
      'menor',
    ],
    [
      /^(.+?) (?:no (?:es|sea)|(?:es|sea) distinto de|(?:es|sea) diferente de) (.+)$/,
      'distinto',
    ],
    [/^(.+?) (?:(?:es|sea) igual a|es|sea|vale) (.+)$/, 'igual'],
  ]

  for (const [pattern, operator] of patterns) {
    const match = alwaysNormalized.match(pattern)
    if (match) {
      return {
        kind: 'compare',
        left: parseExpression(match[1], line, true, false),
        operator,
        right: parseExpression(match[2], line),
      }
    }
  }

  if (['verdadero', 'cierto', 'si', 'falso', 'no', 'nulo', 'nada'].includes(normalized)) {
    return { kind: 'truthy', value: parseLiteral(rawTrimmed), negated: false }
  }

  const negatedBool = normalized.match(/^(?:no esta|no es|no) ([a-zñ0-9_ ]+)$/)
  if (negatedBool) {
    return {
      kind: 'truthy',
      value: { kind: 'memory', name: normalizeMemoryName(negatedBool[1]) },
      negated: true,
    }
  }

  if (
    /^[a-zñ][a-zñ0-9_ ]*$/.test(normalized)
  ) {
    return {
      kind: 'truthy',
      value: { kind: 'memory', name: normalizeMemoryName(normalized) },
      negated: false,
    }
  }

  throw new IsmaError(`No entiendo la condición '${source.trim()}'.`, {
    line,
    hint: 'Prueba con "mi edad es mayor que 18", "puntos supera 20" o "tengo más de 18 años".',
  })
}

function parseCondition(source: string, line: number): ConditionNode {
  if (conditionDepth === 0) conditionNodes = 0
  if (conditionDepth >= MAX_INLINE_DEPTH) throw new ConditionComplexityError('La condición supera el límite de 64 niveles.', { line })
  if (++conditionNodes > MAX_CONDITION_NODES) throw new ConditionComplexityError('La condición supera el límite seguro de componentes.', { line })
  conditionDepth++
  try { return parseConditionInner(source, line) }
  finally { conditionDepth-- }
}

function maskGroupedConditions(source: string, line: number): { masked: string; outerGroup: boolean } {
  const quoted = maskQuoted(source), chars = quoted.split('')
  let depth = 0, outerGroup = quoted.startsWith('(')
  for (let i = 0; i < quoted.length; i++) {
    if (quoted[i] === '(') {
      if (++depth > MAX_INLINE_DEPTH) throw new IsmaError('La condición supera el límite de 64 niveles.', { line })
      chars[i] = '\u0001'
    } else if (quoted[i] === ')') {
      if (--depth < 0) throw new IsmaError('Hay un paréntesis de condición sin abrir.', { line })
      chars[i] = '\u0001'
      if (depth === 0 && i !== quoted.length - 1) outerGroup = false
    } else if (depth > 0) chars[i] = '\u0001'
  }
  if (depth !== 0) throw new IsmaError('Falta cerrar un paréntesis de condición.', { line })
  return { masked: chars.join(''), outerGroup }
}

function splitConditionParts(source: string, operator: 'y' | 'o', masked: string): string[] {
  const parts: string[] = []
  let start = 0
  if (operator === 'o') {
    const pattern = /(?<!\b(?:mayor|menor))\s+o\s+(?!igual\b)/gi
    for (const match of masked.matchAll(pattern)) {
      parts.push(source.slice(start, match.index))
      start = match.index + match[0].length
    }
  } else {
    // ese primer "y" después de "entre" es parte del rango, no un separador de lista.
    let inRange = false
    const pattern = /\bentre\b|\s+y\s+/gi
    for (const match of masked.matchAll(pattern)) {
      if (/^entre$/i.test(match[0])) { inRange = true; continue }
      if (inRange) { inRange = false; continue }
      parts.push(source.slice(start, match.index))
      start = match.index + match[0].length
    }
  }
  parts.push(source.slice(start))
  return parts
}

function parseConditionInner(source: string, line: number): ConditionNode {
  source = source.trim()
  const grouped = maskGroupedConditions(source, line)
  if (grouped.outerGroup) return parseCondition(source.slice(1, -1), line)
  const orParts = splitConditionParts(source, 'o', grouped.masked)
  if (orParts.length > MAX_CONDITION_NODES) throw new ConditionComplexityError('La condición supera el límite seguro de componentes.', { line })
  if (orParts.length > 1) {
    try {
      return orParts.map((part) => parseCondition(part, line)).reduce((left, right) => ({
        kind: 'compound', operator: 'o', left, right,
      }))
    } catch (error) { if (error instanceof ConditionComplexityError) throw error }
  }
  const andParts = splitConditionParts(source, 'y', grouped.masked)
  if (andParts.length > MAX_CONDITION_NODES) throw new ConditionComplexityError('La condición supera el límite seguro de componentes.', { line })
  if (andParts.length > 1) {
    try {
      return andParts.map((part) => parseCondition(part, line)).reduce((left, right) => ({
        kind: 'compound', operator: 'y', left, right,
      }))
    } catch (error) { if (error instanceof ConditionComplexityError) throw error }
  }
  return parseAtomicCondition(source, line)
}

function validateStaticRepeat(expression: Expression, line: number): void {
  if (expression.kind !== 'literal' || typeof expression.value !== 'number')
    return
  if (!Number.isInteger(expression.value) || expression.value < 0) {
    throw new IsmaError(
      'La cantidad de repeticiones debe ser un número entero que no sea negativo.',
      { line },
    )
  }
  if (expression.value > 100_000) {
    throw new IsmaError(
      'La repetición supera el límite seguro de 100000 veces.',
      { line },
    )
  }
}

function parsePipelineStep(source: string, line: number): PipelineStep {
  let trimmed = source.trim()
  const normalized = normalizeText(trimmed)

  const aliasedFilter = trimmed.match(/^filtra\s+cada\s+([a-záéíóúüñ][a-záéíóúüñ0-9_]*)\s+(?:donde|si|cuando)\s+(.+)$/i)
  if (aliasedFilter) {
    return { kind: 'filter', alias: normalizeMemoryName(aliasedFilter[1]), condition: parseCondition(aliasedFilter[2], line) }
  }

  const filterMatch = trimmed.match(/^filtra\s+(?:donde|si|cuando)\s+(.+)$/i)
  if (filterMatch) {
    return { kind: 'filter', condition: parseCondition(filterMatch[1], line) }
  }

  let sortByMatch = normalized.match(
    /^ordena\s+por\s+(.+?)(?:\s+(ascendente|descendente|mayor a menor|menor a mayor))?$/,
  )
  if (sortByMatch) {
    const dirRaw = sortByMatch[2] ?? 'ascendente'
    const direction: 'asc' | 'desc' =
      dirRaw === 'descendente' || dirRaw === 'mayor a menor' ? 'desc' : 'asc'
    return { kind: 'sort', field: normalizeText(sortByMatch[1]), direction }
  }

  const sortSimpleMatch = normalized.match(
    /^ordena(?:\s+(ascendente|descendente|mayor a menor|menor a mayor))?$/,
  )
  if (sortSimpleMatch) {
    const dirRaw = sortSimpleMatch[1] ?? 'ascendente'
    const direction: 'asc' | 'desc' =
      dirRaw === 'descendente' || dirRaw === 'mayor a menor' ? 'desc' : 'asc'
    return { kind: 'sort', direction }
  }

  const takeMatch = normalized.match(
    /^toma(?:\s+los\s+primeros|\s+las\s+primeras|\s+primeros)?\s+(.+)$/,
  )
  if (takeMatch) {
    return { kind: 'take', count: parseExpression(takeMatch[1], line) }
  }

  const skipMatch = normalized.match(
    /^(?:salta|omite)(?:\s+los\s+primeros|\s+las\s+primeras)?\s+(.+)$/,
  )
  if (skipMatch) {
    return { kind: 'skip', count: parseExpression(skipMatch[1], line) }
  }

  let mapMatch = normalized.match(
    /^(?:extrae|mapea|selecciona|obten)\s+(?:el\s+campo\s+)?(.+)$/,
  )
  if (mapMatch) {
    return { kind: 'map-field', field: normalizeText(mapMatch[1]) }
  }

  if (normalized === 'invierte' || normalized === 'al reves') {
    return { kind: 'reverse' }
  }

  throw new IsmaError(`No entiendo el paso de tubería '${trimmed}'.`, {
    line,
    hint: 'Usa pasos como "filtra donde puntos > 100", "ordena por puntos descendente", "toma los primeros 3" o "extrae nombre".',
  })
}
function parseSchemaField(source: string, line: number): SchemaFieldSpec {
  let trimmed = source.trim()
  let match = trimmed.match(
    /^([a-zA-ZáéíóúüñÁÉÍÓÚÜÑ][a-zA-ZáéíóúüñÁÉÍÓÚÜÑ0-9_ ]*?)\s+(?:es|:)\s+(.+)$/i,
  )
  if (!match) {
    throw new IsmaError(`No entiendo el campo de esquema '${trimmed}'.`, {
      line,
      hint: 'Escribe por ejemplo "nombre es texto" o "edad es número mayor que 0".',
    })
  }
  const name = normalizeText(match[1])
  let restNorm = normalizeText(match[2])
  const typeMatch = restNorm.match(
    /^(texto|numero|booleano|lista|objeto)(?:\s+(.+))?$/,
  )
  if (!typeMatch) {
    throw new IsmaError(`Tipo de esquema desconocido en '${trimmed}'.`, {
      line,
      hint: 'Los tipos válidos son: texto, número, booleano, lista u objeto.',
    })
  }
  const type = typeMatch[1] as SchemaFieldType
  let constraint: SchemaFieldSpec['constraint']
  let additionalConstraints: SchemaFieldSpec['additionalConstraints']
  if (typeMatch[2]) {
    const cond = parseAtomicCondition(`valor ${typeMatch[2]}`, line)
    if (cond.kind === 'compare') {
      constraint = { operator: cond.operator, value: cond.right }
    } else if (cond.kind === 'between') {
      constraint = { operator: 'mayor-o-igual', value: cond.min }
      additionalConstraints = [{ operator: 'menor-o-igual', value: cond.max }]
    } else {
      throw new IsmaError(`No entiendo la restricción del esquema '${trimmed}'.`, { line })
    }
  }
  return { name, type, ...(constraint ? { constraint } : {}), ...(additionalConstraints ? { additionalConstraints } : {}) }
}

function parseMatchPattern(source: string, line: number): MatchPattern {
  const trimmed = source.trim()
  const normalized = normalizeText(trimmed)
  if (
    /^(?:en\s+otro\s+caso|en\s+cualquier\s+otro\s+caso|si\s+no|sino|por\s+defecto|otro)$/.test(
      normalized,
    )
  ) {
    return { kind: 'default' }
  }
  const body = trimmed.replace(/^(?:si\s+es|cuando\s+es|caso)\s+/i, '').trim()
  let bodyNorm = normalizeText(body)

  const rangeMatch =
    bodyNorm.match(
      /^(?:de\s+)?(-?\d+(?:[.,]\d+)?)\s+(?:a|hasta)\s+(-?\d+(?:[.,]\d+)?)$/,
    ) ??
    bodyNorm.match(/^entre\s+(-?\d+(?:[.,]\d+)?)\s+y\s+(-?\d+(?:[.,]\d+)?)$/)
  if (rangeMatch) {
    return {
      kind: 'range',
      min: parseLiteral(rangeMatch[1]),
      max: parseLiteral(rangeMatch[2]),
    }
  }

  const cmpPatterns: Array<[RegExp, ComparisonOperator]> = [
    [/^(?:mayor o igual que|>=|al menos|como minimo)\s+(.+)$/, 'mayor-o-igual'],
    [/^(?:menor o igual que|<=|como maximo)\s+(.+)$/, 'menor-o-igual'],
    [/^(?:mayor que|mas de|>)\s+(.+)$/, 'mayor'],
    [/^(?:menor que|menos de|<)\s+(.+)$/, 'menor'],
    [/^(?:distinto de|diferente de|!=)\s+(.+)$/, 'distinto'],
  ]
  for (const [pattern, operator] of cmpPatterns) {
    const m = bodyNorm.match(pattern)
    if (m) {
      return { kind: 'compare', operator, value: parseExpression(m[1], line) }
    }
  }

  return { kind: 'value', value: parseExpression(body, line) }
}

export function parseInstruction(source: string, line: number): Instruction {
  if (instructionDepth >= MAX_INLINE_DEPTH) throw new IsmaError('La instrucción supera el límite de 64 niveles.', { line })
  instructionDepth++
  try { return parseInstructionInner(source, line) }
  finally { instructionDepth-- }
}

function parseInstructionInner(source: string, line: number): Instruction {
  let original = stripPolitePrefix(source)
  let normalized = normalizeText(original)

  const constMatch =
    original.match(
      /^constante\s+([a-zA-ZáéíóúüñÁÉÍÓÚÜÑ][a-zA-ZáéíóúüñÁÉÍÓÚÜÑ0-9_ ]*?)\s+(?:es|vale|como|=)\s+(.+)$/i,
    ) ??
    original.match(
      /^(?:guarda|define|crea)\s+constante\s+(.+?)\s+(?:como|con el valor|es|a)\s+(.+)$/i,
    )
  if (constMatch) {
    const name = normalizeMemoryName(constMatch[1])
    if (!name) throw new IsmaError('Falta el nombre de la constante.', { line })
    return {
      kind: 'store',
      name,
      value: parseExpression(constMatch[2], line),
      constant: true,
      line,
    }
  }

  const invariantMatch = original.match(/^asegura\s+que\s+(.+)$/i)
  if (invariantMatch) {
    const desc = invariantMatch[1].trim()
    return {
      kind: 'invariant',
      condition: parseCondition(desc, line),
      description: desc,
      line,
    }
  }

  const assertMatch = original.match(
    /^(?:verifica|comprueba|afirma)\s+que\s+(.+)$/i,
  )
  if (assertMatch) {
    const desc = assertMatch[1].trim()
    return {
      kind: 'assert',
      condition: parseCondition(desc, line),
      description: desc,
      line,
    }
  }

  const throwMatch = original.match(
    /^(?:lanza\s+(?:un\s+)?error|falla\s+con)\s+(.+)$/i,
  )
  if (throwMatch) {
    return {
      kind: 'throw-error',
      message: parseExpression(throwMatch[1], line),
      line,
    }
  }

  let validateSchemaMatch = original.match(
    /^valida\s+(.+?)\s+(?:con\s+(?:el\s+)?esquema|como\s+esquema|como)\s+([^\s]+)$/i,
  )
  if (validateSchemaMatch) {
    return {
      kind: 'schema-validate',
      target: parseExpression(validateSchemaMatch[1], line, true, false),
      schemaName: normalizeMemoryName(validateSchemaMatch[2]),
      line,
    }
  }

  let toJsonStoreMatch = original.match(
    /^convierte\s+(.+?)\s+a\s+json\s+como\s+(.+)$/i,
  )
  if (toJsonStoreMatch) {
    return {
      kind: 'store',
      name: normalizeMemoryName(toJsonStoreMatch[2]),
      value: {
        kind: 'to-json',
        value: parseExpression(toJsonStoreMatch[1], line, true, true),
      },
      line,
    }
  }
  const fromJsonStoreMatch = original.match(
    /^(?:lee|carga|parsea)\s+json\s+(.+?)\s+como\s+(.+)$/i,
  )
  if (fromJsonStoreMatch) {
    return {
      kind: 'store',
      name: normalizeMemoryName(fromJsonStoreMatch[2]),
      value: {
        kind: 'from-json',
        value: parseExpression(fromJsonStoreMatch[1], line, false, true),
      },
      line,
    }
  }

  const emitPrefix = original.match(/^(?:emite|dispara|publica)\s+/i)
  if (emitPrefix) {
    let remainder = original.slice(emitPrefix[0].length).trim()
    const hasEventPrefix = /^(?:el\s+)?evento\s+/i.test(remainder)
    remainder = remainder.replace(/^(?:el\s+)?evento\s+/i, '')
    const separator = /\s+con\s+/i.exec(maskQuoted(remainder))
    const rawName = (separator ? remainder.slice(0, separator.index) : remainder).trim()
    const payload = separator ? remainder.slice(separator.index + separator[0].length).trim() : ''
    if (isQuoted(rawName) || hasEventPrefix) {
      return {
        kind: 'event-emit',
        eventName: normalizeText(stripMatchingQuotes(rawName)),
        ...(payload ? { payload: parseExpression(payload, line) } : {}),
        line,
      }
    }
  }

  const inlineTryMatch = original.match(
    /^intenta\s+(.+?)\s*;\s*si\s+falla(?:\s+con\s+([a-zA-ZáéíóúüñÁÉÍÓÚÜÑ0-9_ ]+))?\s*[:,-]?\s*(.+)$/i,
  )
  if (inlineTryMatch) {
    return {
      kind: 'try-catch',
      body: [parseInstruction(inlineTryMatch[1].trim(), line)],
      errorName: inlineTryMatch[2]
        ? normalizeMemoryName(inlineTryMatch[2])
        : undefined,
      handler: [parseInstruction(inlineTryMatch[3].trim(), line)],
      line,
    }
  }

  if (/^toma\s+.+->/i.test(original)) {
    const segments = original
      .split(/\s*->\s*/)
      .map((s) => s.trim())
      .filter(Boolean)
    const sourceText = segments[0].replace(/^toma\s+/i, '').trim()
    const lastSeg = segments[segments.length - 1]
    const saveMatch = lastSeg.match(/^(?:guarda\s+como|como)\s+(.+)$/i)
    if (!saveMatch) {
      throw new IsmaError(
        'La tubería debe terminar con "guarda como <nombre>".',
        { line },
      )
    }
    const middleSteps = segments
      .slice(1, -1)
      .map((step) => parsePipelineStep(step, line))
    return {
      kind: 'pipeline',
      source: parseExpression(sourceText, line, true, false),
      steps: middleSteps,
      targetName: normalizeMemoryName(saveMatch[1]),
      line,
    }
  }

  const conditionMatch = normalized.match(
    /^(?:si|cuando) (.+?)(?:,| entonces )\s*(.+)$/,
  )
  if (conditionMatch) {
    const keywordLen = normalized.startsWith('cuando ') ? 6 : 2
    const boundary = original.search(/,|\s+entonces\s+/i)
    const conditionSource = original.slice(keywordLen, boundary).trim()
    const nestedSource = original
      .slice(boundary)
      .replace(/^(?:,|\s+entonces\s+)/i, '')
      .trim()
    if (!nestedSource)
      throw new IsmaError(
        'Falta indicar qué debo hacer cuando se cumpla la condición.',
        { line },
      )
    return {
      kind: 'condition',
      condition: parseCondition(conditionSource, line),
      body: [parseInstruction(nestedSource, line)],
      otherwise: [],
      line,
    }
  }

  const repeatMatch = normalized.match(/^repite\s+(.+?)\s+(?:vez|veces)\s+(.+)$/)
  if (repeatMatch) {
    const times = parseExpression(repeatMatch[1], line)
    validateStaticRepeat(times, line)
    const marker = /\s+(?:vez|veces)\s+/i.exec(original)
    const nestedSource = marker
      ? original.slice(marker.index + marker[0].length)
      : repeatMatch[2]
    return {
      kind: 'repeat',
      times,
      body: [parseInstruction(nestedSource, line)],
      line,
    }
  }

  const myNameMatch = original.match(/^me\s+llamo\s+(.+)$/i)
  if (myNameMatch) {
    return {
      kind: 'store',
      name: 'mi nombre',
      value: parseExpression(myNameMatch[1], line, false, false),
      line,
    }
  }

  let myAgeMatch = original.match(/^tengo\s+(-?\d+(?:[.,]\d+)?)\s+a[ñn]os?$/i)
  if (myAgeMatch) {
    return {
      kind: 'store',
      name: 'mi edad',
      value: parseLiteral(myAgeMatch[1]),
      line,
    }
  }

  const tableCreateMatch = original.match(
    /^(?:crea|define|abre)\s+(?:una\s+)?tabla\s+(?:llamada\s+)?(.+)$/i,
  )
  if (tableCreateMatch) {
    const name = normalizeMemoryName(stripMatchingQuotes(tableCreateMatch[1].trim()))
    if (!name) throw new IsmaError('Falta el nombre de la tabla.', { line })
    return { kind: 'table-create', name, line }
  }

  const tableInsertPrefix = original.match(/^(?:guarda|inserta|añade|agrega)\s+en\s+(?:la\s+)?tabla\s+/i)
  if (tableInsertPrefix) {
    const remainder = original.slice(tableInsertPrefix[0].length).trim()
    const separator = /\s+el\s+valor\s+/i.exec(maskQuoted(remainder))
    let tableText: string
    let valueText: string
    if (separator) {
      tableText = remainder.slice(0, separator.index).trim()
      valueText = remainder.slice(separator.index + separator[0].length).trim()
    } else {
      const parts = remainder.match(/^("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|“[^”]*”|\S+)\s+(.+)$/)
      if (!parts) throw new IsmaError('Faltan la tabla o el valor que quieres insertar.', { line })
      tableText = parts[1]
      valueText = parts[2]
    }
    const table = normalizeMemoryName(stripMatchingQuotes(tableText))
    if (!table || !valueText) throw new IsmaError('Faltan la tabla o el valor que quieres insertar.', { line })
    return { kind: 'table-insert', table, value: parseExpression(valueText, line), line }
  }

  let tableQueryMatch = original.match(
    /^(?:busca|consulta)\s+en\s+(?:la\s+)?tabla\s+(.+?)(?:\s+donde\s+(.+?))?\s+(?:como|en)\s+(.+)$/i,
  )
  if (tableQueryMatch) {
    const table = normalizeMemoryName(stripMatchingQuotes(tableQueryMatch[1].trim()))
    const targetName = normalizeMemoryName(tableQueryMatch[3])
    if (!table || !targetName)
      throw new IsmaError('Faltan datos en la búsqueda de la tabla.', { line })
    if (tableQueryMatch[2]) {
      let cond = parseAtomicCondition(tableQueryMatch[2], line)
      if (cond.kind !== 'compare' || cond.left.kind !== 'memory') {
        throw new IsmaError(
          'La condición de búsqueda debe ser "campo operador valor".',
          { line },
        )
      }
      return {
        kind: 'table-query',
        table,
        field: cond.left.name,
        operator: cond.operator,
        value: cond.right,
        targetName,
        line,
      }
    }
    return { kind: 'table-query', table, targetName, line }
  }

  const chartMatch = original.match(
    /^(?:crea|muestra|dibuja|haz)\s+(?:un\s+)?gr[aá]fico(?:\s+de\s+(barras|l[ií]neas))?(?:\s+llamad[oa])?(?:\s+(.+?))?\s+con\s+(?:datos\s+)?(.+)$/i,
  )
  if (chartMatch) {
    let chartType =
      chartMatch[1] && normalizeText(chartMatch[1]).startsWith('linea')
        ? 'lineas'
        : 'barras'
    let title = chartMatch[2]
      ? stripMatchingQuotes(chartMatch[2])
      : 'Gráfico'
    const entries = splitNaturalItems(chartMatch[3], line, 'El gráfico')
    const items = entries.map((entry) => {
      const sep = entry.indexOf(':')
      if (sep <= 0 || sep === entry.length - 1) {
        throw new IsmaError(`No entiendo el dato del gráfico '${entry}'.`, {
          line,
          hint: 'Escribe cada dato como "Etiqueta: número".',
        })
      }
      const label = stripMatchingQuotes(entry.slice(0, sep))
      const value = parseExpression(
        entry.slice(sep + 1).trim(),
        line,
        false,
        true,
      )
      return { label, value }
    })
    return {
      kind: 'chart-create',
      title,
      chartType: chartType as any,
      items,
      line,
    }
  }

  const webHeader = parseWebHeader(original, line)
  if (webHeader) {
    return { kind: 'web-create', ...webHeader, elements: [], line }
  }

  // fuera de un bloque web, «muestra un texto/una lista» imprime; dentro
  // se convierte en un elemento visual.
  const printTyped = original.match(/^muestra\s+(?:un\s+texto|una\s+lista)\s+(.+)$/i)
  if (printTyped) return { kind: 'print', text: printTyped[1], line }
  const webAddPrefix = original.match(/^(?:añade|agrega|pon|muestra|incluye|coloca|crea)\s+a\s+la\s+p[aá]gina\s+web\s+(.+)$/i)
  const explicitWebElement = webAddPrefix
    ? parseWebElementLine(`Pon ${webAddPrefix[1]}`, line)
    : null
  if (explicitWebElement) return { kind: 'web-add', element: explicitWebElement, line }
  const webElement = parseWebElementLine(original, line)
  if (webElement) {
    return { kind: 'web-add', element: webElement, line }
  }

  const jsonFormat = /\s+usando\s+json$/i.test(original)
  const fileSource = original.replace(/\s+usando\s+json$/i, '').trim()
  const fileReadMatch = fileSource.match(
    /^(?:lee|carga)\s+(?:el\s+)?archivo\s+("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|“[^”]*”|.+?)\s+como\s+(.+)$/i,
  )
  if (fileReadMatch) {
    const filePath = parseFilePath(fileReadMatch[1], line)
    const name = normalizeMemoryName(fileReadMatch[2])
    if (!filePath)
      throw new IsmaError('Falta la ruta del archivo que quieres leer.', {
        line,
      })
    if (!name)
      throw new IsmaError(
        'Falta el nombre donde quieres guardar el contenido.',
        { line },
      )
    return {
      kind: 'file-read',
      path: filePath,
      name,
      format: jsonFormat ? 'json' : 'text',
      line,
    }
  }

  const fileWriteMatch = fileSource.match(
    /^(?:escribe|guarda)\s+en\s+(?:el\s+)?archivo\s+("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|“[^”]*”|\S+)\s+(?:(?:el valor de|lo guardado como)\s+(.+)|(.+))$/i,
  )
  if (fileWriteMatch) {
    const filePath = parseFilePath(fileWriteMatch[1], line)
    if (!filePath)
      throw new IsmaError('Falta la ruta del archivo que quieres escribir.', {
        line,
      })
    const value = fileWriteMatch[2]
      ? ({
          kind: 'memory',
          name: normalizeMemoryName(fileWriteMatch[2]),
        } as const)
      : parseExpression(fileWriteMatch[3], line, false, true)
    return {
      kind: 'file-write',
      path: filePath,
      value,
      format: jsonFormat ? 'json' : 'text',
      line,
    }
  }

  const naturalFileWriteMatch = fileSource.match(
    /^(?:escribe|guarda)\s+(.+?)\s+en\s+(?:el\s+)?archivo\s+(.+)$/i,
  )
  if (naturalFileWriteMatch && !/\ben\s+(?:la\s+)?tabla\b/i.test(fileSource)) {
    const filePath = parseFilePath(naturalFileWriteMatch[2], line)
    if (!filePath)
      throw new IsmaError('Falta la ruta del archivo que quieres escribir.', {
        line,
      })
    return {
      kind: 'file-write',
      path: filePath,
      value: parseExpression(naturalFileWriteMatch[1], line, false, true),
      format: jsonFormat ? 'json' : 'text',
      line,
    }
  }

  const callMatch = original.match(
    /^(?:haz|ejecuta|realiza|llama\s+a)\s+(.+)$/i,
  )
  if (callMatch && !/^haz\s+que\s+.+?\s+sea\s+.+$/i.test(original))
    return { kind: 'call', ...parseCall(callMatch[1], line), line }

  const positionalUpdatePrefix = maskQuoted(original).match(
    /^(?:actualiza|cambia)\s+el\s+elemento\s+/i,
  )
  if (positionalUpdatePrefix) {
    const masked = maskQuoted(original)
    const deSeparator = /\s+de\s+/gi
    deSeparator.lastIndex = positionalUpdatePrefix[0].length
    const deMatch = deSeparator.exec(masked)
    const incompleteHint = 'Escribe "Actualiza el elemento 1 de lista a 9".'
    if (!deMatch)
      throw new IsmaError('Falta indicar la lista después de la posición.', {
        line,
        hint: incompleteHint,
      })
    const positionSource = original
      .slice(positionalUpdatePrefix[0].length, deMatch.index)
      .trim()
    const targetStart = deMatch.index + deMatch[0].length
    const remainder = masked.slice(targetStart)
    const valueSeparator = /\s+(?:a|con\s+(?:el\s+)?valor)\s+/i.exec(remainder)
    if (!valueSeparator)
      throw new IsmaError('Falta indicar el nuevo valor del elemento.', {
        line,
        hint: incompleteHint,
      })
    const targetSource = original
      .slice(targetStart, targetStart + valueSeparator.index)
      .trim()
    const valueStart = targetStart + valueSeparator.index + valueSeparator[0].length
    const valueSource = original.slice(valueStart).trim()
    const name = normalizeMemoryName(targetSource)
    if (!positionSource)
      throw new IsmaError('Falta indicar la posición que quieres actualizar.', {
        line,
        hint: incompleteHint,
      })
    if (!name)
      throw new IsmaError('Falta el nombre de la lista que quieres actualizar.', {
        line,
        hint: incompleteHint,
      })
    if (!valueSource)
      throw new IsmaError('Falta el nuevo valor del elemento.', {
        line,
        hint: incompleteHint,
      })
    return {
      kind: 'set-index',
      name,
      position: parseExpression(positionSource, line, true),
      value: parseExpression(valueSource, line),
      line,
    }
  }

  if (/^(?:actualiza|cambia)\s+el\s+campo(?:\s|$)/i.test(original)) {
    const setFieldMatch = original.match(
      /^(?:actualiza|cambia)\s+el\s+campo(?:\s+(.*?))?\s+de\s+(.*?)\s+(?:a|con\s+(?:el\s+)?valor)(?:\s+(.*))?$/i,
    )
    if (!setFieldMatch) {
      throw new IsmaError(
        'La instrucción para actualizar un campo está incompleta.',
        {
          line,
          hint: 'Escribe "Actualiza el campo nivel de perfil a 2".',
        },
      )
    }
    const field = (setFieldMatch[1] ?? '').trim()
    const name = normalizeMemoryName(setFieldMatch[2] ?? '')
    const valueSource = (setFieldMatch[3] ?? '').trim()
    if (!field)
      throw new IsmaError('Falta el nombre del campo que quieres actualizar.', {
        line,
      })
    if (!name)
      throw new IsmaError(
        'Falta el nombre del objeto que quieres actualizar.',
        { line },
      )
    if (!valueSource)
      throw new IsmaError('Falta el nuevo valor del campo.', { line })
    return {
      kind: 'set-field',
      name,
      field,
      value: parseExpression(valueSource, line),
      line,
    }
  }

  // ojo con el orden: «añade x a y» va por el camino de listas antes que el de objetos.
  if (/^(?:añade|agrega)\s+el\s+campo(?:\s|$)/i.test(original)) {
    const addFieldMatch = original.match(
      /^(?:añade|agrega)\s+el\s+campo(?:\s+(.*?))?\s+a\s+(.*?)\s+(?:con\s+(?:el\s+)?valor|como)(?:\s+(.*))?$/i,
    )
    if (!addFieldMatch) {
      throw new IsmaError(
        'La instrucción para añadir un campo está incompleta.',
        {
          line,
          hint: 'Escribe "Añade el campo edad a perfil con valor 20".',
        },
      )
    }
    const field = normalizeText(addFieldMatch[1] ?? '')
    let name = normalizeMemoryName(addFieldMatch[2] ?? '')
    const valueSource = (addFieldMatch[3] ?? '').trim()
    if (!field)
      throw new IsmaError('Falta el nombre del campo que quieres añadir.', {
        line,
      })
    if (!name)
      throw new IsmaError(
        'Falta el nombre del objeto donde quieres añadir el campo.',
        { line },
      )
    if (!valueSource)
      throw new IsmaError('Falta el valor del campo que quieres añadir.', {
        line,
      })
    return {
      kind: 'add-field',
      name,
      field,
      value: parseExpression(valueSource, line),
      line,
    }
  }

  if (/^(?:elimina|quita)\s+el\s+campo(?:\s|$)/i.test(original)) {
    const removeFieldMatch = original.match(
      /^(?:elimina|quita)\s+el\s+campo(?:\s+(.*?))?\s+de(?:\s+(.*))?$/i,
    )
    if (!removeFieldMatch) {
      throw new IsmaError(
        'La instrucción para eliminar un campo está incompleta.',
        {
          line,
          hint: 'Escribe "Elimina el campo edad de perfil".',
        },
      )
    }
    const field = (removeFieldMatch[1] ?? '').trim()
    const name = normalizeMemoryName(removeFieldMatch[2] ?? '')
    if (!field)
      throw new IsmaError('Falta el nombre del campo que quieres eliminar.', {
        line,
      })
    if (!name)
      throw new IsmaError(
        'Falta el nombre del objeto del que quieres eliminar el campo.',
        { line },
      )
    return {
      kind: 'remove-field',
      name,
      field,
      line,
    }
  }

  const dotFieldUpdate =
    original.match(
      /^(?:actualiza|cambia|pon)\s+([a-zA-ZáéíóúüñÁÉÍÓÚÜÑ][a-zA-ZáéíóúüñÁÉÍÓÚÜÑ0-9_]*)\.([a-zA-ZáéíóúüñÁÉÍÓÚÜÑ][a-zA-ZáéíóúüñÁÉÍÓÚÜÑ0-9_]*)\s+(?:a|en|como)\s+(.+)$/i,
    ) ??
    original.match(
      /^([a-zA-ZáéíóúüñÁÉÍÓÚÜÑ][a-zA-ZáéíóúüñÁÉÍÓÚÜÑ0-9_]*)\.([a-zA-ZáéíóúüñÁÉÍÓÚÜÑ][a-zA-ZáéíóúüñÁÉÍÓÚÜÑ0-9_]*)\s+(?:es|vale)\s+(.+)$/i,
    )
  if (dotFieldUpdate) {
    return {
      kind: 'set-field',
      name: normalizeMemoryName(dotFieldUpdate[1]),
      field: dotFieldUpdate[2],
      value: parseExpression(dotFieldUpdate[3], line),
      line,
    }
  }

  const storeMatch = original.match(
    /^(?:guarda|recuerda|anota|pon|deja|actualiza|cambia|define|crea)\s+(.+?)\s+(?:como|con\s+(?:el\s+)?valor|a|en)\s+(.+)$/i,
  )
  if (storeMatch) {
    const name = normalizeMemoryName(storeMatch[1])
    if (!name)
      throw new IsmaError('Falta el nombre de lo que quieres guardar.', {
        line,
      })
    return {
      kind: 'store',
      name,
      value: parseExpression(storeMatch[2], line),
      line,
    }
  }

  const naturalInc = original.match(
    /^(sube|aumenta|incrementa|baja|reduce|disminuye)\s+(.+?)\s+en\s+(.+)$/i,
  )
  if (naturalInc) {
    const verb = normalizeText(naturalInc[1])
    let isSub = verb === 'baja' || verb === 'reduce' || verb === 'disminuye'
    return {
      kind: 'change',
      name: normalizeMemoryName(naturalInc[2]),
      operator: isSub ? 'restar' : 'sumar',
      value: parseExpression(naturalInc[3], line, true),
      line,
    }
  }

  const doubleMatch = original.match(/^duplica\s+(.+)$/i)
  if (doubleMatch) {
    return {
      kind: 'change',
      name: normalizeMemoryName(doubleMatch[1]),
      operator: 'multiplicar',
      value: { kind: 'literal', value: 2 },
      line,
    }
  }

  const halfMatch = original.match(/^divide\s+(.+?)\s+a\s+la\s+mitad$/i)
  if (halfMatch) {
    return {
      kind: 'change',
      name: normalizeMemoryName(halfMatch[1]),
      operator: 'dividir',
      value: { kind: 'literal', value: 2 },
      line,
    }
  }

  const additiveChange = original.match(
    /^(s[uú]male|r[eé]stale|suma|resta)\s+(.+?)\s+a\s+(.+)$/i,
  )
  if (additiveChange) {
    const verb = normalizeText(additiveChange[1])
    return {
      kind: 'change',
      name: normalizeMemoryName(additiveChange[3]),
      operator: verb.startsWith('resta') ? 'restar' : 'sumar',
      value: parseExpression(additiveChange[2], line, true),
      line,
    }
  }

  // no separamos operandos por preposiciones que estén dentro de comillas.
  const maskedCollection = maskQuoted(original)
  const appendMatch = /^(?:añade|agrega|mete|incluye)\s+(.+?)\s+(?:a|en)\s+(.+)$/di.exec(maskedCollection)
  if (appendMatch?.indices) {
    const [startValue, endValue] = appendMatch.indices[1]
    const [startName, endName] = appendMatch.indices[2]
    return {
      kind: 'append',
      name: normalizeMemoryName(original.slice(startName, endName)),
      value: parseExpression(original.slice(startValue, endValue), line),
      line,
    }
  }

  const removeMatch = /^(?:quita|elimina|saca)\s+(.+?)\s+de\s+(.+)$/di.exec(maskedCollection)
  if (removeMatch?.indices) {
    const [startValue, endValue] = removeMatch.indices[1]
    const [startName, endName] = removeMatch.indices[2]
    return {
      kind: 'remove',
      name: normalizeMemoryName(original.slice(startName, endName)),
      value: parseExpression(original.slice(startValue, endValue), line),
      line,
    }
  }

  let scalingChange = original.match(
    /^(multiplica|divide)\s+(.+?)\s+(?:por|entre)\s+(.+)$/i,
  )
  if (scalingChange) {
    return {
      kind: 'change',
      name: normalizeMemoryName(scalingChange[2]),
      operator:
        normalizeText(scalingChange[1]) === 'divide'
          ? 'dividir'
          : 'multiplicar',
      value: parseExpression(scalingChange[3], line, true),
      line,
    }
  }

  const printPattern = new RegExp(
    `^(?:${PRINT_WORDS.join('|')})\\s+(?:que\\s+)?(.+)$`,
    'i',
  )
  const printMatch = normalized.match(printPattern)
  if (printMatch) {
    const matchedVerb = original.match(
      new RegExp(`^(?:${PRINT_WORDS.join('|')})\\s+`, 'i'),
    )
    let text = matchedVerb
      ? original.slice(matchedVerb[0].length).trim()
      : original.slice(original.indexOf(' ') + 1).trim()
    if (normalizeText(text).startsWith('que '))
      text = text.slice(text.indexOf(' ') + 1)
    if (!text)
      throw new IsmaError('Falta indicar qué quieres que diga.', { line })
    return { kind: 'print', text, line }
  }

  const makeBeMatch = original.match(/^haz\s+que\s+(.+?)\s+sea\s+(.+)$/i)
  if (makeBeMatch) {
    const name = normalizeMemoryName(makeBeMatch[1])
    if (name)
      return {
        kind: 'store',
        name,
        value: parseExpression(makeBeMatch[2], line),
        line,
      }
  }

  let naturalAssign = original.match(
    /^([a-zA-ZáéíóúüñÁÉÍÓÚÜÑ][a-zA-ZáéíóúüñÁÉÍÓÚÜÑ0-9_ ]{0,32}?)\s+(?:es|vale)\s+(.+)$/i,
  )
  if (naturalAssign) {
    const candidateName = normalizeMemoryName(naturalAssign[1])
    const forbiddenStarts = [
      'si',
      'mientras',
      'repite',
      'para',
      'tarea',
      'fin',
      'devuelve',
      'desde',
      'segun',
      'intenta',
      'prueba',
      'esquema',
      'toma',
      'constante',
      'asegura',
      'verifica',
      'emite',
      'cada',
    ]
    if (
      candidateName &&
      !forbiddenStarts.includes(candidateName.split(' ')[0])
    ) {
      return {
        kind: 'store',
        name: candidateName,
        value: parseExpression(naturalAssign[2], line),
        line,
      }
    }
  }

  throw new IsmaError(`No entiendo la instrucción '${original}'.`, {
    line,
    hint: 'Prueba con "Dime hola", "mi nombre es Ismael", "puntos es 10" o "Suma 1 a puntos".',
  })
}

type SourceLine = { source: string; number: number }

type SequenceResult = {
  instructions: Instruction[]
  functions: IsmaFunction[]
  nextIndex: number
  terminator?: 'fin' | 'si-no' | 'si-falla' | 'caso'
  catchErrorName?: string
}

type ParseContext = {
  allowFunctions: boolean
  inFunction: boolean
  stopAtMatchCase?: boolean
}

function isEndKeyword(normalized: string): boolean {
  return (
    normalized === 'fin' ||
    normalized === 'termina' ||
    normalized === 'listo' ||
    /^fin de .+$/.test(normalized)
  )
}

function isElseKeyword(normalized: string): boolean {
  const clean = normalized.replace(/:$/, '')
  return (
    clean === 'si no' ||
    clean === 'sino' ||
    clean === 'de lo contrario' ||
    clean === 'en caso contrario' ||
    clean === 'si no es asi'
  )
}

function parseCatchHeader(normalized: string): {
  matched: boolean
  errorName?: string
} {
  const clean = normalized.replace(/:$/, '')
  let m = clean.match(
    /^(?:si falla|en caso de error|si hay error|si ocurre un error)(?: con ([a-zñ0-9_ ]+))?$/,
  )
  if (!m) return { matched: false }
  return {
    matched: true,
    errorName: m[1] ? normalizeMemoryName(m[1]) : undefined,
  }
}

function isMatchCaseLine(rawTrimmed: string): boolean {
  const norm = normalizeText(rawTrimmed)
  return /^(?:si es|cuando es|caso|en otro caso|en cualquier otro caso|si no|sino|por defecto|otro)\b/.test(
    norm,
  )
}

const MAX_BLOCK_DEPTH = 64
let currentBlockDepth = 0
function parseSequence(
  lines: SourceLine[],
  startIndex: number,
  context: ParseContext,
): SequenceResult {
  if (currentBlockDepth >= MAX_BLOCK_DEPTH) {
    throw new IsmaError(
      `El programa supera el límite seguro de ${MAX_BLOCK_DEPTH} bloques anidados.`,
      {
        line: lines[startIndex]?.number ?? 1,
      },
    )
  }
  currentBlockDepth++
  try {
    return parseSequenceBody(lines, startIndex, context)
  } finally {
    currentBlockDepth -= 1
  }
}
function parseSequenceBody(
  lines: SourceLine[],
  startIndex: number,
  context: ParseContext,
): SequenceResult {
  const instructions: Instruction[] = []
  const functions: IsmaFunction[] = []
  let index = startIndex
  while (index < lines.length) {
    const current = lines[index]
    const rawTrimmed = current.source.trim()
    let normalized = normalizeText(rawTrimmed)
    if (!normalized || isCommentLine(rawTrimmed)) {
      index++
      continue
    }
    if (isEndKeyword(normalized))
      return { instructions, functions, nextIndex: index, terminator: 'fin' }
    if (context.stopAtMatchCase && isMatchCaseLine(rawTrimmed)) {
      const masked = maskQuoted(rawTrimmed)
      if (rawTrimmed.endsWith(':') || masked.includes('->') || /\s+entonces\s+/i.test(masked))
        return { instructions, functions, nextIndex: index, terminator: 'caso' }
    }
    if (isElseKeyword(normalized)) {
      return { instructions, functions, nextIndex: index, terminator: 'si-no' }
    }
    const catchHeader = parseCatchHeader(normalized)
    if (catchHeader.matched) {
      return {
        instructions,
        functions,
        nextIndex: index,
        terminator: 'si-falla',
        catchErrorName: catchHeader.errorName,
      }
    }

    const headerNormalized = normalized.replace(/:$/, '')
    const headerOriginal = rawTrimmed.replace(/:$/, '')
    const blockChildContext = {
      allowFunctions: false,
      inFunction: context.inFunction,
    }

    const matchHeader = headerOriginal.match(/^seg[uú]n\s+(.+)$/i)
    if (matchHeader) {
      const subject = parseExpression(
        matchHeader[1],
        current.number,
        true,
        false,
      )
      const cases: MatchCase[] = []
      let cursor = index + 1
      let closed = false
      while (cursor < lines.length) {
        const lineRaw = lines[cursor].source.trim()
        let lineNorm = normalizeText(lineRaw)
        if (!lineNorm || isCommentLine(lineRaw)) {
          cursor++
          continue
        }
        if (isEndKeyword(lineNorm)) {
          closed = true
          break
        }
        // primero tapamos lo que está entre comillas; así una flecha citada no parte el caso.
        const maskedLine = maskQuoted(lineRaw)
        const arrowIdx = maskedLine.indexOf('->')
        const entoncesMatch =
          arrowIdx === -1 ? /\s+entonces\s+/i.exec(maskedLine) : null
        if (arrowIdx > 0 || entoncesMatch) {
          const splitIdx = arrowIdx > 0 ? arrowIdx : entoncesMatch!.index
          const sepLen = arrowIdx > 0 ? 2 : entoncesMatch![0].length
          const patternPart = lineRaw.slice(0, splitIdx).trim()
          let actionPart = lineRaw.slice(splitIdx + sepLen).trim()
          if (!actionPart) {
            throw new IsmaError(
              'Falta indicar qué hacer en este caso de "Según".',
              { line: lines[cursor].number },
            )
          }
          cases.push({
            pattern: parseMatchPattern(patternPart, lines[cursor].number),
            body: [parseInstruction(actionPart, lines[cursor].number)],
            line: lines[cursor].number,
          })
          cursor++
          continue
        }
        if (lineRaw.endsWith(':') && isMatchCaseLine(lineRaw)) {
          const pattern = parseMatchPattern(
            lineRaw.slice(0, -1).trim(),
            lines[cursor].number,
          )
          const caseLine = lines[cursor].number
          const subSeq = parseSequence(lines, cursor + 1, {
            ...blockChildContext,
            stopAtMatchCase: true,
          })
          cursor = subSeq.nextIndex
          cases.push({ pattern, body: subSeq.instructions, line: caseLine })
          continue
        }
        throw new IsmaError(
          `No entiendo el caso '${lineRaw}' dentro de 'Según'.`,
          {
            line: lines[cursor].number,
            hint: 'Usa "si es de 90 a 100 entonces dime "Sobresaliente"", "si es 90 a 100 -> Dime "..."" o "en otro caso -> ...".',
          },
        )
      }
      if (!closed) {
        throw new IsmaError('Falta "Fin" para cerrar el bloque "Según".', {
          line: current.number,
        })
      }
      instructions.push({ kind: 'match', subject, cases, line: current.number })
      index = cursor + 1
      continue
    }

    if (headerNormalized === 'intenta') {
      const tryBody = parseSequence(lines, index + 1, blockChildContext)
      if (tryBody.terminator !== 'si-falla') {
        throw new IsmaError('Falta "Si falla:" dentro del bloque "Intenta".', {
          line: current.number,
        })
      }
      let catchBody = parseSequence(
        lines,
        tryBody.nextIndex + 1,
        blockChildContext,
      )
      if (catchBody.terminator !== 'fin') {
        throw new IsmaError('Falta "Fin" para cerrar el bloque "Intenta".', {
          line: current.number,
        })
      }
      instructions.push({
        kind: 'try-catch',
        body: tryBody.instructions,
        errorName: tryBody.catchErrorName,
        handler: catchBody.instructions,
        line: current.number,
      })
      index = catchBody.nextIndex + 1
      continue
    }

    const testHeader = headerOriginal.match(/^prueba\s+(.+)$/i)
    if (testHeader) {
      const name = testHeader[1]
        .trim()
        .replace(/^(?:"|“|”|'|")|(?:"|“|”|'|")$/g, '')
      const testBody = parseSequence(lines, index + 1, blockChildContext)
      if (testBody.terminator !== 'fin') {
        throw new IsmaError(`Falta 'Fin' para cerrar la prueba '${name}'.`, {
          line: current.number,
        })
      }
      instructions.push({
        kind: 'test-block',
        name,
        body: testBody.instructions,
        line: current.number,
      })
      index = testBody.nextIndex + 1
      continue
    }

    let schemaHeader = headerOriginal.match(/^esquema\s+([^\s:]+)$/i)
    if (schemaHeader) {
      const schemaName = normalizeMemoryName(schemaHeader[1])
      const fields: SchemaFieldSpec[] = []
      let cursor = index + 1
      let closed = false
      while (cursor < lines.length) {
        const lineRaw = lines[cursor].source.trim()
        const lineNorm = normalizeText(lineRaw)
        if (!lineNorm || isCommentLine(lineRaw)) {
          cursor++
          continue
        }
        if (isEndKeyword(lineNorm)) {
          closed = true
          break
        }
        fields.push(parseSchemaField(lineRaw, lines[cursor].number))
        cursor++
      }
      if (!closed) {
        throw new IsmaError(
          `Falta 'Fin' para cerrar el esquema '${schemaName}'.`,
          { line: current.number },
        )
      }
      instructions.push({
        kind: 'schema-define',
        name: schemaName,
        fields,
        line: current.number,
      })
      index = cursor + 1
      continue
    }

    let webCompHeader = headerOriginal.match(
      /^(?:define|crea)\s+(?:el\s+)?componente\s+([^\s]+)(?:\s+(?:con|recibe|necesita)\s+(.+))?$/i,
    )
    if (webCompHeader) {
      const name = normalizeMemoryName(webCompHeader[1])
      let parameters = webCompHeader[2]
        ? splitNaturalItems(
            webCompHeader[2],
            current.number,
            'Los parámetros del componente',
          ).map(normalizeMemoryName)
        : []
      const elements: WebElementSpec[] = []
      let cursor = index + 1
      let closed = false
      while (cursor < lines.length) {
        const lineRaw = lines[cursor].source.trim()
        let lineNorm = normalizeText(lineRaw)
        if (!lineNorm || isCommentLine(lineRaw)) {
          cursor++
          continue
        }
        if (isEndKeyword(lineNorm)) {
          closed = true
          break
        }
        let element = parseWebElementLine(lineRaw, lines[cursor].number)
        if (!element) {
          throw new IsmaError(
            `No entiendo el elemento '${lineRaw}' dentro del componente '${name}'.`,
            {
              line: lines[cursor].number,
            },
          )
        }
        elements.push(element)
        cursor++
      }
      if (!closed) {
        throw new IsmaError(
          `Falta 'Fin' para cerrar el componente '${name}'.`,
          { line: current.number },
        )
      }
      instructions.push({
        kind: 'web-component-define',
        component: { name, parameters, elements, line: current.number },
        line: current.number,
      })
      index = cursor + 1
      continue
    }

    const multiPipeHeader = !rawTrimmed.includes('->')
      ? headerOriginal.match(/^toma\s+(.+)$/i)
      : null
    if (multiPipeHeader) {
      const sourceExpr = parseExpression(
        multiPipeHeader[1],
        current.number,
        true,
        false,
      )
      const steps: PipelineStep[] = []
      let targetName: string | null = null
      let cursor = index + 1
      while (cursor < lines.length) {
        const lineRaw = lines[cursor].source.trim()
        const lineNorm = normalizeText(lineRaw)
        if (!lineNorm || isCommentLine(lineRaw)) {
          cursor++
          continue
        }
        const saveMatch = lineRaw.match(/^(?:guarda\s+como|como)\s+(.+)$/i)
        if (saveMatch) {
          targetName = normalizeMemoryName(saveMatch[1])
          cursor++
          break
        }
        steps.push(parsePipelineStep(lineRaw, lines[cursor].number))
        cursor++
      }
      if (!targetName) {
        throw new IsmaError(
          'La tubería "Toma" debe terminar con "guarda como <nombre>".',
          { line: current.number },
        )
      }
      instructions.push({
        kind: 'pipeline',
        source: sourceExpr,
        steps,
        targetName,
        line: current.number,
      })
      index = cursor
      continue
    }

    const eventListenHeader = headerOriginal.match(
      /^cuando\s+(?:ocurra|suceda|llegue)(?:\s+el\s+evento)?\s+(.+)$/i,
    )
    if (eventListenHeader) {
      const remainder = eventListenHeader[1]
      const separator = /\s+con\s+/i.exec(maskQuoted(remainder))
      const rawName = (separator ? remainder.slice(0, separator.index) : remainder).trim()
      const payload = separator ? remainder.slice(separator.index + separator[0].length).trim() : ''
      const eventName = normalizeText(stripMatchingQuotes(rawName))
      const payloadName = payload ? normalizeMemoryName(payload) : undefined
      let body = parseSequence(lines, index + 1, blockChildContext)
      if (body.terminator !== 'fin') {
        throw new IsmaError(
          `Falta 'Fin' para cerrar el evento '${eventName}'.`,
          { line: current.number },
        )
      }
      instructions.push({
        kind: 'event-listen',
        eventName,
        payloadName,
        body: body.instructions,
        line: current.number,
      })
      index = body.nextIndex + 1
      continue
    }

    const everyTimerHeader = headerNormalized.match(
      /^cada (.+?) segundos?(?: (?:durante|por) (.+?) veces?)?$/,
    )
    const afterTimerHeader = !everyTimerHeader
      ? headerNormalized.match(/^cuando pasen? (.+?) segundos?$/)
      : null
    if (everyTimerHeader || afterTimerHeader) {
      let intervalSeconds = parseExpression(
        (everyTimerHeader ?? afterTimerHeader)![1],
        current.number,
      )
      const count: Expression = everyTimerHeader
        ? everyTimerHeader[2]
          ? parseExpression(everyTimerHeader[2], current.number)
          : { kind: 'literal', value: 3 }
        : { kind: 'literal', value: 1 }
      const body = parseSequence(lines, index + 1, blockChildContext)
      if (body.terminator !== 'fin') {
        throw new IsmaError('Falta "Fin" para cerrar el temporizador.', {
          line: current.number,
        })
      }
      instructions.push({
        kind: 'timer',
        intervalSeconds,
        count,
        body: body.instructions,
        line: current.number,
      })
      index = body.nextIndex + 1
      continue
    }

    const gameHeader = parseGameHeader(headerOriginal)
    if (gameHeader) {
      const bodyLines: SourceLine[] = []
      let cursor = index + 1
      let closed = false
      while (cursor < lines.length) {
        let lineNorm = normalizeText(lines[cursor].source)
        if (isEndKeyword(lineNorm)) {
          closed = true
          break
        }
        bodyLines.push(lines[cursor])
        cursor++
      }
      if (!closed) {
        throw new IsmaError(
          `Falta 'Fin' para cerrar el juego '${gameHeader.title}'.`,
          { line: current.number },
        )
      }
      instructions.push({
        kind: 'game-create',
        spec: parseGameBlock(gameHeader, bodyLines, current.number),
        line: current.number,
      })
      index = cursor + 1
      continue
    }

    let webHeader = parseWebHeader(headerOriginal, current.number)
    if (webHeader) {
      let cursor = index + 1
      const elements: WebElementSpec[] = []
      let closed = false
      let looksLikeBlock = false
      while (cursor < lines.length) {
        const lineText = lines[cursor].source.trim()
        const lineNorm = normalizeText(lineText)
        if (!lineNorm || isCommentLine(lineText)) {
          cursor++
          continue
        }
        if (isEndKeyword(lineNorm)) {
          closed = true
          break
        }
        const element = parseWebElementLine(lineText, lines[cursor].number)
        if (element) {
          looksLikeBlock = true
          elements.push(element)
          cursor++
          continue
        }
        break
      }
      if (closed && (looksLikeBlock || rawTrimmed.endsWith(':'))) {
        instructions.push({
          kind: 'web-create',
          ...webHeader,
          elements,
          line: current.number,
        })
        index = cursor + 1
        continue
      }
      instructions.push({
        kind: 'web-create',
        ...webHeader,
        elements: [],
        line: current.number,
      })
      index++
      continue
    }

    const functionMatch =
      headerNormalized.match(
        /^tarea (.+?)(?: (?:necesita|con|recibe) (.+))?$/,
      ) ??
      headerNormalized.match(
        /^(?:definir|funcion) (.+?)(?: (?:necesita|con|recibe) (.+))?$/,
      ) ??
      (rawTrimmed.endsWith(':') &&
      !/^para cada /.test(headerNormalized) &&
      !/^para .+ desde .+ hasta .+$/.test(headerNormalized)
        ? headerNormalized.match(/^para (.+?)(?: (?:con|necesita) (.+))?$/)
        : null)
    if (functionMatch) {
      if (!context.allowFunctions) {
        throw new IsmaError(
          'Las tareas solo se pueden definir en el nivel principal del programa.',
          { line: current.number },
        )
      }
      const name = normalizeMemoryName(functionMatch[1])
      const parameters = functionMatch[2]
        ? splitNaturalItems(
            functionMatch[2],
            current.number,
            'La lista de parámetros',
          ).map(normalizeMemoryName)
        : []
      if (new Set(parameters).size !== parameters.length) {
        throw new IsmaError(
          `La tarea '${name}' repite el nombre de un parámetro.`,
          { line: current.number },
        )
      }
      const body = parseSequence(lines, index + 1, {
        allowFunctions: false,
        inFunction: true,
      })
      if (body.terminator !== 'fin') {
        throw new IsmaError(`Falta 'Fin' para cerrar la tarea '${name}'.`, {
          line: current.number,
        })
      }
      functions.push({
        name,
        parameters,
        body: body.instructions,
        line: current.number,
      })
      index = body.nextIndex + 1
      continue
    }

    if (/^(?:devuelve|retorna|entrega)(?:\s+|$)/.test(normalized)) {
      if (!context.inFunction) {
        throw new IsmaError(
          '"Devuelve" solo se puede usar dentro de una tarea.',
          { line: current.number },
        )
      }
      const valueSource = rawTrimmed.replace(
        /^(?:devuelve|retorna|entrega)\s*/i,
        '',
      )
      if (!valueSource)
        throw new IsmaError('Falta indicar qué valor debe devolver la tarea.', {
          line: current.number,
        })
      instructions.push({
        kind: 'return',
        value: parseExpression(valueSource, current.number),
        line: current.number,
      })
      index++
      continue
    }

    const childContext = {
      allowFunctions: false,
      inFunction: context.inFunction,
    }

    let namedRangeMatch = headerNormalized.match(
      /^para (.+?) desde (.+?) hasta (.+)$/,
    )
    let rangeMatch = namedRangeMatch
      ? [
          namedRangeMatch[0],
          namedRangeMatch[2],
          namedRangeMatch[3],
          namedRangeMatch[1],
        ]
      : (headerNormalized.match(/^cuenta del (.+?) al (.+?)(?: como (.+))?$/) ??
        headerNormalized.match(/^desde (.+?) hasta (.+?)(?: como (.+))?$/))
    if (rangeMatch) {
      const from = parseExpression(rangeMatch[1], current.number)
      const to = parseExpression(rangeMatch[2], current.number)
      let itemName = normalizeMemoryName(rangeMatch[3] ?? 'numero')
      const body = parseSequence(lines, index + 1, childContext)
      if (body.terminator !== 'fin') {
        throw new IsmaError('Falta "Fin" para cerrar el conteo.', {
          line: current.number,
        })
      }
      instructions.push({
        kind: 'range-loop',
        from,
        to,
        itemName,
        body: body.instructions,
        line: current.number,
      })
      index = body.nextIndex + 1
      continue
    }

    const forEachMatch =
      headerOriginal.match(/^(?:para|por)\s+cada\s+(.+?)\s+(?:de|en)\s+(.+)$/i) ??
      headerOriginal.match(/^recorre\s+(.+?)\s+como\s+(.+)$/i)
    if (forEachMatch) {
      let isRecorre = headerNormalized.startsWith('recorre ')
      const itemName = normalizeMemoryName(
        isRecorre ? forEachMatch[2] : forEachMatch[1],
      )
      const source = parseExpression(isRecorre ? forEachMatch[1] : forEachMatch[2], current.number, true, false)
      const body = parseSequence(lines, index + 1, childContext)
      if (body.terminator !== 'fin') {
        throw new IsmaError(
          'Falta "Fin" para cerrar el recorrido de la lista.',
          { line: current.number },
        )
      }
      instructions.push({
        kind: 'for-each',
        source,
        itemName,
        body: body.instructions,
        line: current.number,
      })
      index = body.nextIndex + 1
      continue
    }

    const blockRepeat =
      headerNormalized.match(/^repite (.+) (?:vez|veces)$/) ??
      headerNormalized.match(/^haz(?: esto|lo)? (.+) (?:vez|veces)$/)
    if (blockRepeat) {
      const times = parseExpression(blockRepeat[1], current.number)
      validateStaticRepeat(times, current.number)
      const body = parseSequence(lines, index + 1, childContext)
      if (body.terminator !== 'fin') {
        throw new IsmaError('Falta "Fin" para cerrar la repetición.', {
          line: current.number,
        })
      }
      instructions.push({
        kind: 'repeat',
        times,
        body: body.instructions,
        line: current.number,
      })
      index = body.nextIndex + 1
      continue
    }

    if (/^mientras\s+.+/.test(headerNormalized)) {
      const conditionSource = headerOriginal.replace(/^mientras\s+/i, '').trim()
      const condition = parseCondition(conditionSource, current.number)
      const body = parseSequence(lines, index + 1, childContext)
      if (body.terminator !== 'fin') {
        throw new IsmaError('Falta "Fin" para cerrar el bucle "Mientras".', {
          line: current.number,
        })
      }
      instructions.push({
        kind: 'while',
        condition,
        body: body.instructions,
        line: current.number,
      })
      index = body.nextIndex + 1
      continue
    }

    if (
      /^(?:si|cuando) .+/.test(headerNormalized) &&
      !headerNormalized.includes(',') &&
      !headerNormalized.includes(' entonces ')
    ) {
      const keywordLen = headerNormalized.startsWith('cuando ') ? 6 : 2
      let condition = parseCondition(
        headerOriginal.slice(keywordLen).trim(),
        current.number,
      )
      const truthy = parseSequence(lines, index + 1, childContext)
      let otherwise: Instruction[] = []
      let end = truthy
      if (truthy.terminator === 'si-no') {
        end = parseSequence(lines, truthy.nextIndex + 1, childContext)
        otherwise = end.instructions
      }
      if (end.terminator !== 'fin') {
        throw new IsmaError('Falta "Fin" para cerrar la condición.', {
          line: current.number,
        })
      }
      instructions.push({
        kind: 'condition',
        condition,
        body: truthy.instructions,
        otherwise,
        line: current.number,
      })
      index = end.nextIndex + 1
      continue
    }

    instructions.push(parseInstruction(current.source, current.number))
    index++
  }
  return { instructions, functions, nextIndex: index }
}

function validateCondition(
  condition: ConditionNode,
  line: number,
  validateExpression: (expr: Expression, line: number) => void,
): void {
  if (condition.kind === 'compare') {
    validateExpression(condition.left, line)
    validateExpression(condition.right, line)
  } else if (condition.kind === 'between') {
    validateExpression(condition.value, line)
    validateExpression(condition.min, line)
    validateExpression(condition.max, line)
  } else if (condition.kind === 'truthy') {
    validateExpression(condition.value, line)
  } else {
    validateCondition(condition.left, line, validateExpression)
    validateCondition(condition.right, line, validateExpression)
  }
}
function validateCalls(
  instructions: Instruction[],
  functions: ReadonlyMap<string, IsmaFunction>,
): void {
  const validateCall = (
    name: string,
    argumentsList: Expression[],
    line: number,
  ): void => {
    let target = functions.get(name)
    if (!target) {
      const suggestion = findClosestMatch(name, functions.keys())
      throw new IsmaError(`No existe la tarea '${name}'.`, {
        line,
        ...(suggestion ? { hint: `¿Quisiste decir '${suggestion}'?` } : {}),
      })
    }
    if (argumentsList.length !== target.parameters.length) {
      throw new IsmaError(
        `La tarea '${name}' necesita ${target.parameters.length} argumento${target.parameters.length === 1 ? '' : 's'}, pero recibió ${argumentsList.length}.`,
        { line },
      )
    }
    argumentsList.forEach((argument) => validateExpression(argument, line))
  }

  const validateExpression = (expression: Expression, line: number): void => {
    if (expression.kind === 'call') {
      validateCall(expression.name, expression.arguments, line)
      return
    }
    if (expression.kind === 'list')
      expression.items.forEach((item) => validateExpression(item, line))
    else if (expression.kind === 'object')
      expression.fields.forEach((field) => {
        if ('key' in field) validateExpression(field.key, line)
        validateExpression(field.value, line)
      })
    else if (expression.kind === 'count')
      validateExpression(expression.value, line)
    else if (expression.kind === 'keys')
      validateExpression(expression.source, line)
    else if (expression.kind === 'index') {
      validateExpression(expression.source, line)
      if (typeof expression.position !== 'string')
        validateExpression(expression.position, line)
    } else if (expression.kind === 'field')
      validateExpression(expression.source, line)
    else if (expression.kind === 'calculation') {
      validateExpression(expression.left, line)
      validateExpression(expression.right, line)
    } else if (expression.kind === 'random-number') {
      validateExpression(expression.min, line)
      validateExpression(expression.max, line)
    } else if (expression.kind === 'random-item')
      validateExpression(expression.source, line)
    else if (expression.kind === 'transform')
      validateExpression(expression.value, line)
    else if (expression.kind === 'to-json' || expression.kind === 'from-json')
      validateExpression(expression.value, line)
  }

  for (const instruction of instructions) {
    if (instruction.kind === 'call')
      validateCall(instruction.name, instruction.arguments, instruction.line)
    else if (
      instruction.kind === 'store' ||
      instruction.kind === 'add-field' ||
      instruction.kind === 'set-field' ||
      instruction.kind === 'append' ||
      instruction.kind === 'remove' ||
      instruction.kind === 'return' ||
      instruction.kind === 'file-write' ||
      instruction.kind === 'table-insert'
    ) {
      validateExpression(instruction.value, instruction.line)
    } else if (instruction.kind === 'set-index') {
      validateExpression(instruction.position, instruction.line)
      validateExpression(instruction.value, instruction.line)
    } else if (instruction.kind === 'change')
      validateExpression(instruction.value, instruction.line)
    else if (instruction.kind === 'table-query') {
      if (instruction.value)
        validateExpression(instruction.value, instruction.line)
    } else if (instruction.kind === 'chart-create') {
      instruction.items.forEach((item) =>
        validateExpression(item.value, instruction.line),
      )
    } else if (instruction.kind === 'repeat') {
      validateExpression(instruction.times, instruction.line)
      validateCalls(instruction.body, functions)
    } else if (instruction.kind === 'while') {
      validateCondition(
        instruction.condition,
        instruction.line,
        validateExpression,
      )
      validateCalls(instruction.body, functions)
    } else if (instruction.kind === 'for-each') {
      validateExpression(instruction.source, instruction.line)
      validateCalls(instruction.body, functions)
    } else if (instruction.kind === 'range-loop') {
      validateExpression(instruction.from, instruction.line)
      validateExpression(instruction.to, instruction.line)
      validateCalls(instruction.body, functions)
    } else if (instruction.kind === 'condition') {
      validateCondition(
        instruction.condition,
        instruction.line,
        validateExpression,
      )
      validateCalls(instruction.body, functions)
      validateCalls(instruction.otherwise, functions)
    } else if (instruction.kind === 'match') {
      validateExpression(instruction.subject, instruction.line)
      for (const c of instruction.cases) {
        if (c.pattern.kind === 'value' || c.pattern.kind === 'compare')
          validateExpression(c.pattern.value, c.line)
        else if (c.pattern.kind === 'range') {
          validateExpression(c.pattern.min, c.line)
          validateExpression(c.pattern.max, c.line)
        }
        validateCalls(c.body, functions)
      }
    } else if (
      instruction.kind === 'invariant' ||
      instruction.kind === 'assert'
    ) {
      validateCondition(
        instruction.condition,
        instruction.line,
        validateExpression,
      )
    } else if (instruction.kind === 'try-catch') {
      validateCalls(instruction.body, functions)
      validateCalls(instruction.handler, functions)
    } else if (instruction.kind === 'throw-error') {
      validateExpression(instruction.message, instruction.line)
    } else if (instruction.kind === 'test-block') {
      validateCalls(instruction.body, functions)
    } else if (instruction.kind === 'schema-define') {
      for (const field of instruction.fields) {
        if (field.constraint) validateExpression(field.constraint.value, instruction.line)
        for (const constraint of field.additionalConstraints ?? []) validateExpression(constraint.value, instruction.line)
      }
    } else if (instruction.kind === 'schema-validate') {
      validateExpression(instruction.target, instruction.line)
    } else if (instruction.kind === 'pipeline') {
      validateExpression(instruction.source, instruction.line)
      for (const step of instruction.steps) {
        if (step.kind === 'filter')
          validateCondition(
            step.condition,
            instruction.line,
            validateExpression,
          )
        else if (step.kind === 'take' || step.kind === 'skip')
          validateExpression(step.count, instruction.line)
      }
    } else if (instruction.kind === 'event-listen') {
      validateCalls(instruction.body, functions)
    } else if (instruction.kind === 'event-emit') {
      if (instruction.payload)
        validateExpression(instruction.payload, instruction.line)
    } else if (instruction.kind === 'timer') {
      validateExpression(instruction.intervalSeconds, instruction.line)
      validateExpression(instruction.count, instruction.line)
      validateCalls(instruction.body, functions)
    }
  }
}

const PARSE_CACHE_LIMIT = 256
// el cache también tiene tope de caracteres retenidos; contamos unidades utf-16.
const PARSE_CACHE_SOURCE_BYTES = 2_000_000
const parseCache = new Map<string, Program>()
let parseCacheSourceBytes = 0

export function parseProgram(source: string, knownFunctions?: ReadonlyMap<string, IsmaFunction>): Program {
  const cached = knownFunctions ? undefined : parseCache.get(source)
  if (cached) {
    parseCache.delete(source)
    parseCache.set(source, cached)
    return structuredClone(cached)
  }

  const lines = source
    .split(/\r?\n/)
    .map((line, index) => ({ source: line.trim(), number: index + 1 }))
  currentBlockDepth = 0
  const result = parseSequence(lines, 0, {
    allowFunctions: true,
    inFunction: false,
  })
  if (result.terminator === 'fin') {
    throw new IsmaError('Hay un "Fin" sin un bloque abierto.', {
      line: lines[result.nextIndex].number,
    })
  }
  if (result.terminator === 'si-no') {
    throw new IsmaError('Hay un "Si no" sin una condición abierta.', {
      line: lines[result.nextIndex].number,
    })
  }
  if (result.terminator === 'si-falla') {
    throw new IsmaError('Hay un "Si falla" sin un bloque "Intenta" abierto.', {
      line: lines[result.nextIndex].number,
    })
  }

  const functions = new Map(knownFunctions)
  const declaredHere = new Set<string>()
  for (const definition of result.functions) {
    if (declaredHere.has(definition.name)) {
      throw new IsmaError(
        `La tarea '${definition.name}' está definida más de una vez.`,
        { line: definition.line },
      )
    }
    declaredHere.add(definition.name)
    functions.set(definition.name, definition)
  }
  validateCalls(result.instructions, functions)
  for (const definition of result.functions)
    validateCalls(definition.body, functions)
  const program: Program = {
    instructions: result.instructions,
    functions: result.functions,
  }
  if (!knownFunctions && source.length * 2 <= PARSE_CACHE_SOURCE_BYTES) {
    const bytes = source.length * 2
    while (parseCache.size >= PARSE_CACHE_LIMIT || parseCacheSourceBytes + bytes > PARSE_CACHE_SOURCE_BYTES) {
      const oldest = parseCache.keys().next().value as string
      parseCache.delete(oldest)
      parseCacheSourceBytes -= oldest.length * 2
    }
    parseCache.set(source, program)
    parseCacheSourceBytes += bytes
    return structuredClone(program)
  }
  return program
}
