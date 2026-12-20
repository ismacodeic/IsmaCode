import type {
  Instruction,
  IsmaValue,
  TraceEvent,
  TraceMemoryChange,
} from '../ismacode/types.js'

export type TraceCategory =
  | 'instruction'
  | 'memory'
  | 'output'
  | 'condition'
  | 'iteration'
  | 'task'
  | 'error'
  | 'limit'

export type TracePresentation = {
  category: TraceCategory
  title: string
  detail: string
  line?: number
  callDepth: number
  memoryChanges: TraceMemoryChange[]
}

const instructionNames: Record<Instruction['kind'], string> = {
  print: 'Mostrar un mensaje',
  store: 'Guardar un valor',
  'add-field': 'Añadir un campo',
  'set-field': 'Actualizar un campo',
  'set-index': 'Actualizar un elemento de una lista',
  'remove-field': 'Eliminar un campo',
  change: 'Cambiar un valor',
  append: 'Añadir un valor',
  remove: 'Quitar un valor',
  call: 'Llamar a una tarea',
  return: 'Devolver un resultado',
  'file-read': 'Leer un archivo',
  'file-write': 'Escribir un archivo',
  repeat: 'Repetir instrucciones',
  while: 'Repetir mientras se cumpla',
  'for-each': 'Recorrer una lista',
  'range-loop': 'Contar en un rango',
  condition: 'Comprobar una condición',
  match: 'Evaluar casos "Según"',
  invariant: 'Registrar garantía "Asegura"',
  'try-catch': 'Ejecutar bloque "Intenta"',
  'throw-error': 'Lanzar un error',
  'test-block': 'Ejecutar prueba unitaria',
  assert: 'Verificar condición',
  'schema-define': 'Definir esquema de datos',
  'schema-validate': 'Validar datos con esquema',
  pipeline: 'Ejecutar tubería de datos',
  'event-listen': 'Registrar escucha de evento',
  'event-emit': 'Emitir un evento',
  timer: 'Ejecutar temporizador',
  'table-create': 'Crear una tabla',
  'table-insert': 'Guardar registro en tabla',
  'table-query': 'Buscar en una tabla',
  'web-component-define': 'Definir componente web',
  'web-create': 'Crear una página web',
  'web-add': 'Añadir elemento a la web',
  'game-create': 'Crear un videojuego 2D',
  'chart-create': 'Crear un gráfico',
}

export function formatTraceValue(value: IsmaValue | undefined): string {
  if (value === undefined) return 'sin valor'
  if (value === null) return 'nulo'
  if (value === true) return 'verdadero'
  if (value === false) return 'falso'
  if (typeof value === 'string' || typeof value === 'number')
    return String(value)
  const seen = new WeakSet<object>()
  let remaining = 200
  function format(item: IsmaValue, depth: number): string {
    if (--remaining < 0 || depth > 20) return '…'
    if (item === null || typeof item !== 'object') {
      return typeof item === 'string'
        ? JSON.stringify(item.length > 200 ? item.slice(0, 200) + '…' : item)
        : JSON.stringify(item)
    }
    if (seen.has(item)) return '"[referencia repetida]"'
    seen.add(item)
    if (Array.isArray(item)) {
      const parts: string[] = []
      for (const child of item) {
        if (remaining <= 0) { parts.push('…'); break }
        parts.push(format(child, depth + 1))
      }
      return `[${parts.join(',')}]`
    }
    const parts: string[] = []
    for (const key of Object.keys(item)) {
      if (remaining <= 0) { parts.push('…'); break }
      parts.push(`${JSON.stringify(key.slice(0, 200))}:${format(item[key], depth + 1)}`)
    }
    return `{${parts.join(',')}}`
  }
  return format(value, 0)
}

export function presentTraceEvent(event: TraceEvent): TracePresentation {
  if (event.kind === 'trace-limit') {
    return {
      category: 'limit',
      title: 'La explicación alcanzó su límite',
      detail: `Se detuvo el trazado tras ${event.limit} eventos, pero el programa continuó ejecutándose.`,
      callDepth: 0,
      memoryChanges: [],
    }
  }
  if (event.kind === 'instruction-start') {
    return {
      category: 'instruction',
      title: instructionNames[event.instructionKind],
      detail: 'La instrucción está a punto de ejecutarse.',
      line: event.line,
      callDepth: event.callDepth,
      memoryChanges: [],
    }
  }
  if (event.kind === 'instruction-end') {
    return {
      category: event.memoryChanges.length ? 'memory' : 'instruction',
      title: event.memoryChanges.length
        ? 'La memoria ha cambiado'
        : `${instructionNames[event.instructionKind]} completado`,
      detail: event.memoryChanges.length
        ? `${event.memoryChanges.length} ${event.memoryChanges.length === 1 ? 'valor cambió' : 'valores cambiaron'} al completar la instrucción.`
        : 'La instrucción terminó sin cambiar la memoria.',
      line: event.line,
      callDepth: event.callDepth,
      memoryChanges: event.memoryChanges,
    }
  }
  if (event.kind === 'output') {
    return {
      category: 'output',
      title: 'El programa mostró un mensaje',
      detail: `Salida: ${event.text}`,
      line: event.line,
      callDepth: event.callDepth,
      memoryChanges: [],
    }
  }
  if (event.kind === 'condition') {
    return {
      category: 'condition',
      title: `La condición es ${event.result ? 'verdadera' : 'falsa'}`,
      detail: event.result
        ? 'Se ejecutará la rama principal.'
        : 'Se omitirá la rama principal o se usará "Si no".',
      line: event.line,
      callDepth: event.callDepth,
      memoryChanges: [],
    }
  }
  if (event.kind === 'iteration') {
    const label =
      event.loop === 'repeat'
        ? 'Repetición'
        : event.loop === 'for-each'
          ? 'Recorrido'
          : event.loop === 'range'
            ? 'Conteo'
            : event.loop === 'timer'
              ? 'Temporizador'
              : 'Bucle mientras'
    return {
      category: 'iteration',
      title: `${label} ${event.index}${event.total !== undefined ? ` de ${event.total}` : ''}`,
      detail:
        event.loop === 'for-each'
          ? 'Comienza el trabajo con el siguiente elemento.'
          : 'Comienza una vuelta del bloque.',
      line: event.line,
      callDepth: event.callDepth,
      memoryChanges: [],
    }
  }
  if (event.kind === 'task-start') {
    const argumentsText = event.arguments.map(formatTraceValue).join(', ')
    return {
      category: 'task',
      title: `Entra en la tarea '${event.name}'`,
      detail: argumentsText
        ? `Argumentos: ${argumentsText}`
        : 'La tarea no recibe argumentos.',
      line: event.line,
      callDepth: event.callDepth,
      memoryChanges: [],
    }
  }
  if (event.kind === 'task-end') {
    return {
      category: 'task',
      title: `Sale de la tarea '${event.name}'`,
      detail:
        event.result === undefined
          ? 'La tarea terminó sin devolver un valor.'
          : `Resultado: ${formatTraceValue(event.result)}`,
      line: event.line,
      callDepth: event.callDepth,
      memoryChanges: [],
    }
  }
  return {
    category: 'error',
    title: 'La ejecución encontró un error',
    detail: event.message,
    line: event.line,
    callDepth: event.callDepth,
    memoryChanges: [],
  }
}

export function moveTraceSelection(
  current: number,
  direction: -1 | 1,
  total: number,
): number {
  if (total <= 0) return 0
  return Math.min(total - 1, Math.max(0, current + direction))
}

export function reconstructMemoryAtStep(
  events: TraceEvent[],
  targetIndex: number,
): Array<{ name: string; value: IsmaValue }> {
  const snapshot = new Map<string, IsmaValue>()
  const limit = Math.min(events.length - 1, Math.max(0, targetIndex))
  for (let i = 0; i <= limit; i++) {
    const ev = events[i]
    if (ev.kind === 'instruction-end') {
      for (const change of ev.memoryChanges) {
        if (change.existsAfter && change.valueAfter !== undefined) {
          snapshot.set(change.name, change.valueAfter)
        } else {
          snapshot.delete(change.name)
        }
      }
    }
  }
  return [...snapshot.entries()].map(([name, value]) => ({ name, value }))
}
