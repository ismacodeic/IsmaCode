import { findClosestMatch, IsmaError } from './errors.js'
import { executeProgramJit } from './jit.js'
import {
  calculate,
  cloneRecord,
  DEFAULT_MAX_STEPS,
  MAX_LIST_ITEMS,
  MAX_OBJECT_FIELDS,
  MAX_OUTPUT_CHARS,
  MAX_OUTPUT_LINES,
  MAX_TRACE_EVENTS,
  MAX_WHILE_ITERATIONS,
  parseJson,
  readField,
  valuesEqual,
} from './shared.js'
import {
  displayValue,
  isForbiddenKey,
  normalizeMemoryName,
  normalizeText,
} from './text.js'
import type {
  ComparisonOperator,
  ConditionNode,
  ExecutionResult,
  Expression,
  Instruction,
  IsmaArtifact,
  IsmaFileSystem,
  IsmaRecord,
  IsmaValue,
  Program,
  SchemaFieldSpec,
  TestCaseResult,
  TraceEvent,
  TraceMemoryChange,
  WebComponentDef,
  WebElementSpec,
  WebPageArtifact,
} from './types.js'

// motor interprete por AST (el original q hice antes de meter el jit)

export interface RuntimeOptions {
  write?: (text: string) => void
  initialMemory?: ReadonlyMap<string, IsmaValue>
  files?: IsmaFileSystem
  trace?: (event: TraceEvent) => void
  maxSteps?: number
  maxTimeMs?: number
  engine?: 'auto' | 'jit' | 'interpreter'
}

class IsmaSandboxError extends IsmaError {}

function missingMemoryError(
  name: string,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
  defaultHint?: string,
): IsmaError {
  const sug = findClosestMatch(name, memory.keys())
  const hint = sug
    ? `¿Quisiste decir '${sug}' en lugar de '${name}'?`
    : (defaultHint ??
      `Antes de usarlo, escribe '${name} es ...' o 'Guarda ${name} como ...'.`)
  return new IsmaError(`Todavía no has guardado '${name}'.`, { line, hint })
}
function fileFailure(
  action: 'leer' | 'escribir',
  filePath: string,
  error: unknown,
  line: number,
): IsmaError {
  let extra = ''
  if (error instanceof Error && /^(?:la|el)\s/.test(error.message)) {
    extra = ': ' + error.message
  }
  return new IsmaError(`No puedo ${action} el archivo '${filePath}'${extra}.`, {
    line,
    hint: 'Comprueba la ruta y recuerda que los archivos deben estar dentro del proyecto.',
  })
}
function readExpression(
  expression: Expression,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
  callFunction: (
    name: string,
    argumentsList: IsmaValue[],
    line: number,
    requireResult: boolean,
  ) => IsmaValue | undefined,
): IsmaValue {
  if (expression.kind === 'literal') return expression.value
  if (expression.kind === 'maybe-memory') {
    if (memory.has(expression.name))
      return memory.get(expression.name) as IsmaValue
    return expression.raw
  }
  if (expression.kind === 'call') {
    const argumentsList = expression.arguments.map((argument) =>
      readExpression(argument, memory, line, callFunction),
    )
    return callFunction(expression.name, argumentsList, line, true) as IsmaValue
  }
  if (expression.kind === 'random-number') {
    let min = readExpression(expression.min, memory, line, callFunction)
    const max = readExpression(expression.max, memory, line, callFunction)
    if (typeof min !== 'number' || typeof max !== 'number') {
      throw new IsmaError(
        'Para elegir un número al azar necesito dos números.',
        { line },
      )
    }
    const low = Math.ceil(Math.min(min, max))
    const high = Math.floor(Math.max(min, max))
    return Math.floor(Math.random() * (high - low + 1)) + low
  }
  if (expression.kind === 'random-item') {
    const source = readExpression(expression.source, memory, line, callFunction)
    if (!Array.isArray(source))
      throw new IsmaError(
        'Solo puedo elegir al azar un elemento de una lista.',
        { line },
      )
    if (source.length === 0)
      throw new IsmaError(
        'La lista está vacía y no puedo elegir un elemento al azar.',
        { line },
      )
    return source[Math.floor(Math.random() * source.length)]
  }
  if (expression.kind === 'transform') {
    const value = readExpression(expression.value, memory, line, callFunction)
    if (expression.operation === 'mayusculas')
      return displayValue(value).toLocaleUpperCase('es')
    if (expression.operation === 'minusculas')
      return displayValue(value).toLocaleLowerCase('es')
    if (expression.operation === 'redondear') {
      if (typeof value !== 'number')
        throw new IsmaError('Solo puedo redondear números.', { line })
      return Math.round(value)
    }
    if (typeof value === 'string') return value.length
    if (Array.isArray(value)) return value.length
    if (value !== null && typeof value === 'object')
      return Object.keys(value).length
    return displayValue(value).length
  }
  if (expression.kind === 'to-json') {
    const value = readExpression(expression.value, memory, line, callFunction)
    return JSON.stringify(value)
  }
  if (expression.kind === 'from-json') {
    const value = readExpression(expression.value, memory, line, callFunction)
    if (typeof value !== 'string') {
      throw new IsmaError('Para leer JSON necesito un texto.', { line })
    }
    return parseJson(value, line)
  }
  if (expression.kind === 'list')
    return expression.items.map((item) =>
      readExpression(item, memory, line, callFunction),
    )
  if (expression.kind === 'object') {
    const value: Record<string, IsmaValue> = Object.create(null) as Record<
      string,
      IsmaValue
    >
    for (const field of expression.fields)
      value[field.name] = readExpression(
        field.value,
        memory,
        line,
        callFunction,
      )
    return value
  }
  if (expression.kind === 'count') {
    const value = readExpression(expression.value, memory, line, callFunction)
    if (expression.target === 'object') {
      if (value === null || Array.isArray(value) || typeof value !== 'object') {
        throw new IsmaError('Solo puedo contar los campos de un objeto.', {
          line,
        })
      }
      return Object.keys(value).length
    }
    if (!Array.isArray(value))
      throw new IsmaError('Solo puedo contar los elementos de una lista.', {
        line,
      })
    return value.length
  }
  if (expression.kind === 'keys') {
    const value = readExpression(expression.source, memory, line, callFunction)
    if (value === null || Array.isArray(value) || typeof value !== 'object') {
      throw new IsmaError('Solo puedo obtener los campos de un objeto.', {
        line,
      })
    }
    return Object.keys(value)
  }
  if (expression.kind === 'index') {
    const source = readExpression(expression.source, memory, line, callFunction)
    if (!Array.isArray(source)) {
      throw new IsmaError(
        'Solo puedo obtener un elemento por posición de una lista.',
        { line },
      )
    }
    if (source.length === 0) {
      throw new IsmaError(
        'La lista está vacía y no tiene elementos para leer.',
        { line },
      )
    }
    if (expression.position === 'first') return source[0]
    if (expression.position === 'last') return source[source.length - 1]
    const rawIndex = readExpression(
      expression.position,
      memory,
      line,
      callFunction,
    )
    if (
      typeof rawIndex !== 'number' ||
      !Number.isInteger(rawIndex) ||
      rawIndex < 1
    ) {
      throw new IsmaError(
        'La posición de un elemento debe ser un número entero a partir de 1.',
        { line },
      )
    }
    if (rawIndex > source.length) {
      throw new IsmaError(
        `La lista solo tiene ${source.length} ${source.length === 1 ? 'elemento' : 'elementos'}; no existe la posición ${rawIndex}.`,
        { line },
      )
    }
    return source[rawIndex - 1]
  }
  if (expression.kind === 'field') {
    return readField(
      readExpression(expression.source, memory, line, callFunction),
      expression.field,
      line,
    )
  }
  if (expression.kind === 'calculation') {
    const left = readExpression(expression.left, memory, line, callFunction)
    let right = readExpression(expression.right, memory, line, callFunction)
    return calculate(left, expression.operator, right, line)
  }
  if (!memory.has(expression.name)) {
    throw missingMemoryError(expression.name, memory, line)
  }
  return memory.get(expression.name) as IsmaValue
}
function compare(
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
    if (typeof left !== 'string' || typeof right !== 'string') {
      throw new IsmaError(
        'Para comprobar cómo empieza o termina un texto necesito dos textos.',
        { line },
      )
    }
    const a = normalizeText(left)
    const b = normalizeText(right)
    return operator === 'empieza-por' ? a.startsWith(b) : a.endsWith(b)
  }
  if (operator === 'tiene-campo' || operator === 'no-tiene-campo') {
    if (left === null || Array.isArray(left) || typeof left !== 'object') {
      throw new IsmaError('Solo un objeto puede tener campos.', { line })
    }
    if (typeof right !== 'string') {
      throw new IsmaError('El nombre del campo debe ser un texto.', { line })
    }
    let target = normalizeText(right)
    const hasField = Object.keys(left).some(
      (key) => normalizeText(key) === target,
    )
    return operator === 'tiene-campo' ? hasField : !hasField
  }
  if (operator === 'contiene' || operator === 'no-contiene') {
    if (Array.isArray(left)) {
      const contains = left.some((value) => valuesEqual(value, right))
      return operator === 'contiene' ? contains : !contains
    }
    if (typeof left === 'string') {
      if (typeof right !== 'string') {
        throw new IsmaError(
          'Para comprobar si un texto contiene otro necesito texto.',
          { line },
        )
      }
      const contains = normalizeText(left).includes(normalizeText(right))
      return operator === 'contiene' ? contains : !contains
    }
    throw new IsmaError(
      'Solo una lista o un texto pueden contener elementos.',
      { line },
    )
  }
  if (['mayor', 'menor', 'mayor-o-igual', 'menor-o-igual'].includes(operator)) {
    if (typeof left !== 'number' || typeof right !== 'number') {
      throw new IsmaError('Para comparar tamaños necesito dos números.', {
        line,
      })
    }
    if (operator === 'mayor') return left > right
    if (operator === 'menor') return left < right
    if (operator === 'mayor-o-igual') return left >= right
    return left <= right
  }
  const equal = valuesEqual(left, right)
  return operator === 'igual' ? equal : !equal
}
function resolveBracedToken(
  token: string,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
  strict = true,
): string | null {
  let trimmed = token.trim()
  const dotMatch = trimmed.match(/^([^.]+)\.([^.]+)$/)
  if (dotMatch) {
    const objName = normalizeMemoryName(dotMatch[1])
    if (!memory.has(objName)) {
      if (!strict) return null
      throw new IsmaError(`Todavía no has guardado '${objName}'.`, { line })
    }
    return displayValue(
      readField(memory.get(objName) as IsmaValue, dotMatch[2].trim(), line),
    )
  }
  const fieldMatch = normalizeText(trimmed).match(/^el campo (.+) de (.+)$/)
  if (fieldMatch) {
    let name = normalizeMemoryName(fieldMatch[2])
    if (!memory.has(name)) {
      if (!strict) return null
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    }
    return displayValue(
      readField(memory.get(name) as IsmaValue, fieldMatch[1], line),
    )
  }
  const exact = normalizeMemoryName(trimmed)
  if (memory.has(exact)) return displayValue(memory.get(exact) as IsmaValue)
  if (!strict) return null
  throw new IsmaError(`Todavía no has guardado '${exact}'.`, { line })
}
function interpolateBraces(
  text: string,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
  strict = true,
): string {
  if (!text.includes('{')) return text
  return text.replace(/\{([^{}]+)\}/g, (full, inner: string) => {
    const resolved = resolveBracedToken(inner, memory, line, strict)
    return resolved === null ? full : resolved
  })
}
function interpolateWebElement(
  element: WebElementSpec,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
  reactiveVars: ReadonlySet<string> = new Set(),
): WebElementSpec {
  const resolve = (text: string) =>
    text.replace(/\{([^{}]+)\}/g, (full, inner: string) => {
      const key = normalizeMemoryName(inner.trim())
      if (reactiveVars.has(key)) return full
      const resolved = resolveBracedToken(inner, memory, line, false)
      return resolved === null ? full : resolved
    })
  if (element.kind === 'hero') {
    return {
      ...element,
      title: resolve(element.title),
      ...(element.subtitle ? { subtitle: resolve(element.subtitle) } : {}),
    }
  }
  if (element.kind === 'heading' || element.kind === 'text') {
    return { ...element, text: resolve(element.text) }
  }
  if (element.kind === 'card') {
    return {
      ...element,
      title: resolve(element.title),
      text: resolve(element.text),
      ...(element.badge ? { badge: resolve(element.badge) } : {}),
    }
  }
  if (element.kind === 'stat') {
    return {
      ...element,
      label: resolve(element.label),
      value: resolve(element.value),
    }
  }
  if (element.kind === 'list') {
    return { ...element, items: element.items.map(resolve) }
  }
  if (element.kind === 'button' && element.action.kind === 'message') {
    return {
      ...element,
      label: resolve(element.label),
      action: { kind: 'message', text: resolve(element.action.text) },
    }
  }
  if (element.kind === 'button') {
    return { ...element, label: resolve(element.label) }
  }
  return element
}

function expandWebElements(
  elements: WebElementSpec[],
  components: ReadonlyMap<string, WebComponentDef>,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
  reactiveVars: ReadonlySet<string>,
  depth = 0,
): WebElementSpec[] {
  if (depth > 20) {
    throw new IsmaError('Demasiados componentes web anidados.', { line })
  }
  const expanded: WebElementSpec[] = []
  for (const el of elements) {
    if (el.kind === 'component-use') {
      const def = components.get(el.name)
      if (!def) {
        const suggestion = findClosestMatch(el.name, components.keys())
        throw new IsmaError(`No existe el componente '${el.name}'.`, {
          line,
          ...(suggestion ? { hint: `¿Quisiste decir '${suggestion}'?` } : {}),
        })
      }
      let localMemory = new Map(memory)
      def.parameters.forEach((param, idx) => {
        const rawArg = el.arguments[idx] ?? ''
        const resolvedArg = interpolateBraces(rawArg, memory, line, false)
        let numVal = /^-?\d+(?:[.,]\d+)?$/.test(resolvedArg)
          ? Number(resolvedArg.replace(',', '.'))
          : resolvedArg
        localMemory.set(param, numVal)
      })
      expanded.push(
        ...expandWebElements(
          def.elements,
          components,
          localMemory,
          line,
          reactiveVars,
          depth + 1,
        ),
      )
    } else {
      expanded.push(interpolateWebElement(el, memory, line, reactiveVars))
    }
  }
  return expanded
}

function collectReactiveVars(elements: WebElementSpec[]): Set<string> {
  const reactive = new Set<string>()
  for (const el of elements) {
    if (el.kind === 'button' && el.action.kind === 'mutate') {
      reactive.add(el.action.target)
    } else if (el.kind === 'input') {
      reactive.add(el.name)
    }
  }
  return reactive
}

function buildInitialWebState(
  memory: ReadonlyMap<string, IsmaValue>,
): Record<string, string | number | boolean> {
  const state: Record<string, string | number | boolean> = {}
  for (const [key, val] of memory.entries()) {
    if (
      typeof val === 'string' ||
      typeof val === 'number' ||
      typeof val === 'boolean'
    ) {
      state[key] = val
    }
  }
  return state
}
function renderText(
  text: string,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
): string {
  const unquoted =
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith('“') && text.endsWith('”'))
      ? text.slice(1, -1)
      : text

  if (unquoted.includes('{')) {
    return interpolateBraces(unquoted, memory, line, true)
  }

  const exactName = normalizeMemoryName(unquoted)
  if (memory.has(exactName))
    return displayValue(memory.get(exactName) as IsmaValue)

  const fieldMatch = normalizeText(unquoted).match(/^el campo (.+) de (.+)$/)
  if (fieldMatch) {
    const name = normalizeMemoryName(fieldMatch[2])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    return displayValue(
      readField(memory.get(name) as IsmaValue, fieldMatch[1], line),
    )
  }

  const keysMatch = normalizeText(unquoted).match(/^los campos de (.+)$/)
  if (keysMatch) {
    let name = normalizeMemoryName(keysMatch[1])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    const value = memory.get(name) as IsmaValue
    if (value === null || Array.isArray(value) || typeof value !== 'object') {
      throw new IsmaError(`'${name}' no es un objeto con campos.`, { line })
    }
    return displayValue(Object.keys(value))
  }

  const fieldCountMatch = normalizeText(unquoted).match(
    /^(?:cuant(?:os|as) campos hay en|(?:la |el )?(?:cantidad|numero) de campos (?:de|en)) (.+)$/,
  )
  if (fieldCountMatch) {
    const name = normalizeMemoryName(fieldCountMatch[1])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    const value = memory.get(name) as IsmaValue
    if (value === null || Array.isArray(value) || typeof value !== 'object') {
      throw new IsmaError(`'${name}' no es un objeto con campos.`, { line })
    }
    return String(Object.keys(value).length)
  }

  const firstItemMatch = normalizeText(unquoted).match(
    /^(?:el )?primer(?:o)?(?: elemento)? de (.+)$/,
  )
  if (firstItemMatch) {
    const name = normalizeMemoryName(firstItemMatch[1])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    let value = memory.get(name) as IsmaValue
    if (!Array.isArray(value))
      throw new IsmaError(`'${name}' no es una lista.`, { line })
    if (value.length === 0)
      throw new IsmaError(
        'La lista está vacía y no tiene elementos para leer.',
        { line },
      )
    return displayValue(value[0])
  }

  const lastItemMatch = normalizeText(unquoted).match(
    /^(?:el )?ultimo(?: elemento)? de (.+)$/,
  )
  if (lastItemMatch) {
    const name = normalizeMemoryName(lastItemMatch[1])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    const value = memory.get(name) as IsmaValue
    if (!Array.isArray(value))
      throw new IsmaError(`'${name}' no es una lista.`, { line })
    if (value.length === 0)
      throw new IsmaError(
        'La lista está vacía y no tiene elementos para leer.',
        { line },
      )
    return displayValue(value[value.length - 1])
  }

  let indexItemMatch = normalizeText(unquoted).match(
    /^el elemento (.+?) de (.+)$/,
  )
  if (indexItemMatch) {
    const positionSource = indexItemMatch[1].trim()
    const name = normalizeMemoryName(indexItemMatch[2])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    let value = memory.get(name) as IsmaValue
    if (!Array.isArray(value))
      throw new IsmaError(`'${name}' no es una lista.`, { line })
    if (value.length === 0)
      throw new IsmaError(
        'La lista está vacía y no tiene elementos para leer.',
        { line },
      )
    let rawIndex: IsmaValue
    if (/^-?\d+(?:[.,]\d+)?$/.test(positionSource)) {
      rawIndex = Number(positionSource.replace(',', '.'))
    } else {
      let explicitRef = positionSource.match(
        /^(?:el valor de|lo guardado como) (.+)$/,
      )
      const positionName = normalizeMemoryName(
        explicitRef ? explicitRef[1] : positionSource,
      )
      if (!memory.has(positionName))
        throw new IsmaError(`Todavía no has guardado '${positionName}'.`, {
          line,
        })
      rawIndex = memory.get(positionName) as IsmaValue
    }
    if (
      typeof rawIndex !== 'number' ||
      !Number.isInteger(rawIndex) ||
      rawIndex < 1
    ) {
      throw new IsmaError(
        'La posición de un elemento debe ser un número entero a partir de 1.',
        { line },
      )
    }
    if (rawIndex > value.length) {
      throw new IsmaError(
        `La lista solo tiene ${value.length} ${value.length === 1 ? 'elemento' : 'elementos'}; no existe la posición ${rawIndex}.`,
        { line },
      )
    }
    return displayValue(value[rawIndex - 1])
  }

  const countMatch = normalizeText(unquoted).match(
    /^(?:cuant(?:os|as) (?:elementos|cosas) hay en|(?:la |el )?(?:cantidad|numero) de elementos? (?:de|en)) (.+)$/,
  )
  if (countMatch) {
    const name = normalizeMemoryName(countMatch[1])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    const value = memory.get(name) as IsmaValue
    if (!Array.isArray(value))
      throw new IsmaError(`'${name}' no es una lista.`, { line })
    return String(value.length)
  }

  const marker = /(?:lo que guardaste como|el valor de)\s+([\p{L}\p{N}_ -]+)$/iu
  const match = unquoted.match(marker)
  if (!match) return unquoted
  let name = normalizeMemoryName(match[1])
  if (!memory.has(name))
    throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
  return `${unquoted.slice(0, match.index)}${displayValue(memory.get(name) as IsmaValue)}`.trimEnd()
}

export function executeProgram(
  program: Program,
  options: RuntimeOptions = {},
): ExecutionResult {
  if (!options.trace && options.engine !== 'interpreter') {
    const jitResult = executeProgramJit(program, options)
    if (jitResult) return jitResult
  }

  const memory = new Map<string, IsmaValue>(options.initialMemory)
  const hasTrace = Boolean(options.trace)
  let outputChars = 0
  const constants = new Set<string>()
  const invariants: Array<{
    condition: ConditionNode
    description: string
    line: number
  }> = []
  let schemas = new Map<string, SchemaFieldSpec[]>()
  const webComponents = new Map<string, WebComponentDef>()
  const eventListeners = new Map<
    string,
    Array<{ payloadName?: string; body: Instruction[] }>
  >()
  const tests: TestCaseResult[] = []
  const functions = new Map(
    program.functions.map((definition) => [definition.name, definition]),
  )
  const tables = new Map<string, IsmaRecord[]>()
  const artifacts: IsmaArtifact[] = []
  let activeWebPage: WebPageArtifact | null = null
  const output: string[] = []
  const write = options.write ?? (() => undefined)
  let callDepth = 0
  let traceCount = 0
  let traceStopped = false
  let stepsExecuted = 0
  let maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS
  const startTime = Date.now()
  const maxTimeMs = options.maxTimeMs

  const guardConstant = (name: string, line: number): void => {
    if (constants.has(name)) {
      throw new IsmaError(`No puedes modificar la constante '${name}'.`, {
        line,
        hint: 'Las constantes mantienen su valor inicial. Si necesitas cambiarlo, guárdalo sin la palabra "constante".',
      })
    }
  }

  const checkInvariants = (line: number): void => {
    for (const inv of invariants) {
      if (!evaluateCondition(inv.condition, line)) {
        throw new IsmaError(`Se rompió la garantía '${inv.description}'.`, {
          line,
          hint: `Esta regla se definió en la línea ${inv.line} con 'Asegura que ${inv.description}'.`,
        })
      }
    }
  }

  const emitTrace = (event: TraceEvent): void => {
    if (!options.trace || traceStopped) return
    if (traceCount >= MAX_TRACE_EVENTS) {
      traceStopped = true
      options.trace({ kind: 'trace-limit', limit: MAX_TRACE_EVENTS })
      return
    }
    traceCount += 1
    options.trace(event)
  }

  const memoryChanges = (
    before: ReadonlyMap<string, IsmaValue>,
  ): TraceMemoryChange[] => {
    let names = new Set([...before.keys(), ...memory.keys()])
    const changes: TraceMemoryChange[] = []
    for (const name of names) {
      let existedBefore = before.has(name)
      let existsAfter = memory.has(name)
      const valueBefore = before.get(name)
      const valueAfter = memory.get(name)
      if (
        existedBefore === existsAfter &&
        (!existedBefore ||
          valuesEqual(valueBefore as IsmaValue, valueAfter as IsmaValue))
      )
        continue
      changes.push({
        name,
        existedBefore,
        valueBefore,
        existsAfter,
        valueAfter,
      })
    }
    return changes
  }

  let executeMany = (instructions: Instruction[]): IsmaValue | undefined => {
    for (const instruction of instructions) {
      const result = execute(instruction)
      if (result !== undefined) return result
    }
    return undefined
  }

  const callFunction = (
    name: string,
    argumentsList: IsmaValue[],
    line: number,
    requireResult: boolean,
  ): IsmaValue | undefined => {
    let definition = functions.get(name)
    if (!definition)
      throw new IsmaError(`No existe la tarea '${name}'.`, { line })
    if (callDepth >= 100) {
      throw new IsmaError(
        'Se alcanzó el límite seguro de 100 llamadas de tareas anidadas.',
        { line },
      )
    }

    let localNames = new Set<string>(definition.parameters)
    const collectFnStores = (list: Instruction[]): void => {
      for (const item of list) {
        if (item.kind === 'store' && !memory.has(item.name))
          localNames.add(item.name)
        else if (item.kind === 'condition') {
          collectFnStores(item.body)
          collectFnStores(item.otherwise)
        } else if (
          item.kind === 'repeat' ||
          item.kind === 'while' ||
          item.kind === 'for-each' ||
          item.kind === 'range-loop'
        ) {
          collectFnStores(item.body)
        }
      }
    }
    if (callDepth === 0) {
    } else {
      collectFnStores(definition.body)
    }
    // guardamos las variables tocadas en este frame para restaurarlas al salir
    let frameSavedNames = new Set<string>(definition.parameters)
    let addAllStores = (list: Instruction[]): void => {
      for (const item of list) {
        if (item.kind === 'store') frameSavedNames.add(item.name)
        else if (item.kind === 'condition') {
          addAllStores(item.body)
          addAllStores(item.otherwise)
        } else if (
          item.kind === 'repeat' ||
          item.kind === 'while' ||
          item.kind === 'for-each' ||
          item.kind === 'range-loop'
        ) {
          addAllStores(item.body)
        }
      }
    }
    if (callDepth > 0) addAllStores(definition.body)
    let previousValues = [...frameSavedNames].map((parameter) => ({
      parameter,
      existed: memory.has(parameter),
      value: memory.get(parameter),
    }))
    definition.parameters.forEach((parameter, index) =>
      memory.set(parameter, argumentsList[index]),
    )
    callDepth += 1
    emitTrace({
      kind: 'task-start',
      name,
      arguments: argumentsList,
      line,
      callDepth,
    })
    try {
      const result = executeMany(definition.body)
      if (requireResult && result === undefined) {
        throw new IsmaError(
          `La tarea '${name}' terminó sin devolver un resultado.`,
          {
            line,
            hint: `Añade 'Devuelve ...' dentro de la tarea '${name}'.`,
          },
        )
      }
      emitTrace({ kind: 'task-end', name, result, line, callDepth })
      return result
    } finally {
      callDepth -= 1
      for (const previous of previousValues) {
        if (previous.existed)
          memory.set(previous.parameter, previous.value as IsmaValue)
        else memory.delete(previous.parameter)
      }
    }
  }

  const evaluate = (expression: Expression, line: number): IsmaValue =>
    readExpression(expression, memory, line, callFunction)

  let evaluateCondition = (condition: ConditionNode, line: number): boolean => {
    if (condition.kind === 'compare') {
      const left = evaluate(condition.left, line)
      let right = evaluate(condition.right, line)
      return compare(left, condition.operator, right, line)
    }
    if (condition.kind === 'truthy') {
      const value = evaluate(condition.value, line)
      const isTruthy =
        value !== false &&
        value !== null &&
        value !== 0 &&
        value !== '' &&
        !(Array.isArray(value) && value.length === 0)
      return condition.negated ? !isTruthy : isTruthy
    }
    if (condition.operator === 'y') {
      return (
        evaluateCondition(condition.left, line) &&
        evaluateCondition(condition.right, line)
      )
    }
    return (
      evaluateCondition(condition.left, line) ||
      evaluateCondition(condition.right, line)
    )
  }

  const executeInstruction = (
    instruction: Instruction,
  ): IsmaValue | undefined => {
    if (instruction.kind === 'print') {
      const text = renderText(instruction.text, memory, instruction.line)
      if (output.length >= MAX_OUTPUT_LINES) {
        throw new IsmaSandboxError(
          `La salida superó el límite seguro de ${MAX_OUTPUT_LINES} líneas.`,
          {
            line: instruction.line,
          },
        )
      }
      outputChars += text.length
      if (outputChars > MAX_OUTPUT_CHARS) {
        throw new IsmaSandboxError(
          `La salida superó el límite seguro de ${MAX_OUTPUT_CHARS} caracteres.`,
          {
            line: instruction.line,
          },
        )
      }
      output.push(text)
      write(text)
      if (hasTrace)
        emitTrace({ kind: 'output', text, line: instruction.line, callDepth })
      return undefined
    }
    if (instruction.kind === 'return')
      return evaluate(instruction.value, instruction.line)
    if (instruction.kind === 'call') {
      const argumentsList = instruction.arguments.map((argument) =>
        evaluate(argument, instruction.line),
      )
      callFunction(instruction.name, argumentsList, instruction.line, false)
      return undefined
    }
    if (instruction.kind === 'store') {
      guardConstant(instruction.name, instruction.line)
      memory.set(
        instruction.name,
        evaluate(instruction.value, instruction.line),
      )
      if (instruction.constant) constants.add(instruction.name)
      checkInvariants(instruction.line)
      return undefined
    }
    if (instruction.kind === 'invariant') {
      if (!evaluateCondition(instruction.condition, instruction.line)) {
        throw new IsmaError(
          `La garantía '${instruction.description}' ya no se cumple en este punto.`,
          {
            line: instruction.line,
          },
        )
      }
      invariants.push({
        condition: instruction.condition,
        description: instruction.description,
        line: instruction.line,
      })
      return undefined
    }
    if (instruction.kind === 'assert') {
      const ok = evaluateCondition(instruction.condition, instruction.line)
      emitTrace({
        kind: 'condition',
        result: ok,
        line: instruction.line,
        callDepth,
      })
      if (!ok) {
        throw new IsmaError(
          `Falló la verificación '${instruction.description}'.`,
          { line: instruction.line },
        )
      }
      return undefined
    }
    if (instruction.kind === 'throw-error') {
      const msg = displayValue(evaluate(instruction.message, instruction.line))
      throw new IsmaError(msg, { line: instruction.line })
    }
    if (instruction.kind === 'try-catch') {
      try {
        return executeMany(instruction.body)
      } catch (err) {
        if (err instanceof IsmaSandboxError) throw err
        let errMessage =
          err instanceof IsmaError
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err)
        const errorVar = instruction.errorName
        const hadPrev = errorVar ? memory.has(errorVar) : false
        const prevVal = errorVar ? memory.get(errorVar) : undefined
        if (errorVar) memory.set(errorVar, errMessage)
        try {
          return executeMany(instruction.handler)
        } finally {
          if (errorVar) {
            if (hadPrev) memory.set(errorVar, prevVal as IsmaValue)
            else memory.delete(errorVar)
          }
        }
      }
    }
    if (instruction.kind === 'test-block') {
      const memSnapshot = new Map(memory)
      const constSnapshot = new Set(constants)
      const invSnapshot = [...invariants]
      try {
        executeMany(instruction.body)
        tests.push({
          name: instruction.name,
          passed: true,
          line: instruction.line,
        })
        const summary = `[OK] Prueba '${instruction.name}' superada.`
        output.push(summary)
        write(summary)
        emitTrace({
          kind: 'output',
          text: summary,
          line: instruction.line,
          callDepth,
        })
      } catch (err) {
        if (err instanceof IsmaSandboxError) throw err
        const msg =
          err instanceof IsmaError
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err)
        tests.push({
          name: instruction.name,
          passed: false,
          message: msg,
          line: instruction.line,
        })
        const summary = `[FALLO] Prueba '${instruction.name}': ${msg}`
        output.push(summary)
        write(summary)
        emitTrace({
          kind: 'output',
          text: summary,
          line: instruction.line,
          callDepth,
        })
      } finally {
        memory.clear()
        for (const [k, v] of memSnapshot) memory.set(k, v)
        constants.clear()
        for (const c of constSnapshot) constants.add(c)
        invariants.length = 0
        invariants.push(...invSnapshot)
      }
      return undefined
    }
    if (instruction.kind === 'match') {
      const subject = evaluate(instruction.subject, instruction.line)
      for (const branch of instruction.cases) {
        let matched = false
        if (branch.pattern.kind === 'default') {
          matched = true
        } else if (branch.pattern.kind === 'value') {
          const val = evaluate(branch.pattern.value, branch.line)
          matched = valuesEqual(subject, val)
        } else if (branch.pattern.kind === 'range') {
          const min = evaluate(branch.pattern.min, branch.line)
          const max = evaluate(branch.pattern.max, branch.line)
          if (typeof min !== 'number' || typeof max !== 'number') {
            throw new IsmaError(
              'Los límites de un rango en "Según" deben ser números.',
              { line: branch.line },
            )
          }
          matched =
            typeof subject === 'number' &&
            subject >= Math.min(min, max) &&
            subject <= Math.max(min, max)
        } else if (branch.pattern.kind === 'compare') {
          const target = evaluate(branch.pattern.value, branch.line)
          matched = compare(
            subject,
            branch.pattern.operator,
            target,
            branch.line,
          )
        }
        emitTrace({
          kind: 'condition',
          result: matched,
          line: branch.line,
          callDepth,
        })
        if (matched) {
          return executeMany(branch.body)
        }
      }
      return undefined
    }
    if (instruction.kind === 'schema-define') {
      schemas.set(instruction.name, instruction.fields)
      return undefined
    }
    if (instruction.kind === 'schema-validate') {
      const fields = schemas.get(instruction.schemaName)
      if (!fields) {
        let suggestion = findClosestMatch(
          instruction.schemaName,
          schemas.keys(),
        )
        throw new IsmaError(
          `No existe el esquema '${instruction.schemaName}'.`,
          {
            line: instruction.line,
            ...(suggestion ? { hint: `¿Quisiste decir '${suggestion}'?` } : {}),
          },
        )
      }
      const target = evaluate(instruction.target, instruction.line)
      if (
        target === null ||
        Array.isArray(target) ||
        typeof target !== 'object'
      ) {
        throw new IsmaError(
          `El valor validado con '${instruction.schemaName}' debe ser un objeto.`,
          {
            line: instruction.line,
          },
        )
      }
      for (const spec of fields) {
        let matchKey = Object.keys(target).find(
          (k) => normalizeText(k) === spec.name,
        )
        if (!matchKey) {
          throw new IsmaError(
            `El esquema '${instruction.schemaName}' exige el campo '${spec.name}', pero no existe.`,
            { line: instruction.line },
          )
        }
        const val = target[matchKey]
        const typeOk =
          (spec.type === 'texto' && typeof val === 'string') ||
          (spec.type === 'numero' && typeof val === 'number') ||
          (spec.type === 'booleano' && typeof val === 'boolean') ||
          (spec.type === 'lista' && Array.isArray(val)) ||
          (spec.type === 'objeto' &&
            val !== null &&
            !Array.isArray(val) &&
            typeof val === 'object')
        if (!typeOk) {
          throw new IsmaError(
            `En el esquema '${instruction.schemaName}', el campo '${spec.name}' debe ser de tipo ${spec.type}.`,
            { line: instruction.line },
          )
        }
        if (spec.constraint) {
          const right = evaluate(spec.constraint.value, instruction.line)
          if (
            !compare(val, spec.constraint.operator, right, instruction.line)
          ) {
            throw new IsmaError(
              `En el esquema '${instruction.schemaName}', el campo '${spec.name}' no cumple la restricción de valor.`,
              { line: instruction.line },
            )
          }
        }
      }
      return undefined
    }
    if (instruction.kind === 'pipeline') {
      let currentVal: IsmaValue
      if (
        instruction.source.kind === 'memory' &&
        !memory.has(instruction.source.name) &&
        tables.has(instruction.source.name)
      ) {
        currentVal = (tables.get(instruction.source.name) as IsmaRecord[]).map(
          (row) => cloneRecord(row),
        )
      } else {
        currentVal = evaluate(instruction.source, instruction.line)
      }
      if (!Array.isArray(currentVal)) {
        throw new IsmaError(
          'Una tubería "Toma" solo puede procesar una lista o una tabla.',
          { line: instruction.line },
        )
      }
      let items: IsmaValue[] = [...currentVal]
      for (const step of instruction.steps) {
        if (step.kind === 'filter') {
          items = items.filter((item) => {
            const savedKeys: Array<{
              key: string
              existed: boolean
              prev: IsmaValue | undefined
            }> = []
            const bindTemp = (k: string, v: IsmaValue) => {
              savedKeys.push({
                key: k,
                existed: memory.has(k),
                prev: memory.get(k),
              })
              memory.set(k, v)
            }
            bindTemp('elemento', item)
            if (
              item !== null &&
              !Array.isArray(item) &&
              typeof item === 'object'
            ) {
              for (const [k, v] of Object.entries(item)) {
                bindTemp(normalizeMemoryName(k), v)
              }
            }
            try {
              return evaluateCondition(step.condition, instruction.line)
            } finally {
              for (let i = savedKeys.length - 1; i >= 0; i -= 1) {
                let s = savedKeys[i]
                if (s.existed) memory.set(s.key, s.prev as IsmaValue)
                else memory.delete(s.key)
              }
            }
          })
        } else if (step.kind === 'sort') {
          const dir = step.direction === 'desc' ? -1 : 1
          items = [...items].sort((a, b) => {
            const va =
              step.field &&
              a !== null &&
              !Array.isArray(a) &&
              typeof a === 'object'
                ? readField(a, step.field, instruction.line)
                : a
            const vb =
              step.field &&
              b !== null &&
              !Array.isArray(b) &&
              typeof b === 'object'
                ? readField(b, step.field, instruction.line)
                : b
            if (typeof va === 'number' && typeof vb === 'number')
              return (va - vb) * dir
            return displayValue(va).localeCompare(displayValue(vb), 'es') * dir
          })
        } else if (step.kind === 'take') {
          let n = evaluate(step.count, instruction.line)
          if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
            throw new IsmaError(
              'La cantidad en "toma" debe ser un número entero positivo.',
              { line: instruction.line },
            )
          }
          items = items.slice(0, n)
        } else if (step.kind === 'skip') {
          const n = evaluate(step.count, instruction.line)
          if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
            throw new IsmaError(
              'La cantidad en "salta" debe ser un número entero positivo.',
              { line: instruction.line },
            )
          }
          items = items.slice(n)
        } else if (step.kind === 'map-field') {
          items = items.map((item) =>
            readField(item, step.field, instruction.line),
          )
        } else if (step.kind === 'reverse') {
          items = [...items].reverse()
        }
      }
      guardConstant(instruction.targetName, instruction.line)
      memory.set(instruction.targetName, items)
      checkInvariants(instruction.line)
      return undefined
    }
    if (instruction.kind === 'web-component-define') {
      webComponents.set(instruction.component.name, instruction.component)
      return undefined
    }
    if (instruction.kind === 'event-listen') {
      const existing = eventListeners.get(instruction.eventName) ?? []
      existing.push({
        payloadName: instruction.payloadName,
        body: instruction.body,
      })
      eventListeners.set(instruction.eventName, existing)
      return undefined
    }
    if (instruction.kind === 'event-emit') {
      const listeners = eventListeners.get(instruction.eventName) ?? []
      const payloadVal = instruction.payload
        ? evaluate(instruction.payload, instruction.line)
        : undefined
      for (const listener of listeners) {
        const hadPrev = listener.payloadName
          ? memory.has(listener.payloadName)
          : false
        const prevVal = listener.payloadName
          ? memory.get(listener.payloadName)
          : undefined
        if (listener.payloadName && payloadVal !== undefined) {
          memory.set(listener.payloadName, payloadVal)
        }
        try {
          const result = executeMany(listener.body)
          if (result !== undefined) return result
        } finally {
          if (listener.payloadName) {
            if (hadPrev) memory.set(listener.payloadName, prevVal as IsmaValue)
            else memory.delete(listener.payloadName)
          }
        }
      }
      return undefined
    }
    if (instruction.kind === 'timer') {
      const interval = evaluate(instruction.intervalSeconds, instruction.line)
      const count = evaluate(instruction.count, instruction.line)
      if (typeof interval !== 'number' || interval <= 0) {
        throw new IsmaError(
          'El tiempo del temporizador debe ser un número mayor que 0.',
          { line: instruction.line },
        )
      }
      if (
        typeof count !== 'number' ||
        !Number.isInteger(count) ||
        count < 1 ||
        count > 100
      ) {
        throw new IsmaError(
          'Las repeticiones del temporizador deben ser un entero entre 1 y 100.',
          { line: instruction.line },
        )
      }
      for (let i = 0; i < count; i += 1) {
        emitTrace({
          kind: 'iteration',
          loop: 'timer',
          index: i + 1,
          total: count,
          line: instruction.line,
          callDepth,
        })
        const result = executeMany(instruction.body)
        if (result !== undefined) return result
      }
      return undefined
    }
    if (instruction.kind === 'table-create') {
      tables.set(instruction.name, [])
      return undefined
    }
    if (instruction.kind === 'table-insert') {
      const rows = tables.get(instruction.table)
      if (!rows) {
        throw new IsmaError(`No existe la tabla '${instruction.table}'.`, {
          line: instruction.line,
          hint: `Primero escribe 'Crea una tabla ${instruction.table}'.`,
        })
      }
      const value = evaluate(instruction.value, instruction.line)
      if (value === null || Array.isArray(value) || typeof value !== 'object') {
        throw new IsmaError('Solo puedes guardar objetos en una tabla.', {
          line: instruction.line,
        })
      }
      if (rows.length >= MAX_LIST_ITEMS) {
        throw new IsmaError(
          `La tabla '${instruction.table}' alcanzó su límite de registros.`,
          { line: instruction.line },
        )
      }
      rows.push(cloneRecord(value))
      return undefined
    }
    if (instruction.kind === 'table-query') {
      const rows = tables.get(instruction.table)
      if (!rows) {
        throw new IsmaError(`No existe la tabla '${instruction.table}'.`, {
          line: instruction.line,
          hint: `Primero escribe 'Crea una tabla ${instruction.table}'.`,
        })
      }
      if (!instruction.field || !instruction.operator || !instruction.value) {
        memory.set(
          instruction.targetName,
          rows.map((row) => cloneRecord(row)),
        )
        return undefined
      }
      const targetVal = evaluate(instruction.value, instruction.line)
      const filtered = rows.filter((row) => {
        const matches = Object.keys(row).filter(
          (key) => normalizeText(key) === normalizeText(instruction.field!),
        )
        if (matches.length === 0) return false
        return compare(
          row[matches[0]],
          instruction.operator!,
          targetVal,
          instruction.line,
        )
      })
      memory.set(
        instruction.targetName,
        filtered.map((row) => cloneRecord(row)),
      )
      return undefined
    }
    if (instruction.kind === 'web-create') {
      const reactiveVars = collectReactiveVars(instruction.elements)
      const expandedElements = expandWebElements(
        instruction.elements,
        webComponents,
        memory,
        instruction.line,
        reactiveVars,
      )
      const initialState = buildInitialWebState(memory)
      const page: WebPageArtifact = {
        kind: 'web',
        title: interpolateBraces(
          instruction.title,
          memory,
          instruction.line,
          false,
        ),
        theme: instruction.theme,
        accent: instruction.accent,
        elements: expandedElements,
        ...(Object.keys(initialState).length > 0 ? { initialState } : {}),
      }
      activeWebPage = page
      artifacts.push(page)
      const summary = `Página web '${page.title}' lista (${page.elements.length} ${page.elements.length === 1 ? 'elemento' : 'elementos'}).`
      output.push(summary)
      write(summary)
      emitTrace({
        kind: 'output',
        text: summary,
        line: instruction.line,
        callDepth,
      })
      return undefined
    }
    if (instruction.kind === 'web-add') {
      if (!activeWebPage) {
        activeWebPage = {
          kind: 'web',
          title: 'Mi página en IsmaCode',
          theme: 'claro',
          accent: '#e11d48',
          elements: [],
          initialState: buildInitialWebState(memory),
        }
        artifacts.push(activeWebPage)
      }
      let reactiveVars = collectReactiveVars([
        ...activeWebPage.elements,
        instruction.element,
      ])
      const expanded = expandWebElements(
        [instruction.element],
        webComponents,
        memory,
        instruction.line,
        reactiveVars,
      )
      activeWebPage.elements.push(...expanded)
      return undefined
    }
    if (instruction.kind === 'game-create') {
      artifacts.push(instruction.spec)
      const summary = `Videojuego '${instruction.spec.title}' listo para jugar (${instruction.spec.width}×${instruction.spec.height}).`
      output.push(summary)
      write(summary)
      emitTrace({
        kind: 'output',
        text: summary,
        line: instruction.line,
        callDepth,
      })
      return undefined
    }
    if (instruction.kind === 'chart-create') {
      let items = instruction.items.map((item) => {
        const val = evaluate(item.value, instruction.line)
        if (typeof val !== 'number') {
          throw new IsmaError(
            `El valor de '${item.label}' en el gráfico debe ser un número.`,
            { line: instruction.line },
          )
        }
        return { label: item.label, value: val }
      })
      artifacts.push({
        kind: 'chart',
        title: interpolateBraces(
          instruction.title,
          memory,
          instruction.line,
          false,
        ),
        chartType: instruction.chartType,
        items,
      })
      const summary = `Gráfico '${instruction.title}' creado con ${items.length} datos.`
      output.push(summary)
      write(summary)
      emitTrace({
        kind: 'output',
        text: summary,
        line: instruction.line,
        callDepth,
      })
      return undefined
    }
    // console.log('ejecutando:', instruction.kind, 'linea', instruction.line) // debug viejo, borrar luego
    if (instruction.kind === 'add-field') {
      if (!memory.has(instruction.name)) {
        throw new IsmaError(`Todavía no has guardado '${instruction.name}'.`, {
          line: instruction.line,
          hint: `Antes de añadir un campo, escribe 'Guarda ${instruction.name} como un objeto con ...'.`,
        })
      }
      const current = memory.get(instruction.name) as IsmaValue
      if (
        current === null ||
        Array.isArray(current) ||
        typeof current !== 'object'
      ) {
        throw new IsmaError(
          `'${instruction.name}' no es un objeto con campos.`,
          { line: instruction.line },
        )
      }
      const keys = Object.keys(current)
      if (
        keys.some(
          (key) => normalizeText(key) === normalizeText(instruction.field),
        )
      ) {
        throw new IsmaError(
          `El objeto '${instruction.name}' ya tiene el campo '${instruction.field}'.`,
          {
            line: instruction.line,
            hint: `Si quieres cambiar su valor, escribe 'Actualiza el campo ${instruction.field} de ${instruction.name} a ...'.`,
          },
        )
      }
      if (keys.length >= MAX_OBJECT_FIELDS) {
        throw new IsmaError(
          `El objeto '${instruction.name}' ha alcanzado el límite de ${MAX_OBJECT_FIELDS} campos.`,
          {
            line: instruction.line,
          },
        )
      }
      const value = evaluate(instruction.value, instruction.line)
      let updated = cloneRecord(current)
      updated[instruction.field] = value
      memory.set(instruction.name, updated)
      return undefined
    }
    if (instruction.kind === 'set-field') {
      if (!memory.has(instruction.name)) {
        throw new IsmaError(`Todavía no has guardado '${instruction.name}'.`, {
          line: instruction.line,
          hint: `Antes de actualizarlo, escribe 'Guarda ${instruction.name} como un objeto con ...'.`,
        })
      }
      const current = memory.get(instruction.name) as IsmaValue
      if (
        current === null ||
        Array.isArray(current) ||
        typeof current !== 'object'
      ) {
        throw new IsmaError(
          `'${instruction.name}' no es un objeto con campos.`,
          { line: instruction.line },
        )
      }
      const matches = Object.keys(current).filter(
        (key) => normalizeText(key) === normalizeText(instruction.field),
      )
      if (matches.length === 0) {
        throw new IsmaError(
          `El objeto '${instruction.name}' no tiene el campo '${instruction.field}'.`,
          {
            line: instruction.line,
            hint: `Si quieres crearlo, escribe 'Añade el campo ${instruction.field} a ${instruction.name} con el valor ...'.`,
          },
        )
      }
      if (matches.length > 1) {
        throw new IsmaError(
          `El campo '${instruction.field}' es ambiguo porque aparece con distintas mayúsculas o tildes.`,
          {
            line: instruction.line,
          },
        )
      }
      const value = evaluate(instruction.value, instruction.line)
      const updated = cloneRecord(current)
      updated[matches[0]] = value
      memory.set(instruction.name, updated)
      return undefined
    }
    if (instruction.kind === 'remove-field') {
      if (!memory.has(instruction.name)) {
        throw new IsmaError(`Todavía no has guardado '${instruction.name}'.`, {
          line: instruction.line,
          hint: `Antes de eliminar un campo, escribe 'Guarda ${instruction.name} como un objeto con ...'.`,
        })
      }
      const current = memory.get(instruction.name) as IsmaValue
      if (
        current === null ||
        Array.isArray(current) ||
        typeof current !== 'object'
      ) {
        throw new IsmaError(
          `'${instruction.name}' no es un objeto con campos.`,
          { line: instruction.line },
        )
      }
      const matches = Object.keys(current).filter(
        (key) => normalizeText(key) === normalizeText(instruction.field),
      )
      if (matches.length === 0) {
        throw new IsmaError(
          `El objeto '${instruction.name}' no tiene el campo '${instruction.field}'.`,
          {
            line: instruction.line,
            hint: 'Comprueba el nombre del campo antes de eliminarlo.',
          },
        )
      }
      if (matches.length > 1) {
        throw new IsmaError(
          `El campo '${instruction.field}' es ambiguo porque aparece con distintas mayúsculas o tildes.`,
          {
            line: instruction.line,
          },
        )
      }
      memory.set(instruction.name, cloneRecord(current, matches[0]))
      return undefined
    }
    if (instruction.kind === 'file-read') {
      if (!options.files) {
        throw new IsmaError(
          'Este programa necesita permiso para leer archivos.',
          {
            line: instruction.line,
            hint: 'Ejecuta de nuevo con "isma ejecutar archivo.ic --permitir-archivos".',
          },
        )
      }
      let contents: string
      try {
        contents = options.files.readText(instruction.path)
      } catch (error) {
        throw fileFailure('leer', instruction.path, error, instruction.line)
      }
      memory.set(
        instruction.name,
        instruction.format === 'json'
          ? parseJson(contents, instruction.line)
          : contents,
      )
      return undefined
    }
    if (instruction.kind === 'file-write') {
      if (!options.files) {
        throw new IsmaError(
          'Este programa necesita permiso para escribir archivos.',
          {
            line: instruction.line,
            hint: 'Ejecuta de nuevo con "isma ejecutar archivo.ic --permitir-archivos".',
          },
        )
      }
      const value = evaluate(instruction.value, instruction.line)
      const contents =
        instruction.format === 'json'
          ? `${JSON.stringify(value, null, 2)}\n`
          : displayValue(value)
      try {
        options.files.writeText(instruction.path, contents)
      } catch (error) {
        throw fileFailure('escribir', instruction.path, error, instruction.line)
      }
      return undefined
    }
    if (instruction.kind === 'change') {
      if (!memory.has(instruction.name)) {
        throw missingMemoryError(
          instruction.name,
          memory,
          instruction.line,
          `Antes de cambiarlo, escribe '${instruction.name} es ...' o 'Guarda ${instruction.name} como ...'.`,
        )
      }
      guardConstant(instruction.name, instruction.line)
      const current = memory.get(instruction.name) as IsmaValue
      const value = evaluate(instruction.value, instruction.line)
      memory.set(
        instruction.name,
        calculate(current, instruction.operator, value, instruction.line),
      )
      checkInvariants(instruction.line)
      return undefined
    }
    if (instruction.kind === 'append') {
      if (!memory.has(instruction.name)) {
        throw new IsmaError(`Todavía no has guardado '${instruction.name}'.`, {
          line: instruction.line,
          hint: `Antes de añadir elementos, escribe 'Guarda ${instruction.name} como una lista vacía'.`,
        })
      }
      const current = memory.get(instruction.name) as IsmaValue
      const value = evaluate(instruction.value, instruction.line)
      if (Array.isArray(current)) {
        if (current.length >= MAX_LIST_ITEMS) {
          throw new IsmaError(
            `La lista '${instruction.name}' ha alcanzado el límite de ${MAX_LIST_ITEMS} elementos.`,
            {
              line: instruction.line,
            },
          )
        }
        memory.set(instruction.name, [...current, value])
      } else {
        memory.set(
          instruction.name,
          calculate(current, 'sumar', value, instruction.line),
        )
      }
      return undefined
    }
    if (instruction.kind === 'remove') {
      if (!memory.has(instruction.name)) {
        throw new IsmaError(`Todavía no has guardado '${instruction.name}'.`, {
          line: instruction.line,
        })
      }
      const current = memory.get(instruction.name) as IsmaValue
      if (!Array.isArray(current))
        throw new IsmaError(`'${instruction.name}' no es una lista.`, {
          line: instruction.line,
        })
      const value = evaluate(instruction.value, instruction.line)
      let index = current.findIndex((item) => valuesEqual(item, value))
      if (index >= 0)
        memory.set(
          instruction.name,
          current.filter((_, itemIndex) => itemIndex !== index),
        )
      return undefined
    }
    if (instruction.kind === 'range-loop') {
      const from = evaluate(instruction.from, instruction.line)
      const to = evaluate(instruction.to, instruction.line)
      if (
        typeof from !== 'number' ||
        typeof to !== 'number' ||
        !Number.isInteger(from) ||
        !Number.isInteger(to)
      ) {
        throw new IsmaError('Para contar necesito dos números enteros.', {
          line: instruction.line,
        })
      }
      const step = from <= to ? 1 : -1
      const total = Math.abs(to - from) + 1
      if (total > MAX_WHILE_ITERATIONS) {
        throw new IsmaError(
          `El conteo supera el límite seguro de ${MAX_WHILE_ITERATIONS} pasos.`,
          { line: instruction.line },
        )
      }
      const hadPrev = memory.has(instruction.itemName)
      const prevVal = memory.get(instruction.itemName)
      try {
        for (let i = 0; i < total; i += 1) {
          let val = from + i * step
          emitTrace({
            kind: 'iteration',
            loop: 'range',
            index: i + 1,
            total,
            line: instruction.line,
            callDepth,
          })
          memory.set(instruction.itemName, val)
          let result = executeMany(instruction.body)
          if (result !== undefined) return result
        }
      } finally {
        if (hadPrev) memory.set(instruction.itemName, prevVal as IsmaValue)
        else memory.delete(instruction.itemName)
      }
      return undefined
    }
    if (instruction.kind === 'for-each') {
      let source = evaluate(instruction.source, instruction.line)
      if (!Array.isArray(source))
        throw new IsmaError('Solo puedo recorrer una lista.', {
          line: instruction.line,
        })
      let hadPreviousValue = memory.has(instruction.itemName)
      const previousValue = memory.get(instruction.itemName)
      try {
        let items = [...source]
        for (const [index, item] of items.entries()) {
          emitTrace({
            kind: 'iteration',
            loop: 'for-each',
            index: index + 1,
            total: items.length,
            line: instruction.line,
            callDepth,
          })
          memory.set(instruction.itemName, item)
          const result = executeMany(instruction.body)
          if (result !== undefined) return result
        }
      } finally {
        if (hadPreviousValue)
          memory.set(instruction.itemName, previousValue as IsmaValue)
        else memory.delete(instruction.itemName)
      }
      return undefined
    }
    if (instruction.kind === 'repeat') {
      const times = evaluate(instruction.times, instruction.line)
      if (typeof times !== 'number' || !Number.isInteger(times) || times < 0) {
        throw new IsmaError(
          'La cantidad de repeticiones debe ser un número entero que no sea negativo.',
          {
            line: instruction.line,
          },
        )
      }
      if (times > 100_000) {
        throw new IsmaError(
          'La repetición supera el límite seguro de 100000 veces.',
          { line: instruction.line },
        )
      }
      for (let index = 0; index < times; index += 1) {
        emitTrace({
          kind: 'iteration',
          loop: 'repeat',
          index: index + 1,
          total: times,
          line: instruction.line,
          callDepth,
        })
        const result = executeMany(instruction.body)
        if (result !== undefined) return result
      }
      return undefined
    }
    if (instruction.kind === 'while') {
      let iteration = 0
      while (true) {
        const matches = evaluateCondition(
          instruction.condition,
          instruction.line,
        )
        emitTrace({
          kind: 'condition',
          result: matches,
          line: instruction.line,
          callDepth,
        })
        if (!matches) break
        iteration += 1
        if (iteration > MAX_WHILE_ITERATIONS) {
          throw new IsmaError(
            `El bucle 'Mientras' superó el límite seguro de ${MAX_WHILE_ITERATIONS} vueltas.`,
            {
              line: instruction.line,
              hint: 'Comprueba que la condición pueda dejar de cumplirse.',
            },
          )
        }
        emitTrace({
          kind: 'iteration',
          loop: 'while',
          index: iteration,
          line: instruction.line,
          callDepth,
        })
        const result = executeMany(instruction.body)
        if (result !== undefined) return result
      }
      return undefined
    }
    const result = evaluateCondition(instruction.condition, instruction.line)
    emitTrace({ kind: 'condition', result, line: instruction.line, callDepth })
    return executeMany(result ? instruction.body : instruction.otherwise)
  }

  const execute = (instruction: Instruction): IsmaValue | undefined => {
    stepsExecuted += 1
    if (stepsExecuted > maxSteps) {
      throw new IsmaSandboxError(
        `El programa superó el límite seguro de ${maxSteps} pasos de ejecución.`,
        {
          line: instruction.line,
          hint: 'Revisa si hay un bucle infinito o divide el trabajo en pasos más pequeños.',
        },
      )
    }
    if (
      maxTimeMs !== undefined &&
      stepsExecuted % 250 === 0 &&
      Date.now() - startTime > maxTimeMs
    ) {
      throw new IsmaSandboxError(
        `El programa superó el tiempo máximo de ${maxTimeMs} ms en modo aislado.`,
        {
          line: instruction.line,
        },
      )
    }
    if (!hasTrace) {
      return executeInstruction(instruction)
    }
    const depth = callDepth
    const before = new Map(memory)
    emitTrace({
      kind: 'instruction-start',
      instructionKind: instruction.kind,
      line: instruction.line,
      callDepth: depth,
    })
    try {
      const result = executeInstruction(instruction)
      emitTrace({
        kind: 'instruction-end',
        instructionKind: instruction.kind,
        line: instruction.line,
        callDepth: depth,
        memoryChanges: memoryChanges(before),
      })
      return result
    } catch (error) {
      emitTrace({
        kind: 'error',
        message: error instanceof Error ? error.message : String(error),
        instructionKind: instruction.kind,
        line: instruction.line,
        callDepth: depth,
      })
      throw error
    }
  }

  executeMany(program.instructions)
  return {
    output,
    memory,
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(tests.length > 0 ? { tests } : {}),
  }
}
