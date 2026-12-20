import path from 'node:path'
import { buildStandaloneDesktopHtml } from '../ismacode/desktop.js'
import {
  exportProgramToJavaScript,
  IsmaError,
  parseProgram,
  executeProgram,
} from '../ismacode/interpreter.js'
import { expandRegistryPackages } from '../ismacode/registry.js'
import { boundedJsonStringify } from '../ismacode/text.js'
import type {
  IsmaArtifact,
  IsmaValue,
  TestCaseResult,
  TraceEvent,
  TraceMemoryChange,
} from '../ismacode/types.js'

// límite de pasos y tiempo para que un bucle no congele la pestaña.
export const MAX_SOURCE_LENGTH = 100_000
export const MAX_WEB_TRACE_EVENTS = 1_000
export const MAX_PLAYGROUND_RESPONSE_BYTES = 384_000
const MAX_OUTPUT_LINES = 2_000
const MAX_OUTPUT_RESPONSE_BYTES = 150_000
const MAX_TEST_RESULTS = 500
const MAX_TEST_RESPONSE_BYTES = 100_000
const MAX_ARTIFACT_RESPONSE_BYTES = 180_000
const MAX_TEXT_LENGTH = 2_000
const MAX_EXPORTED_JS_LENGTH = 100_000
const MAX_DESKTOP_HTML_LENGTH = 40_000
const MAX_VALUE_ITEMS = 50
const MAX_ARTIFACT_ITEMS = 2_000
const MAX_VALUE_DEPTH = 10

const DEMO_FILES: Readonly<Record<string, string>> = {
  'perfil.json':
    '{"nombre":"IsmaCode","versión":"1.0.0","estable":true,"notas":null}',
}

export type PlaygroundSuccess = {
  output: string[]
  outputTruncated?: true
  artifacts?: IsmaArtifact[]
  artifactsOmitted?: true
  tests?: TestCaseResult[]
  testsTruncated?: true
  exportedJs?: string
  exportedJsOmitted?: true
  desktopHtml?: string
  desktopHtmlOmitted?: true
  memorySnapshot?: Record<string, IsmaValue>
  trace?: TraceEvent[]
  traceTruncated?: true
  responseTruncated?: true
}

export type PlaygroundFailure = {
  error: string
  trace?: TraceEvent[]
  traceTruncated?: true
  responseTruncated?: true
}

export type PlaygroundResponse = {
  status: 200 | 400 | 422
  body: PlaygroundSuccess | PlaygroundFailure
}

function shorten(text: string): string {
  return text.length <= MAX_TEXT_LENGTH
    ? text
    : `${text.slice(0, MAX_TEXT_LENGTH)}…`
}
type SanitizeBudget = { remaining: number; chars: number; seen: WeakSet<object> }
function createSanitizeBudget(): SanitizeBudget {
  return { remaining: 10_000, chars: 250_000, seen: new WeakSet() }
}
function shortenBudgeted(value: string, budget: SanitizeBudget): string {
  const shortened = shorten(value)
  const cost = JSON.stringify(shortened).length
  if (cost > budget.chars) { budget.chars = 0; return '… valor abreviado por seguridad' }
  budget.chars -= cost
  return shortened
}
function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8')
}
function boundedOutput(lines: string[]): { output: string[]; truncated: boolean } {
  const output: string[] = []
  let bytes = 2
  let truncated = lines.length > MAX_OUTPUT_LINES
  for (const line of lines.slice(0, MAX_OUTPUT_LINES)) {
    const text = shorten(line)
    const cost = jsonByteLength(text) + (output.length ? 1 : 0)
    if (bytes + cost > MAX_OUTPUT_RESPONSE_BYTES) {
      truncated = true
      break
    }
    output.push(text)
    bytes += cost
    if (text !== line) truncated = true
  }
  if (output.length < Math.min(lines.length, MAX_OUTPUT_LINES)) truncated = true
  return { output, truncated }
}
function boundedTests(tests: TestCaseResult[] | undefined): {
  tests?: TestCaseResult[]
  truncated: boolean
} {
  if (!tests?.length) return { truncated: false }
  const output: TestCaseResult[] = []
  let bytes = 2
  let truncated = false
  for (const test of tests) {
    if (output.length >= MAX_TEST_RESULTS) { truncated = true; break }
    const safe: TestCaseResult = {
      name: shorten(test.name),
      passed: test.passed,
      ...(test.message !== undefined ? { message: shorten(test.message) } : {}),
      line: test.line,
    }
    const cost = jsonByteLength(safe) + (output.length ? 1 : 0)
    if (bytes + cost > MAX_TEST_RESPONSE_BYTES) { truncated = true; break }
    output.push(safe)
    bytes += cost
  }
  if (output.length < tests.length) truncated = true
  return { ...(output.length ? { tests: output } : {}), truncated }
}
function fitPlaygroundResponse(response: PlaygroundResponse): PlaygroundResponse {
  if (jsonByteLength(response) <= MAX_PLAYGROUND_RESPONSE_BYTES) return response
  if (response.status === 200 && 'output' in response.body) {
    const body = response.body
    const output = boundedOutput(body.output)
    return {
      status: 200,
      body: {
        output: output.output,
        ...(body.outputTruncated || output.truncated ? { outputTruncated: true as const } : {}),
        ...(body.artifacts?.length || body.artifactsOmitted ? { artifactsOmitted: true as const } : {}),
        ...(body.tests?.length || body.testsTruncated ? { testsTruncated: true as const } : {}),
        ...(body.exportedJs !== undefined || body.exportedJsOmitted ? { exportedJsOmitted: true as const } : {}),
        ...(body.desktopHtml !== undefined || body.desktopHtmlOmitted ? { desktopHtmlOmitted: true as const } : {}),
        ...(body.trace !== undefined || body.traceTruncated ? { traceTruncated: true as const } : {}),
        responseTruncated: true,
      },
    }
  }
  return {
    status: response.status,
    body: {
      error: shorten('error' in response.body ? response.body.error : 'La respuesta superó el límite seguro.'),
      ...(response.body.trace !== undefined || response.body.traceTruncated
        ? { traceTruncated: true as const }
        : {}),
      responseTruncated: true,
    },
  }
}
export function sanitizeValue(
  value: IsmaValue,
  depth = 0,
  budget: SanitizeBudget = createSanitizeBudget(),
): IsmaValue {
  if (--budget.remaining < 0 || budget.chars <= 0) return '… valor abreviado por seguridad'
  if (typeof value === 'string') return shortenBudgeted(value, budget)
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_VALUE_DEPTH) return '… valor abreviado por seguridad'
  if (budget.seen.has(value)) return '… referencia repetida'
  budget.seen.add(value)
  if (Array.isArray(value)) {
    const items: IsmaValue[] = []
    for (let i = 0; i < Math.min(value.length, MAX_VALUE_ITEMS); i++) {
      if (budget.remaining <= 0 || budget.chars <= 0) { items.push('… valor abreviado por seguridad'); break }
      items.push(sanitizeValue(value[i], depth + 1, budget))
    }
    if (value.length > MAX_VALUE_ITEMS) items.push(`… ${value.length - MAX_VALUE_ITEMS} elementos más`)
    return items
  }
  const sanitized: Record<string, IsmaValue> = Object.create(null) as Record<string, IsmaValue>
  let count = 0
  let omitted = false
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    if (count >= MAX_VALUE_ITEMS) { omitted = true; break }
    if (budget.remaining <= 0 || budget.chars <= 0) { sanitized['…'] = 'valor abreviado por seguridad'; omitted = true; break }
    const safeKey = shortenBudgeted(key, budget)
    sanitized[safeKey] = sanitizeValue(value[key], depth + 1, budget)
    count += 1
  }
  if (omitted) sanitized['…'] = 'campos omitidos por seguridad'
  return sanitized
}

function sanitizeArtifactValue(
  value: unknown,
  budget: SanitizeBudget,
  active: WeakSet<object> = new WeakSet(),
  depth = 0,
): unknown {
  if (--budget.remaining < 0 || budget.chars <= 0 || depth > MAX_VALUE_DEPTH)
    throw new Error('El artefacto supera el límite de saneado.')
  if (typeof value === 'string') return shortenBudgeted(value, budget)
  if (value === null || typeof value !== 'object') return value
  if (active.has(value)) throw new Error('El artefacto contiene una referencia circular.')
  active.add(value)
  try {
    if (Array.isArray(value)) {
      if (value.length > MAX_ARTIFACT_ITEMS) throw new Error('El artefacto contiene demasiados elementos.')
      return value.map(item => sanitizeArtifactValue(item, budget, active, depth + 1))
    }
    const keys: string[] = []
    let overflow = false
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue
      if (keys.length >= MAX_ARTIFACT_ITEMS) { overflow = true; break }
      keys.push(key)
    }
    if (overflow) throw new Error('El artefacto contiene demasiados campos.')
    const sanitized: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of keys) {
      const safeKey = shortenBudgeted(key, budget)
      if (Object.hasOwn(sanitized, safeKey)) throw new Error('Dos campos coinciden al sanear el artefacto.')
      sanitized[safeKey] = sanitizeArtifactValue((value as Record<string, unknown>)[key], budget, active, depth + 1)
    }
    return sanitized
  } finally {
    active.delete(value)
  }
}

function sanitizeMemoryChange(change: TraceMemoryChange, budget: SanitizeBudget): TraceMemoryChange {
  return {
    ...change,
    name: shortenBudgeted(change.name, budget),
    valueBefore:
      change.valueBefore === undefined
        ? undefined
        : sanitizeValue(change.valueBefore, 0, budget),
    valueAfter:
      change.valueAfter === undefined
        ? undefined
        : sanitizeValue(change.valueAfter, 0, budget),
  }
}

function sanitizeTraceEvent(event: TraceEvent, budget: SanitizeBudget): TraceEvent {
  if (event.kind === 'instruction-end') {
    return {
      ...event,
      memoryChanges: event.memoryChanges.slice(0, MAX_VALUE_ITEMS).map(change => sanitizeMemoryChange(change, budget)),
    }
  }
  if (event.kind === 'task-start') {
    return {
      ...event,
      name: shortenBudgeted(event.name, budget),
      arguments: event.arguments.slice(0, MAX_VALUE_ITEMS).map((argument) => sanitizeValue(argument, 0, budget)),
    }
  }
  if (event.kind === 'task-end') {
    return {
      ...event,
      name: shortenBudgeted(event.name, budget),
      result:
        event.result === undefined ? undefined : sanitizeValue(event.result, 0, budget),
    }
  }
  if (event.kind === 'output') return { ...event, text: shortenBudgeted(event.text, budget) }
  if (event.kind === 'error')
    return { ...event, message: shortenBudgeted(event.message, budget) }
  return event
}
function validatedRequest(
  body: unknown,
):
  | { source: string; trace: boolean; includeExport: boolean }
  | PlaygroundResponse {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      status: 400,
      body: { error: 'La solicitud no contiene datos válidos.' },
    }
  }
  const request = body as Record<string, unknown>
  if (typeof request.source !== 'string') {
    return {
      status: 400,
      body: { error: 'Falta el programa que quieres ejecutar.' },
    }
  }
  if (request.trace !== undefined && typeof request.trace !== 'boolean') {
    return {
      status: 400,
      body: { error: 'El modo de explicación debe ser verdadero o falso.' },
    }
  }
  if (
    request.includeExport !== undefined &&
    typeof request.includeExport !== 'boolean'
  ) {
    return {
      status: 400,
      body: { error: 'La opción de exportación debe ser verdadero o falso.' },
    }
  }
  if (request.source.length > MAX_SOURCE_LENGTH) {
    return {
      status: 400,
      body: {
        error: `El programa supera el límite de ${MAX_SOURCE_LENGTH} caracteres.`,
      },
    }
  }
  return {
    source: request.source,
    trace: request.trace === true,
    includeExport: request.includeExport === true,
  }
}

export function executePlaygroundRequest(body: unknown, expandPackages: (source: string) => string = expandRegistryPackages): PlaygroundResponse {
  const request = validatedRequest(body)
  if ('status' in request) return request

  const trace: TraceEvent[] = []
  let traceTruncated = false
  const traceBudget = createSanitizeBudget()
  const captureTrace = request.trace
    ? (event: TraceEvent) => {
        if (trace.length < MAX_WEB_TRACE_EVENTS && traceBudget.remaining > 0 && traceBudget.chars > 0) {
          const eventTruncated =
            (event.kind === 'instruction-end' && event.memoryChanges.length > MAX_VALUE_ITEMS) ||
            (event.kind === 'task-start' && event.arguments.length > MAX_VALUE_ITEMS)
          trace.push(sanitizeTraceEvent(event, traceBudget))
          if (eventTruncated || traceBudget.chars <= 0) traceTruncated = true
        } else {
          traceTruncated = true
          if (event.kind === 'trace-limit' && trace.length)
            trace[trace.length - 1] = sanitizeTraceEvent(event, traceBudget)
        }
      }
    : undefined

  try {
    const expandedSource = expandPackages(request.source)
    const program = parseProgram(expandedSource)
    const result = executeProgram(program, {
      files: {
        readText(filePath) {
          const normalizedPath = path.normalize(filePath)
          if (Object.hasOwn(DEMO_FILES, normalizedPath)) return DEMO_FILES[normalizedPath]
          throw new Error('el archivo no existe en el entorno de prueba')
        },
        writeText() {
          throw new Error('el entorno de prueba no permite escribir archivos')
        },
      },
      trace: captureTrace,
      maxTraceEvents: MAX_WEB_TRACE_EVENTS,
      maxTimeMs: 2_000,
    })
    const outputResult = boundedOutput(result.output)
    const output = outputResult.output
    let generatedJs: string | undefined
    let exportUnavailable = false
    if (request.includeExport) {
      try {
        generatedJs = exportProgramToJavaScript(program)
      } catch (error) {
        // si el intérprete acaba bien pero no se puede exportar alguna instrucción,
        // conservamos la salida y avisamos de que el js no está disponible.
        if (!(error instanceof IsmaError)) throw error
        exportUnavailable = true
      }
    }
    const exportedJs = generatedJs !== undefined && generatedJs.length <= MAX_EXPORTED_JS_LENGTH ? generatedJs : undefined
    const exportedJsOmitted = exportUnavailable || (generatedJs !== undefined && exportedJs === undefined)
    let artifacts: IsmaArtifact[] | undefined
    let artifactsOmitted = false
    if (result.artifacts?.length) {
      try {
        const artifactBudget = createSanitizeBudget()
        const sanitized = result.artifacts.map(artifact =>
          sanitizeArtifactValue(artifact, artifactBudget) as IsmaArtifact,
        )
        const serialized = boundedJsonStringify(sanitized as unknown as IsmaValue)
        if (Buffer.byteLength(serialized, 'utf8') <= MAX_ARTIFACT_RESPONSE_BYTES)
          artifacts = sanitized
        else artifactsOmitted = true
      } catch {
        artifactsOmitted = true
      }
    }
    const generatedHtml = request.includeExport && !artifactsOmitted
      ? buildStandaloneDesktopHtml({
          title: 'App IsmaCode',
          source: request.source,
          output,
          artifacts,
          exportedJs: exportedJs ?? '',
        })
      : undefined
    const desktopHtml = generatedHtml && generatedHtml.length <= MAX_DESKTOP_HTML_LENGTH ? generatedHtml : undefined
    const desktopHtmlOmitted = request.includeExport &&
      (artifactsOmitted || (generatedHtml !== undefined && desktopHtml === undefined))
    const testResults = boundedTests(result.tests)
    let memorySnapshot: Record<string, IsmaValue> | undefined
    if (request.includeExport) {
      memorySnapshot = Object.create(null) as Record<string, IsmaValue>
      let memCount = 0
      const snapshotBudget = createSanitizeBudget()
      for (const [k, v] of result.memory.entries()) {
        if (memCount >= MAX_VALUE_ITEMS || snapshotBudget.remaining <= 0 || snapshotBudget.chars <= 0) break
        memorySnapshot[shortenBudgeted(k, snapshotBudget)] = sanitizeValue(v, 0, snapshotBudget)
        memCount += 1
      }
    }
    return fitPlaygroundResponse({
      status: 200,
      body: {
        output,
        ...(outputResult.truncated ? { outputTruncated: true as const } : {}),
        ...(artifacts?.length ? { artifacts } : {}),
        ...(artifactsOmitted ? { artifactsOmitted: true as const } : {}),
        ...(testResults.tests ? { tests: testResults.tests } : {}),
        ...(testResults.truncated ? { testsTruncated: true as const } : {}),
        ...(exportedJs !== undefined ? { exportedJs } : {}),
        ...(exportedJsOmitted ? { exportedJsOmitted: true as const } : {}),
        ...(desktopHtml !== undefined ? { desktopHtml } : {}),
        ...(desktopHtmlOmitted ? { desktopHtmlOmitted: true as const } : {}),
        ...(memorySnapshot !== undefined ? { memorySnapshot } : {}),
        ...(request.trace ? { trace } : {}),
        ...(traceTruncated ? { traceTruncated: true as const } : {}),
      },
    })
  } catch (error) {
    const message =
      error instanceof IsmaError
        ? error.format()
        : 'Ha ocurrido un problema inesperado.'
    return fitPlaygroundResponse({
      status: 422,
      body: {
        error: shorten(message),
        ...(request.trace ? { trace } : {}),
        ...(traceTruncated ? { traceTruncated: true as const } : {}),
      },
    })
  }
}
