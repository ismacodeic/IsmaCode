import { parseProgram } from './parser.js'
import { executeProgram, type RuntimeOptions } from './runtime.js'
import type { ExecutionResult } from './types.js'

export function run(
  source: string,
  options: RuntimeOptions = {},
): ExecutionResult {
  const program = parseProgram(source)
  return executeProgram(program, options)
}

export { IsmaError } from './errors.js'
export { exportProgramToJavaScript } from './exporter.js'
export { parseProgram } from './parser.js'
export { executeProgram } from './runtime.js'
export type {
  ExecutionResult,
  Instruction,
  IsmaFunction,
  IsmaValue,
  Program,
  TestCaseResult,
  TraceEvent,
  TraceMemoryChange,
} from './types.js'
