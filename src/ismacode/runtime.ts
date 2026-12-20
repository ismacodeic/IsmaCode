import { findClosestMatch, IsmaError, IsmaSandboxError } from './errors.js'
import { renderTextWithMemory, resolveBracedToken } from './formatting.js'
import { executeProgramJit } from './jit.js'
import {
  calculate,
  cloneRecord,
  compareValues,
  DEFAULT_MAX_STEPS,
  MAX_LIST_ITEMS,
  MAX_CALL_DEPTH,
  MAX_OBJECT_FIELDS,
  MAX_OUTPUT_CHARS,
  MAX_OUTPUT_LINES,
  MAX_STRING_LENGTH,
  MAX_TRACE_EVENTS,
  MAX_WHILE_ITERATIONS,
  parseJson,
  readField,
  randomInteger,
  valuesEqual,
} from './shared.js'
import {
  displayValue,
  countTextGraphemes,
  boundedJsonStringify,
  withFormatTimeLimit,
  normalizeMemoryName,
  normalizeText,
} from './text.js'
import type {
  ConditionNode,
  ExecutionResult,
  Expression,
  Instruction,
  IsmaArtifact,
  IsmaFileSystem,
  IsmaFunction,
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

// intérprete por ast; el jit tiene su propia ruta y ambos deberían dar lo mismo.

export interface RuntimeOptions {
  write?: (text: string) => void
  initialMemory?: ReadonlyMap<string, IsmaValue>
  files?: IsmaFileSystem
  trace?: (event: TraceEvent) => void
  /** máximo de eventos, sin contar el aviso final ni superar el límite global. */
  maxTraceEvents?: number
  maxSteps?: number
  maxTimeMs?: number
  engine?: 'auto' | 'jit' | 'interpreter'
  /** con engine: 'jit', rechaza el fallback en vez de usar el intérprete. */
  strictEngine?: boolean
}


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
type ArrayOwnership = { owned: WeakSet<IsmaValue[]>; shared: WeakSet<IsmaValue[]>; readOnlyDepth: number }
type FunctionCaller = (name: string, argumentsList: IsmaValue[], line: number, requireResult: boolean) => IsmaValue | undefined

function readExpression(
  expression: Expression, memory: ReadonlyMap<string, IsmaValue>, line: number,
  callFunction: FunctionCaller, ownership: ArrayOwnership,
): IsmaValue {
  const result = readExpressionInner(expression, memory, line, callFunction, ownership)
  if (Array.isArray(result)) {
    if (expression.kind === 'list' || expression.kind === 'keys' || expression.kind === 'from-json') ownership.owned.add(result)
    else if (ownership.readOnlyDepth === 0) ownership.shared.add(result)
  }
  return result
}
function readExpressionInner(
  expression: Expression,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
  callFunction: (
    name: string,
    argumentsList: IsmaValue[],
    line: number,
    requireResult: boolean,
  ) => IsmaValue | undefined,
  ownership: ArrayOwnership,
): IsmaValue {
  if (expression.kind === 'literal') return expression.value
  if (expression.kind === 'maybe-memory') {
    if (memory.has(expression.name))
      return memory.get(expression.name) as IsmaValue
    return expression.raw
  }
  if (expression.kind === 'call') {
    const argumentsList = expression.arguments.map((argument) =>
      readExpression(argument, memory, line, callFunction, ownership),
    )
    return callFunction(expression.name, argumentsList, line, true) as IsmaValue
  }
  if (expression.kind === 'random-number') {
    let min = readExpression(expression.min, memory, line, callFunction, ownership)
    const max = readExpression(expression.max, memory, line, callFunction, ownership)
    return randomInteger(min, max, line)
  }
  if (expression.kind === 'random-item') {
    const source = readExpression(expression.source, memory, line, callFunction, ownership)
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
    const value = readExpression(expression.value, memory, line, callFunction, ownership)
    if (expression.operation === 'mayusculas')
      return displayValue(value).toLocaleUpperCase('es')
    if (expression.operation === 'minusculas')
      return displayValue(value).toLocaleLowerCase('es')
    if (expression.operation === 'redondear') {
      if (typeof value !== 'number')
        throw new IsmaError('Solo puedo redondear números.', { line })
      return Math.round(value) === 0 ? 0 : Math.round(value)
    }
    if (typeof value === 'string') return countTextGraphemes(value)
    if (Array.isArray(value)) return value.length
    if (value !== null && typeof value === 'object')
      return Object.keys(value).length
    return displayValue(value).length
  }
  if (expression.kind === 'to-json') {
    const value = readExpression(expression.value, memory, line, callFunction, ownership)
    return boundedJsonStringify(value)
  }
  if (expression.kind === 'from-json') {
    const value = readExpression(expression.value, memory, line, callFunction, ownership)
    if (typeof value !== 'string') {
      throw new IsmaError('Para leer JSON necesito un texto.', { line })
    }
    return parseJson(value, line)
  }
  if (expression.kind === 'list')
    return expression.items.map((item) =>
      readExpression(item, memory, line, callFunction, ownership),
    )
  if (expression.kind === 'object') {
    const value: Record<string, IsmaValue> = Object.create(null) as Record<
      string,
      IsmaValue
    >
    for (const field of expression.fields) {
      const rawKey = 'key' in field
        ? readExpression(field.key, memory, line, callFunction, ownership)
        : field.name
      if (typeof rawKey !== 'string')
        throw new IsmaError('La clave de un objeto debe ser texto.', { line })
      const key = 'key' in field ? normalizeText(rawKey) : rawKey
      if (Object.hasOwn(value, key))
        throw new IsmaError('El objeto repite un campo.', { line })
      value[key] = readExpression(field.value, memory, line, callFunction, ownership)
    }
    return value
  }
  if (expression.kind === 'count') {
    const value = readExpression(expression.value, memory, line, callFunction, ownership)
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
    const value = readExpression(expression.source, memory, line, callFunction, ownership)
    if (value === null || Array.isArray(value) || typeof value !== 'object') {
      throw new IsmaError('Solo puedo obtener los campos de un objeto.', {
        line,
      })
    }
    return Object.keys(value)
  }
  if (expression.kind === 'index') {
    const source = readExpression(expression.source, memory, line, callFunction, ownership)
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
      ownership,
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
      readExpression(expression.source, memory, line, callFunction, ownership),
      expression.field,
      line,
    )
  }
  if (expression.kind === 'calculation') {
    const left = readExpression(expression.left, memory, line, callFunction, ownership)
    let right = readExpression(expression.right, memory, line, callFunction, ownership)
    return calculate(left, expression.operator, right, line)
  }
  if (!memory.has(expression.name)) {
    throw missingMemoryError(expression.name, memory, line)
  }
  return memory.get(expression.name) as IsmaValue
}
function interpolateBraces(
  text: string,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
  strict = true,
): string {
  let length = text.length
  if (length > MAX_STRING_LENGTH) throw new IsmaSandboxError('El texto supera el límite seguro.', { line })
  return text.replace(/\\[\\{}]|\{([^{}]+)\}/g, (full, inner: string | undefined) => {
    const replacement = inner === undefined
      ? (full === '\\\\' ? full : full.slice(1))
      : (resolveBracedToken(inner, memory, line, strict) ?? full)
    length += replacement.length - full.length
    if (length > MAX_STRING_LENGTH) throw new IsmaSandboxError('El texto supera el límite seguro.', { line })
    return replacement
  })
}
function interpolateWebElement(
  element: WebElementSpec,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
  reactiveVars: ReadonlySet<string> = new Set(),
): WebElementSpec {
  const resolve = (text: string) => {
    let length = text.length
    if (length > MAX_STRING_LENGTH) throw new IsmaSandboxError('El texto web supera el límite seguro.', { line })
    return text.replace(/\{([^{}]+)\}/g, (full, inner: string) => {
      const key = normalizeMemoryName(inner.trim())
      if (reactiveVars.has(key)) return full
      const replacement = resolveBracedToken(inner, memory, line, false) ?? full
      length += replacement.length - full.length
      if (length > MAX_STRING_LENGTH) throw new IsmaSandboxError('El texto web supera el límite seguro.', { line })
      return replacement
    })
  }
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

type WebElementTemplate = {
  element: WebElementSpec
  memory: ReadonlyMap<string, IsmaValue>
  line: number
}

// copiamos solo las variables que usa la plantilla; duplicar toda la memoria
// por cada elemento de la página salía caro.
function captureWebMemory(element: WebElementSpec, memory: ReadonlyMap<string, IsmaValue>): ReadonlyMap<string, IsmaValue> {
  const captured = new Map<string, IsmaValue>()
  const pending: unknown[] = [element]
  while (pending.length) {
    const value = pending.pop()
    if (typeof value === 'string') {
      for (const match of value.matchAll(/\{([^{}]+)\}/g)) {
        const token = match[1].trim()
        const field = token.match(/^el\s+campo\s+(.+)\s+de\s+(.+)$/i)
        const path = field ? field[2] : token
        const reference = path.split('.')[0].trim()
        const name = normalizeMemoryName(reference)
        if (memory.has(name)) captured.set(name, memory.get(name) as IsmaValue)
      }
    } else if (Array.isArray(value)) {
      for (const child of value) pending.push(child)
    } else if (value && typeof value === 'object') {
      for (const child of Object.values(value)) pending.push(child)
    }
  }
  return captured
}

function expandWebElements(
  elements: WebElementSpec[],
  components: ReadonlyMap<string, WebComponentDef>,
  memory: ReadonlyMap<string, IsmaValue>,
  line: number,
  reactiveVars: ReadonlySet<string>,
  depth = 0,
  budget = { count: 0 },
  templates?: WebElementTemplate[],
): WebElementSpec[] {
  if (depth > 20) {
    throw new IsmaSandboxError('Demasiados componentes web anidados.', { line })
  }
  const expanded: WebElementSpec[] = []
  for (const el of elements) {
    if (++budget.count > 2000) throw new IsmaSandboxError('La página supera el límite seguro de elementos web.', { line })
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
      const children = expandWebElements(
        def.elements, components, localMemory, line, reactiveVars, depth + 1, budget, templates,
      )
      for (const child of children) expanded.push(child)
    } else {
      if (templates) {
        templates.push({ element: el, memory: captureWebMemory(el, memory), line })
        expanded.push(el)
      } else {
        expanded.push(interpolateWebElement(el, memory, line, reactiveVars))
      }
    }
  }
  return expanded
}

const MAX_WEB_TEXT_CHARS = 4_000_000
function renderWebTemplates(templates: WebElementTemplate[]): WebElementSpec[] {
  const reactiveVars = collectReactiveVars(templates.map((entry) => entry.element))
  const rendered: WebElementSpec[] = []
  let chars = 0
  for (const entry of templates) {
    const element = interpolateWebElement(entry.element, entry.memory, entry.line, reactiveVars)
    const pending: unknown[] = [element]
    while (pending.length) {
      const value = pending.pop()
      if (typeof value === 'string') {
        chars += value.length
        if (chars > MAX_WEB_TEXT_CHARS) throw new IsmaSandboxError('La página supera el límite seguro de texto.', { line: entry.line })
      } else if (Array.isArray(value)) {
        for (const child of value) pending.push(child)
      } else if (value && typeof value === 'object') {
        for (const child of Object.values(value)) pending.push(child)
      }
    }
    rendered.push(element)
  }
  return rendered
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
  return renderTextWithMemory(text, memory, line)
}

// una sesión trabaja sobre copias y solo confirma los cambios si termina bien.
type RuntimeSessionState = {
  memory: Map<string, IsmaValue>
  constants: Set<string>
  invariants: Array<{ condition: ConditionNode; description: string; line: number }>
  schemas: Map<string, SchemaFieldSpec[]>
  webComponents: Map<string, WebComponentDef>
  webElementCount: number
  eventListeners: Map<string, Array<{ payloadName?: string; body: Instruction[] }>>
  functions: Map<string, IsmaFunction>
  tables: Map<string, IsmaRecord[]>
  artifacts: IsmaArtifact[]
  activeWebPage: WebPageArtifact | null
  activeWebTemplates: WebElementTemplate[]
}

export function createRuntimeSession(options: RuntimeOptions = {}): {
  execute: (program: Program) => ExecutionResult
} {
  if (options.engine === 'jit' && options.strictEngine)
    throw new IsmaError('El motor JIT no está disponible para sesiones persistentes.')
  let state: RuntimeSessionState | undefined
  return {
    execute(program) {
      const result = withFormatTimeLimit(options.maxTimeMs, () =>
        executeProgramInner(program, { ...options, engine: 'interpreter' }, state, (next) => { state = next }),
      )
      return result
    },
  }
}

export function executeProgram(
  program: Program,
  options: RuntimeOptions = {},
): ExecutionResult {
  return withFormatTimeLimit(options.maxTimeMs, () => executeProgramInner(program, options))
}

function executeProgramInner(
  program: Program,
  options: RuntimeOptions,
  session?: RuntimeSessionState,
  commit?: (state: RuntimeSessionState) => void,
): ExecutionResult {
  if (!commit && !options.trace && options.engine !== 'interpreter') {
    const jitResult = executeProgramJit(program, options)
    if (jitResult) return jitResult
  }
  if (options.engine === 'jit' && options.strictEngine)
    throw new IsmaError(options.trace
      ? 'El motor JIT no está disponible con trazado; usa el intérprete.'
      : 'El motor JIT no está disponible para este programa o entorno.')

  const memory = new Map<string, IsmaValue>(session?.memory ?? options.initialMemory)
  const hasTrace = Boolean(options.trace)
  const maxTraceEvents = options.maxTraceEvents ?? MAX_TRACE_EVENTS
  if (!Number.isSafeInteger(maxTraceEvents) || maxTraceEvents < 1 || maxTraceEvents > MAX_TRACE_EVENTS)
    throw new IsmaError(`El límite de traza debe ser un entero entre 1 y ${MAX_TRACE_EVENTS}.`)
  type TraceMemoryBefore = { existed: boolean; value: IsmaValue | undefined }
  const traceFrames: Array<Map<string, TraceMemoryBefore>> = []
  const rememberMemoryBeforeWrite = (name: string): void => {
    if (!hasTrace || traceFrames.length === 0) return
    const existed = memory.has(name)
    const value = memory.get(name)
    for (const frame of traceFrames)
      if (!frame.has(name)) frame.set(name, { existed, value })
  }
  const writeMemory = (name: string, value: IsmaValue): void => {
    rememberMemoryBeforeWrite(name)
    memory.set(name, value)
  }
  const deleteMemory = (name: string): void => {
    rememberMemoryBeforeWrite(name)
    memory.delete(name)
  }
  // las escrituras ya guardaron el estado anterior; al restaurar no contamos
  // la reversión como otra tanda de cambios.
  const restoreMemory = (snapshot: ReadonlyMap<string, IsmaValue>): void => {
    memory.clear()
    for (const [name, value] of snapshot) memory.set(name, value)
  }
  let outputChars = 0
  const constants = new Set(session?.constants)
  const invariants = [...(session?.invariants ?? [])]
  let schemas = new Map(session?.schemas)
  const webComponents = new Map(session?.webComponents)
  const webElementBudget = { count: session?.webElementCount ?? 0 }
  const eventListeners = new Map(
    [...(session?.eventListeners ?? [])].map(([name, listeners]) => [name, [...listeners]]),
  )
  const tests: TestCaseResult[] = []
  const functions = new Map(session?.functions)
  for (const definition of program.functions) {
    const previous = functions.get(definition.name)
    if (commit && previous && previous.parameters.length !== definition.parameters.length) {
      throw new IsmaError(`No se puede cambiar la cantidad de argumentos de la tarea '${definition.name}' en una sesión.`, { line: definition.line })
    }
    functions.set(definition.name, definition)
  }
  const tables = new Map(
    [...(session?.tables ?? [])].map(([name, rows]) => [name, [...rows]]),
  )
  const artifacts: IsmaArtifact[] = (session?.artifacts ?? []).map((artifact) =>
    artifact.kind === 'web' ? { ...artifact, elements: [...artifact.elements] } : artifact,
  )
  const activeIndex = session?.activeWebPage ? session.artifacts.indexOf(session.activeWebPage) : -1
  let activeWebPage: WebPageArtifact | null = activeIndex >= 0 ? artifacts[activeIndex] as WebPageArtifact : null
  let activeWebTemplates: WebElementTemplate[] = [...(session?.activeWebTemplates ?? [])]
  const output: string[] = []
  const write = options.write ?? (() => undefined)
  let callDepth = 0
  const testMemorySnapshots: Array<Map<string, IsmaValue>> = []
  let webSnapshotTaken = false
  const ownership: ArrayOwnership = { owned: new WeakSet(), shared: new WeakSet(), readOnlyDepth: 0 }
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

  let checkingInvariants = false
  const checkInvariants = (line: number): void => {
    // una garantía puede llamar a una tarea; este flag evita que la misma
    // comprobación vuelva a entrar en bucle.
    if (checkingInvariants) return
    checkingInvariants = true
    ownership.readOnlyDepth++
    try {
      for (const inv of invariants) {
        if (!evaluateCondition(inv.condition, line)) {
          throw new IsmaError(`Se rompió la garantía '${inv.description}'.`, {
            line,
            hint: `Esta regla se definió en la línea ${inv.line} con 'Asegura que ${inv.description}'.`,
          })
        }
      }
    } finally {
      ownership.readOnlyDepth--
      checkingInvariants = false
    }
  }

  const setMemory = (name: string, value: IsmaValue, line: number, constant = false): void => {
    if (checkingInvariants)
      throw new IsmaError('Una tarea usada por una garantía no puede modificar la memoria durante su comprobación.', { line })
    guardConstant(name, line)
    const existed = memory.has(name)
    const previous = memory.get(name)
    const wasConstant = constants.has(name)
    writeMemory(name, value)
    if (constant) constants.add(name)
    try {
      checkInvariants(line)
    } catch (error) {
      if (existed) writeMemory(name, previous as IsmaValue)
      else deleteMemory(name)
      if (!wasConstant) constants.delete(name)
      throw error
    }
    // las listas que guardamos son propias; los alias detectados al leer siguen
    // como compartidos y no se mutan en sitio.
    if (Array.isArray(value)) ownership.owned.add(value)
  }

  // al salir restauramos la variable temporal; guardamos la memoria completa
  // por si esa restauración deja alguna garantía incumplida.
  type ScopeSnapshot = { memory: Map<string, IsmaValue>; constants: Set<string>; invariants: typeof invariants }
  const scopeSnapshots: ScopeSnapshot[] = []
  const beginScopedBinding = (): ScopeSnapshot => {
    const snapshot: ScopeSnapshot = { memory: new Map(memory), constants: new Set(constants), invariants: [...invariants] }
    scopeSnapshots.push(snapshot)
    return snapshot
  }
  type SavedBinding = { name: string; existed: boolean; value: IsmaValue | undefined }
  const finishScopedBindings = (snapshot: ScopeSnapshot, bindings: SavedBinding[], line: number): void => {
    scopeSnapshots.pop()
    for (const binding of bindings) {
      if (binding.existed) writeMemory(binding.name, binding.value as IsmaValue)
      else deleteMemory(binding.name)
    }
    try { checkInvariants(line) }
    catch (error) {
      restoreMemory(snapshot.memory)
      constants.clear()
      for (const key of snapshot.constants) constants.add(key)
      invariants.length = 0
      invariants.push(...snapshot.invariants)
      throw error
    }
  }

  const finishScopedBinding = (snapshot: ScopeSnapshot, name: string, existed: boolean, value: IsmaValue | undefined, line: number): void =>
    finishScopedBindings(snapshot, [{ name, existed, value }], line)

  const emitTrace = (event: TraceEvent): void => {
    if (!options.trace || traceStopped) return
    if (traceCount >= maxTraceEvents) {
      traceStopped = true
      options.trace({ kind: 'trace-limit', limit: maxTraceEvents })
      return
    }
    traceCount += 1
    options.trace(event)
  }

  const appendOutput = (text: string, line: number): void => {
    if (output.length >= MAX_OUTPUT_LINES)
      throw new IsmaSandboxError(`La salida superó el límite seguro de ${MAX_OUTPUT_LINES} líneas.`, { line })
    if (outputChars + text.length > MAX_OUTPUT_CHARS)
      throw new IsmaSandboxError(`La salida superó el límite seguro de ${MAX_OUTPUT_CHARS} caracteres.`, { line })
    outputChars += text.length
    output.push(text)
    write(text)
    if (hasTrace) emitTrace({ kind: 'output', text, line, callDepth })
  }

  const memoryChanges = (
    before: ReadonlyMap<string, TraceMemoryBefore>,
  ): TraceMemoryChange[] => {
    const changes: TraceMemoryChange[] = []
    for (const [name, previous] of before) {
      const existedBefore = previous.existed
      const existsAfter = memory.has(name)
      const valueBefore = previous.value
      const valueAfter = memory.get(name)
      if (
        existedBefore === existsAfter &&
        (!existedBefore ||
          valuesEqual(valueBefore as IsmaValue, valueAfter as IsmaValue, true))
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
    if (argumentsList.length !== definition.parameters.length)
      throw new IsmaError(`La tarea '${name}' necesita ${definition.parameters.length} argumento${definition.parameters.length === 1 ? '' : 's'}, pero recibió ${argumentsList.length}.`, { line })
    if (callDepth >= 100) {
      throw new IsmaSandboxError(
        'Se alcanzó el límite seguro de 100 llamadas de tareas anidadas.',
        { line },
      )
    }

    // guardamos aquí las variables tocadas para restaurarlas al salir del marco.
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
        } else if (item.kind === 'try-catch') {
          addAllStores(item.body)
          addAllStores(item.handler)
        } else if (item.kind === 'match') {
          for (const branch of item.cases) addAllStores(branch.body)
        } else if (item.kind === 'event-listen' || item.kind === 'timer' || item.kind === 'test-block') {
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
    const previousConstants = new Set(constants)
    const scopeSnapshot = beginScopedBinding()
    callDepth += 1
    try {
      definition.parameters.forEach((parameter, index) =>
        writeMemory(parameter, argumentsList[index]),
      )
      checkInvariants(line)
      emitTrace({ kind: 'task-start', name, arguments: argumentsList, line, callDepth })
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
      constants.clear()
      for (const name of previousConstants) constants.add(name)
      finishScopedBindings(scopeSnapshot, previousValues.map(previous => ({
        name: previous.parameter, existed: previous.existed, value: previous.value,
      })), line)
    }
  }

  const evaluate = (expression: Expression, line: number): IsmaValue =>
    readExpression(expression, memory, line, callFunction, ownership)

  let evaluateCondition = (condition: ConditionNode, line: number): boolean => {
    if (condition.kind === 'compare') {
      const left = evaluate(condition.left, line)
      let right = evaluate(condition.right, line)
      return compareValues(left, condition.operator, right, line)
    }
    if (condition.kind === 'between') {
      const value = evaluate(condition.value, line)
      return compareValues(value, 'mayor-o-igual', evaluate(condition.min, line), line) &&
        compareValues(value, 'menor-o-igual', evaluate(condition.max, line), line)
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
    // las tareas que comprueban garantías pueden calcular y usar parámetros
    // temporales, pero no cambiar el estado ni producir efectos visibles.
    if (checkingInvariants && (
      instruction.kind === 'print' || instruction.kind === 'file-write' ||
      instruction.kind === 'event-listen' || instruction.kind === 'event-emit' ||
      instruction.kind === 'table-create' || instruction.kind === 'table-insert' ||
      instruction.kind === 'schema-define' || instruction.kind === 'web-component-define' ||
      instruction.kind === 'web-create' || instruction.kind === 'web-add' ||
      instruction.kind === 'game-create' || instruction.kind === 'chart-create' ||
      instruction.kind === 'test-block'
    )) throw new IsmaError('Una tarea usada por una garantía no puede producir efectos durante su comprobación.', { line: instruction.line })
    if (instruction.kind === 'print') {
      const text = renderText(instruction.text, memory, instruction.line)
      appendOutput(text, instruction.line)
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
      setMemory(instruction.name, evaluate(instruction.value, instruction.line), instruction.line, instruction.constant)
      return undefined
    }
    if (instruction.kind === 'invariant') {
      if (checkingInvariants) throw new IsmaError('Una tarea usada por una garantía no puede añadir garantías durante su comprobación.', { line: instruction.line })
      let valid: boolean
      checkingInvariants = true
      try { valid = evaluateCondition(instruction.condition, instruction.line) }
      finally { checkingInvariants = false }
      if (!valid) {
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
            : 'Ha ocurrido un error interno.'
        const errorVar = instruction.errorName
        const hadPrev = errorVar ? memory.has(errorVar) : false
        const prevVal = errorVar ? memory.get(errorVar) : undefined
        const scopeSnapshot = errorVar ? beginScopedBinding() : undefined
        try {
          if (errorVar) setMemory(errorVar, errMessage, instruction.line)
          return executeMany(instruction.handler)
        } finally {
          if (errorVar && scopeSnapshot)
            finishScopedBinding(scopeSnapshot, errorVar, hadPrev, prevVal, instruction.line)
        }
      }
    }
    if (instruction.kind === 'test-block') {
      const memSnapshot = new Map(memory)
      const constSnapshot = new Set(constants)
      const invSnapshot = [...invariants]
      const tableSnapshot = new Map([...tables].map(([name, rows]) => [name, rows.map((row) => cloneRecord(row))]))
      const schemaSnapshot = new Map(schemas)
      const componentSnapshot = new Map(webComponents)
      const listenerSnapshot = new Map([...eventListeners].map(([name, listeners]) => [name, [...listeners]]))
      const artifactSnapshot = artifacts.map((artifact) => artifact.kind === 'web' ? { ...artifact, elements: [...artifact.elements] } : artifact)
      const activePageIndex = activeWebPage ? artifacts.indexOf(activeWebPage) : -1
      const webCountSnapshot = webElementBudget.count
      const webTemplateSnapshot = [...activeWebTemplates]
      testMemorySnapshots.push(memSnapshot)
      try {
        executeMany(instruction.body)
        tests.push({
          name: instruction.name,
          passed: true,
          line: instruction.line,
        })
        const summary = `[OK] Prueba '${instruction.name}' superada.`
        appendOutput(summary, instruction.line)
      } catch (err) {
        if (err instanceof IsmaSandboxError) throw err
        const msg =
          err instanceof IsmaError
            ? err.message
            : 'Ha ocurrido un error interno.'
        tests.push({
          name: instruction.name,
          passed: false,
          message: msg,
          line: instruction.line,
        })
        const summary = `[FALLO] Prueba '${instruction.name}': ${msg}`
        appendOutput(summary, instruction.line)
      } finally {
        restoreMemory(memSnapshot)
        constants.clear()
        for (const c of constSnapshot) constants.add(c)
        invariants.length = 0
        invariants.push(...invSnapshot)
        tables.clear()
        for (const [name, rows] of tableSnapshot) tables.set(name, rows)
        schemas = schemaSnapshot
        webComponents.clear()
        for (const [name, component] of componentSnapshot) webComponents.set(name, component)
        eventListeners.clear()
        for (const [name, listeners] of listenerSnapshot) eventListeners.set(name, listeners)
        artifacts.length = 0
        for (const artifact of artifactSnapshot) artifacts.push(artifact)
        activeWebPage = activePageIndex >= 0 ? artifactSnapshot[activePageIndex] as WebPageArtifact : null
        webElementBudget.count = webCountSnapshot
        activeWebTemplates = webTemplateSnapshot
        testMemorySnapshots.pop()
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
          matched = compareValues(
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
        const hasField = Object.keys(target).some(
          (k) => normalizeText(k) === normalizeText(spec.name),
        )
        if (!hasField) {
          throw new IsmaError(
            `El esquema '${instruction.schemaName}' exige el campo '${spec.name}', pero no existe.`,
            { line: instruction.line },
          )
        }
        const val = readField(target, spec.name, instruction.line)
        const typeOk =
          (spec.type === 'texto' && typeof val === 'string') ||
          (spec.type === 'numero' && typeof val === 'number' && Number.isFinite(val)) ||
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
        for (const constraint of [...(spec.constraint ? [spec.constraint] : []), ...(spec.additionalConstraints ?? [])]) {
          const right = evaluate(constraint.value, instruction.line)
          if (
            !compareValues(val, constraint.operator, right, instruction.line)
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
        const rows = tables.get(instruction.source.name) as IsmaRecord[]
        const copiedRows: IsmaValue[] = []
        for (const row of rows) {
          consumeStep(instruction.line)
          const copy = Object.create(null) as Record<string, IsmaValue>
          for (const key of Object.keys(row)) {
            consumeStep(instruction.line, true)
            copy[key] = row[key]
          }
          copiedRows.push(copy)
        }
        currentVal = copiedRows
      } else {
        currentVal = evaluate(instruction.source, instruction.line)
      }
      if (!Array.isArray(currentVal)) {
        throw new IsmaError(
          'Una tubería "Toma" solo puede procesar una lista o una tabla.',
          { line: instruction.line },
        )
      }
      // copiar la lista también cuesta pasos; lo contamos aunque no haya filtros
      // ni ordenación después.
      let items: IsmaValue[] = []
      for (const item of currentVal) {
        consumeStep(instruction.line)
        items.push(item)
      }
      for (const step of instruction.steps) {
        if (step.kind === 'filter') {
          items = items.filter((item) => {
            const scopeSnapshot = beginScopedBinding()
            const savedKeys: Array<{
              key: string
              existed: boolean
              prev: IsmaValue | undefined
            }> = []
            const bindTemp = (k: string, v: IsmaValue) => {
              guardConstant(k, instruction.line)
              savedKeys.push({
                key: k,
                existed: memory.has(k),
                prev: memory.get(k),
              })
              writeMemory(k, v)
            }
            try {
              consumeStep(instruction.line)
              const outerNames = new Set(memory.keys())
              const alias = step.alias ?? 'elemento'
              bindTemp(alias, item)
              // el alias siempre representa el elemento completo. sin alias, mantenemos
              // la forma antigua salvo que un campo choque con la memoria exterior;
              // en ese caso hay que consultar el campo con el prefijo del elemento.
              if (
                !step.alias && item !== null &&
                !Array.isArray(item) &&
                typeof item === 'object'
              ) {
                for (const [k, v] of Object.entries(item)) {
                  consumeStep(instruction.line)
                  const fieldName = normalizeMemoryName(k)
                  if (fieldName === alias) continue
                  if (outerNames.has(fieldName)) guardConstant(fieldName, instruction.line)
                  else bindTemp(fieldName, v)
                }
              }
              checkInvariants(instruction.line)
              return evaluateCondition(step.condition, instruction.line)
            } finally {
              finishScopedBindings(scopeSnapshot, savedKeys.reverse().map(saved => ({
                name: saved.key, existed: saved.existed, value: saved.prev,
              })), instruction.line)
            }
          })
        } else if (step.kind === 'sort') {
          const dir = step.direction === 'desc' ? -1 : 1
          // leemos las claves antes de ordenar para validar incluso listas de un elemento.
          const keyed = items.map((value) => {
            consumeStep(instruction.line, Boolean(step.field))
            if (!step.field) return { value, key: value }
            return { value, key: readField(value, step.field, instruction.line) }
          })
          const typeRank = (value: IsmaValue): number =>
            value === null ? 0 : typeof value === 'boolean' ? 1 :
            typeof value === 'number' ? 2 : typeof value === 'string' ? 3 :
            Array.isArray(value) ? 4 : 5
          keyed.sort((a, b) => {
            consumeStep(instruction.line, true)
            const va = a.key, vb = b.key
            const rank = typeRank(va) - typeRank(vb)
            if (rank) return rank * dir
            if (typeof va === 'number' && typeof vb === 'number') {
              if (Number.isNaN(va)) return (Number.isNaN(vb) ? 0 : -1) * dir
              if (Number.isNaN(vb)) return dir
              return (va < vb ? -1 : va > vb ? 1 : 0) * dir
            }
            if (typeof va === 'boolean' && typeof vb === 'boolean') return (Number(va) - Number(vb)) * dir
            const left = displayValue(va), right = displayValue(vb)
            const localized = left.localeCompare(right, 'es')
            checkTimeLimit(instruction.line)
            return (localized || (left < right ? -1 : left > right ? 1 : 0)) * dir
          })
          items = keyed.map(({ value }) => {
            consumeStep(instruction.line)
            return value
          })
        } else if (step.kind === 'take') {
          let n = evaluate(step.count, instruction.line)
          if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
            throw new IsmaError(
              'La cantidad en "toma" debe ser un número entero mayor o igual a 0.',
              { line: instruction.line },
            )
          }
          const taken: IsmaValue[] = []
          const end = Math.min(items.length, n)
          for (let index = 0; index < end; index++) {
            consumeStep(instruction.line)
            taken.push(items[index])
          }
          items = taken
        } else if (step.kind === 'skip') {
          const n = evaluate(step.count, instruction.line)
          if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
            throw new IsmaError(
              'La cantidad en "salta" debe ser un número entero mayor o igual a 0.',
              { line: instruction.line },
            )
          }
          const skipped: IsmaValue[] = []
          for (let index = Math.min(items.length, n); index < items.length; index++) {
            consumeStep(instruction.line)
            skipped.push(items[index])
          }
          items = skipped
        } else if (step.kind === 'map-field') {
          items = items.map((item) => {
            consumeStep(instruction.line)
            return readField(item, step.field, instruction.line)
          })
        } else if (step.kind === 'reverse') {
          for (let left = 0, right = items.length - 1; left < right; left++, right--) {
            consumeStep(instruction.line)
            const value = items[left]
            items[left] = items[right]
            items[right] = value
          }
        }
      }
      guardConstant(instruction.targetName, instruction.line)
      setMemory(instruction.targetName, items, instruction.line)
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
      if (callDepth >= MAX_CALL_DEPTH) {
        throw new IsmaSandboxError(`Se alcanzó el límite seguro de ${MAX_CALL_DEPTH} llamadas de tareas o eventos anidados.`, { line: instruction.line })
      }
      const listeners = [...(eventListeners.get(instruction.eventName) ?? [])]
      const payloadVal = instruction.payload
        ? evaluate(instruction.payload, instruction.line)
        : undefined
      callDepth += 1
      try {
        for (const listener of listeners) {
          const hadPrev = listener.payloadName ? memory.has(listener.payloadName) : false
          const prevVal = listener.payloadName ? memory.get(listener.payloadName) : undefined
          const scopeSnapshot = listener.payloadName ? beginScopedBinding() : undefined
          try {
            if (listener.payloadName) {
              guardConstant(listener.payloadName, instruction.line)
              setMemory(listener.payloadName, payloadVal ?? null, instruction.line)
            }
            // devuelve sale del manejador, no de la tarea que emitió el evento.
            executeMany(listener.body)
          } finally {
            if (listener.payloadName && scopeSnapshot)
              finishScopedBinding(scopeSnapshot, listener.payloadName, hadPrev, prevVal, instruction.line)
          }
        }
      } finally {
        callDepth -= 1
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
      if (tables.has(instruction.name)) throw new IsmaError(`Ya existe la tabla '${instruction.name}'.`, { line: instruction.line })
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
        throw new IsmaSandboxError(
          `La tabla '${instruction.table}' alcanzó su límite de registros.`,
          { line: instruction.line },
        )
      }
      rows.push(cloneRecord(value))
      return undefined
    }
    if (instruction.kind === 'table-query') {
      guardConstant(instruction.targetName, instruction.line)
      const rows = tables.get(instruction.table)
      if (!rows) {
        throw new IsmaError(`No existe la tabla '${instruction.table}'.`, {
          line: instruction.line,
          hint: `Primero escribe 'Crea una tabla ${instruction.table}'.`,
        })
      }
      if (!instruction.field || !instruction.operator || !instruction.value) {
        setMemory(instruction.targetName, rows.map((row) => cloneRecord(row)), instruction.line)
        return undefined
      }
      const targetVal = evaluate(instruction.value, instruction.line)
      const filtered = rows.filter((row) => {
        const matches = Object.keys(row).filter(
          (key) => normalizeText(key) === normalizeText(instruction.field!),
        )
        if (matches.length === 0) return false
        return compareValues(
          readField(row, instruction.field!, instruction.line),
          instruction.operator!,
          targetVal,
          instruction.line,
        )
      })
      setMemory(instruction.targetName, filtered.map((row) => cloneRecord(row)), instruction.line)
      return undefined
    }
    if (instruction.kind === 'web-create') {
      webSnapshotTaken = true
      const templates: WebElementTemplate[] = []
      expandWebElements(instruction.elements, webComponents, memory, instruction.line,
        new Set(), 0, webElementBudget, templates)
      const expandedElements = renderWebTemplates(templates)
      const initialState = buildInitialWebState(memory)
      const page: WebPageArtifact = {
        kind: 'web',
        title: interpolateBraces(instruction.title, memory, instruction.line, false),
        theme: instruction.theme,
        accent: instruction.accent,
        elements: expandedElements,
        ...(Object.keys(initialState).length > 0 ? { initialState } : {}),
      }
      activeWebPage = page
      activeWebTemplates = templates
      artifacts.push(page)
      const summary = `Página web '${page.title}' lista (${page.elements.length} ${page.elements.length === 1 ? 'elemento' : 'elementos'}).`
      appendOutput(summary, instruction.line)
      return undefined
    }
    if (instruction.kind === 'web-add') {
      webSnapshotTaken = true
      const added: WebElementTemplate[] = []
      expandWebElements([instruction.element], webComponents, memory, instruction.line,
        new Set(), 0, webElementBudget, added)
      const combined = [...activeWebTemplates, ...added]
      const elements = renderWebTemplates(combined)
      if (!activeWebPage) {
        activeWebPage = {
          kind: 'web', title: 'Mi página en IsmaCode', theme: 'claro', accent: '#e11d48',
          elements: [], initialState: buildInitialWebState(memory),
        }
        artifacts.push(activeWebPage)
      }
      const latestState = buildInitialWebState(memory)
      activeWebPage.initialState = { ...latestState, ...activeWebPage.initialState }
      activeWebTemplates = combined
      activeWebPage.elements = elements
      return undefined
    }
    if (instruction.kind === 'game-create') {
      artifacts.push(instruction.spec)
      const summary = `Videojuego '${instruction.spec.title}' listo para jugar (${instruction.spec.width}×${instruction.spec.height}).`
      appendOutput(summary, instruction.line)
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
      const title = interpolateBraces(instruction.title, memory, instruction.line, false)
      artifacts.push({
        kind: 'chart',
        title,
        chartType: instruction.chartType,
        items,
      })
      const summary = `Gráfico '${title}' creado con ${items.length} datos.`
      appendOutput(summary, instruction.line)
      return undefined
    }
    if (instruction.kind === 'add-field') {
      guardConstant(instruction.name, instruction.line)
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
        throw new IsmaSandboxError(
          `El objeto '${instruction.name}' ha alcanzado el límite de ${MAX_OBJECT_FIELDS} campos.`,
          {
            line: instruction.line,
          },
        )
      }
      const value = evaluate(instruction.value, instruction.line)
      let updated = cloneRecord(current)
      updated[instruction.field] = value
      setMemory(instruction.name, updated, instruction.line)
      return undefined
    }
    if (instruction.kind === 'set-field') {
      guardConstant(instruction.name, instruction.line)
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
      const matches = Object.hasOwn(current, instruction.field)
        ? [instruction.field]
        : Object.keys(current).filter((key) => normalizeText(key) === normalizeText(instruction.field))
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
      setMemory(instruction.name, updated, instruction.line)
      return undefined
    }
    if (instruction.kind === 'set-index') {
      guardConstant(instruction.name, instruction.line)
      if (!memory.has(instruction.name)) {
        throw new IsmaError(`Todavía no has guardado '${instruction.name}'.`, {
          line: instruction.line,
          hint: `Antes de actualizar elementos, escribe 'Guarda ${instruction.name} como una lista'.`,
        })
      }
      const current = memory.get(instruction.name) as IsmaValue
      if (!Array.isArray(current))
        throw new IsmaError(`'${instruction.name}' no es una lista.`, {
          line: instruction.line,
        })
      if (current.length === 0)
        throw new IsmaError(
          `La lista '${instruction.name}' está vacía y no tiene elementos para actualizar.`,
          { line: instruction.line },
        )
      const position = evaluate(instruction.position, instruction.line)
      if (
        typeof position !== 'number' ||
        !Number.isInteger(position) ||
        position < 1
      )
        throw new IsmaError(
          'La posición de un elemento debe ser un número entero a partir de 1.',
          { line: instruction.line },
        )
      if (position > current.length)
        throw new IsmaError(
          `La lista solo tiene ${current.length} ${current.length === 1 ? 'elemento' : 'elementos'}; no existe la posición ${position}.`,
          { line: instruction.line },
        )
      const value = evaluate(instruction.value, instruction.line)
      const updated = [...current]
      updated[position - 1] = value
      ownership.owned.add(updated)
      setMemory(instruction.name, updated, instruction.line)
      return undefined
    }
    if (instruction.kind === 'remove-field') {
      guardConstant(instruction.name, instruction.line)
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
      const matches = Object.hasOwn(current, instruction.field)
        ? [instruction.field]
        : Object.keys(current).filter((key) => normalizeText(key) === normalizeText(instruction.field))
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
      setMemory(instruction.name, cloneRecord(current, matches[0]), instruction.line)
      return undefined
    }
    if (instruction.kind === 'file-read') {
      guardConstant(instruction.name, instruction.line)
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
      setMemory(instruction.name, instruction.format === 'json' ? parseJson(contents, instruction.line, 'archivo') : contents, instruction.line)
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
          ? `${boundedJsonStringify(value, true)}\n`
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
      setMemory(instruction.name, calculate(current, instruction.operator, value, instruction.line), instruction.line)
      return undefined
    }
    if (instruction.kind === 'append') {
      guardConstant(instruction.name, instruction.line)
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
          throw new IsmaSandboxError(
            `La lista '${instruction.name}' ha alcanzado el límite de ${MAX_LIST_ITEMS} elementos.`,
            {
              line: instruction.line,
            },
          )
        }
        // las listas que nadie comparte se mutan en sitio; antes guardamos
        // una copia de cada valor que todavía apunta al anterior; así un test
        // o ámbito paga una sola copia, no una por cada añade.
        if (!commit && !hasTrace && !webSnapshotTaken && !checkingInvariants &&
            memory.get(instruction.name) === current && ownership.owned.has(current) && !ownership.shared.has(current)) {
          const preserveSnapshot = (snapshot: Map<string, IsmaValue>): void => {
            for (const [key, previous] of snapshot) {
              if (previous === current) {
                const copy = [...current]
                snapshot.set(key, copy)
                ownership.owned.add(copy)
              }
            }
          }
          for (const snapshot of scopeSnapshots) preserveSnapshot(snapshot.memory)
          for (const snapshot of testMemorySnapshots) preserveSnapshot(snapshot)
          const previousLength = current.length
          current.push(value)
          try {
            if (invariants.length > 0) checkInvariants(instruction.line)
          } catch (error) {
            current.length = previousLength
            throw error
          }
        } else {
          const updated = [...current, value]
          ownership.owned.add(updated)
          setMemory(instruction.name, updated, instruction.line)
        }
      } else {
        setMemory(instruction.name, calculate(current, 'sumar', value, instruction.line), instruction.line)
      }
      return undefined
    }
    if (instruction.kind === 'remove') {
      guardConstant(instruction.name, instruction.line)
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
        setMemory(instruction.name, current.filter((_, itemIndex) => itemIndex !== index), instruction.line)
      return undefined
    }
    if (instruction.kind === 'range-loop') {
      guardConstant(instruction.itemName, instruction.line)
      const from = evaluate(instruction.from, instruction.line)
      const to = evaluate(instruction.to, instruction.line)
      if (
        typeof from !== 'number' ||
        typeof to !== 'number' ||
        !Number.isSafeInteger(from) ||
        !Number.isSafeInteger(to)
      ) {
        throw new IsmaError('Para contar necesito dos números enteros seguros.', {
          line: instruction.line,
        })
      }
      const step = from <= to ? 1 : -1
      const total = Math.abs(to - from) + 1
      if (total > MAX_WHILE_ITERATIONS) {
        throw new IsmaSandboxError(
          `El conteo supera el límite seguro de ${MAX_WHILE_ITERATIONS} pasos.`,
          { line: instruction.line },
        )
      }
      const hadPrev = memory.has(instruction.itemName)
      const prevVal = memory.get(instruction.itemName)
      const scopeSnapshot = beginScopedBinding()
      try {
        for (let i = 0; i < total; i += 1) {
          consumeStep(instruction.line)
          let val = from + i * step
          emitTrace({
            kind: 'iteration',
            loop: 'range',
            index: i + 1,
            total,
            line: instruction.line,
            callDepth,
          })
          setMemory(instruction.itemName, val, instruction.line)
          let result = executeMany(instruction.body)
          if (result !== undefined) return result
        }
      } finally {
        finishScopedBinding(scopeSnapshot, instruction.itemName, hadPrev, prevVal, instruction.line)
      }
      return undefined
    }
    if (instruction.kind === 'for-each') {
      guardConstant(instruction.itemName, instruction.line)
      let source = evaluate(instruction.source, instruction.line)
      if (!Array.isArray(source))
        throw new IsmaError('Solo puedo recorrer una lista.', {
          line: instruction.line,
        })
      let hadPreviousValue = memory.has(instruction.itemName)
      const previousValue = memory.get(instruction.itemName)
      const scopeSnapshot = beginScopedBinding()
      try {
        let items = [...source]
        for (const [index, item] of items.entries()) {
          consumeStep(instruction.line)
          emitTrace({
            kind: 'iteration',
            loop: 'for-each',
            index: index + 1,
            total: items.length,
            line: instruction.line,
            callDepth,
          })
          if (Array.isArray(item)) ownership.shared.add(item)
          setMemory(instruction.itemName, item, instruction.line)
          const result = executeMany(instruction.body)
          if (result !== undefined) return result
        }
      } finally {
        finishScopedBinding(scopeSnapshot, instruction.itemName, hadPreviousValue, previousValue, instruction.line)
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
        throw new IsmaSandboxError(
          'La repetición supera el límite seguro de 100000 veces.',
          { line: instruction.line },
        )
      }
      for (let index = 0; index < times; index += 1) {
        consumeStep(instruction.line)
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
        consumeStep(instruction.line)
        iteration += 1
        if (iteration > MAX_WHILE_ITERATIONS) {
          throw new IsmaSandboxError(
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

  const checkTimeLimit = (line: number): void => {
    if (maxTimeMs !== undefined && Date.now() - startTime > maxTimeMs) {
      throw new IsmaSandboxError(
        `El programa superó el tiempo máximo de ${maxTimeMs} ms en modo aislado.`,
        { line },
      )
    }
  }

  const consumeStep = (line: number, checkTime = false): void => {
    stepsExecuted += 1
    if (stepsExecuted > maxSteps) {
      throw new IsmaSandboxError(
        `El programa superó el límite seguro de ${maxSteps} pasos de ejecución.`,
        { line, hint: 'Revisa si hay un bucle infinito o divide el trabajo en pasos más pequeños.' },
      )
    }
    if (maxTimeMs !== undefined && (checkTime || stepsExecuted % 250 === 0)) checkTimeLimit(line)
  }

  const execute = (instruction: Instruction): IsmaValue | undefined => {
    consumeStep(instruction.line)
    if (!hasTrace || traceStopped) {
      return executeInstruction(instruction)
    }
    const depth = callDepth
    const before = new Map<string, TraceMemoryBefore>()
    emitTrace({
      kind: 'instruction-start',
      instructionKind: instruction.kind,
      line: instruction.line,
      callDepth: depth,
    })
    traceFrames.push(before)
    let frameActive = true
    try {
      const result = executeInstruction(instruction)
      traceFrames.pop()
      frameActive = false
      emitTrace({
        kind: 'instruction-end',
        instructionKind: instruction.kind,
        line: instruction.line,
        callDepth: depth,
        memoryChanges: traceStopped || traceCount >= maxTraceEvents ? [] : memoryChanges(before),
      })
      return result
    } catch (error) {
      if (frameActive) traceFrames.pop()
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
  if (commit) commit({ memory, constants, invariants, schemas, webComponents,
    webElementCount: webElementBudget.count, eventListeners, functions, tables,
    artifacts, activeWebPage, activeWebTemplates })
  return {
    engineUsed: 'interpreter',
    output,
    memory,
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(tests.length > 0 ? { tests } : {}),
  }
}
