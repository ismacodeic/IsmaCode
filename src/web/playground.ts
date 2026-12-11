import { buildStandaloneDesktopHtml } from '../ismacode/desktop.js'
import {
  exportProgramToJavaScript,
  IsmaError,
  parseProgram,
  executeProgram,
} from '../ismacode/interpreter.js'
import { expandRegistryPackages } from '../ismacode/registry.js'
import type {
  IsmaArtifact,
  IsmaValue,
  TestCaseResult,
  TraceEvent,
  TraceMemoryChange,
} from '../ismacode/types.js'

// limites para q nadie cuelgue la pestaña del navegador con bucles infinitos
export const MAX_SOURCE_LENGTH = 100_000
export const MAX_WEB_TRACE_EVENTS = 1_000
const MAX_OUTPUT_LINES = 2_000
const MAX_TEXT_LENGTH = 2_000
const MAX_DESKTOP_HTML_LENGTH = 40_000
const MAX_VALUE_ITEMS = 50
const MAX_VALUE_DEPTH = 10

const DEMO_FILES: Readonly<Record<string, string>> = {
  'perfil.json':
    '{"nombre":"IsmaCode","versión":"1.0.0","estable":true,"notas":null}',
}

export type PlaygroundSuccess = {
  output: string[]
  outputTruncated?: true
  artifacts?: IsmaArtifact[]
  tests?: TestCaseResult[]
  exportedJs?: string
  desktopHtml?: string
  memorySnapshot?: Record<string, IsmaValue>
  trace?: TraceEvent[]
  traceTruncated?: true
}

export type PlaygroundFailure = {
  error: string
  trace?: TraceEvent[]
  traceTruncated?: true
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
function sanitizeValue(value: IsmaValue, depth = 0): IsmaValue {
  if (typeof value === 'string') return shorten(value)
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_VALUE_DEPTH) return '… valor abreviado por seguridad'
  if (Array.isArray(value)) {
    let items = value
      .slice(0, MAX_VALUE_ITEMS)
      .map((item) => sanitizeValue(item, depth + 1))
    if (value.length > MAX_VALUE_ITEMS)
      items.push(`… ${value.length - MAX_VALUE_ITEMS} elementos más`)
    return items
  }
  const entries = Object.entries(value).slice(0, MAX_VALUE_ITEMS)
  const sanitized: Record<string, IsmaValue> = Object.create(null) as Record<
    string,
    IsmaValue
  >
  for (const [key, item] of entries)
    sanitized[shorten(key)] = sanitizeValue(item, depth + 1)
  if (Object.keys(value).length > MAX_VALUE_ITEMS)
    sanitized['…'] = `${Object.keys(value).length - MAX_VALUE_ITEMS} campos más`
  return sanitized
}

function sanitizeMemoryChange(change: TraceMemoryChange): TraceMemoryChange {
  return {
    ...change,
    valueBefore:
      change.valueBefore === undefined
        ? undefined
        : sanitizeValue(change.valueBefore),
    valueAfter:
      change.valueAfter === undefined
        ? undefined
        : sanitizeValue(change.valueAfter),
  }
}

function sanitizeTraceEvent(event: TraceEvent): TraceEvent {
  if (event.kind === 'instruction-end') {
    return {
      ...event,
      memoryChanges: event.memoryChanges.map(sanitizeMemoryChange),
    }
  }
  if (event.kind === 'task-start') {
    return {
      ...event,
      arguments: event.arguments.map((argument) => sanitizeValue(argument)),
    }
  }
  if (event.kind === 'task-end') {
    return {
      ...event,
      result:
        event.result === undefined ? undefined : sanitizeValue(event.result),
    }
  }
  if (event.kind === 'output') return { ...event, text: shorten(event.text) }
  if (event.kind === 'error')
    return { ...event, message: shorten(event.message) }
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

export function executePlaygroundRequest(body: unknown): PlaygroundResponse {
  const request = validatedRequest(body)
  if ('status' in request) return request

  const trace: TraceEvent[] = []
  let traceTruncated = false
  const captureTrace = request.trace
    ? (event: TraceEvent) => {
        const sanitized = sanitizeTraceEvent(event)
        if (trace.length < MAX_WEB_TRACE_EVENTS) {
          trace.push(sanitized)
        } else {
          traceTruncated = true
          if (event.kind === 'trace-limit')
            trace[MAX_WEB_TRACE_EVENTS - 1] = sanitized
        }
      }
    : undefined

  try {
    const expandedSource = expandRegistryPackages(request.source)
    const program = parseProgram(expandedSource)
    const result = executeProgram(program, {
      files: {
        readText(filePath) {
          if (Object.hasOwn(DEMO_FILES, filePath)) return DEMO_FILES[filePath]
          throw new Error('el archivo no existe en el entorno de prueba')
        },
        writeText() {
          throw new Error('el entorno de prueba no permite escribir archivos')
        },
      },
      trace: captureTrace,
      maxTimeMs: 2_000,
    })
    let outputTruncated = result.output.length > MAX_OUTPUT_LINES
    const output = result.output.slice(0, MAX_OUTPUT_LINES).map(shorten)
    const exportedJs = request.includeExport
      ? shorten(exportProgramToJavaScript(program))
      : undefined
    const desktopHtml = request.includeExport
      ? buildStandaloneDesktopHtml({
          title: 'App IsmaCode',
          source: request.source,
          output,
          artifacts: result.artifacts,
          exportedJs: exportedJs ?? '',
        }).slice(0, MAX_DESKTOP_HTML_LENGTH)
      : undefined
    let memorySnapshot: Record<string, IsmaValue> | undefined
    if (request.includeExport) {
      memorySnapshot = {}
      let memCount = 0
      for (const [k, v] of result.memory.entries()) {
        if (memCount >= MAX_VALUE_ITEMS) break
        memorySnapshot[shorten(k)] = sanitizeValue(v)
        memCount += 1
      }
    }
    return {
      status: 200,
      body: {
        output,
        ...(outputTruncated ? { outputTruncated: true as const } : {}),
        ...(result.artifacts?.length ? { artifacts: result.artifacts } : {}),
        ...(result.tests?.length ? { tests: result.tests } : {}),
        ...(exportedJs !== undefined ? { exportedJs } : {}),
        ...(desktopHtml !== undefined ? { desktopHtml } : {}),
        ...(memorySnapshot !== undefined ? { memorySnapshot } : {}),
        ...(request.trace ? { trace } : {}),
        ...(traceTruncated ? { traceTruncated: true as const } : {}),
      },
    }
  } catch (error) {
    const message =
      error instanceof IsmaError
        ? error.format()
        : 'Ha ocurrido un problema inesperado.'
    return {
      status: 422,
      body: {
        error: message,
        ...(request.trace ? { trace } : {}),
        ...(traceTruncated ? { traceTruncated: true as const } : {}),
      },
    }
  }
}
