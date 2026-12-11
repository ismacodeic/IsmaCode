import { findClosestMatch, IsmaError } from './errors.js'
import {
  cloneRecord,
  convertJsonValue,
  DEFAULT_MAX_STEPS,
  MAX_CALL_DEPTH,
  MAX_LIST_ITEMS,
  MAX_OBJECT_FIELDS,
  MAX_OUTPUT_CHARS,
  MAX_OUTPUT_LINES,
  MAX_STRING_LENGTH,
  MAX_WHILE_ITERATIONS,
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
  ArithmeticOperator,
  ComparisonOperator,
  ConditionNode,
  ExecutionResult,
  Expression,
  Instruction,
  IsmaFunction,
  IsmaValue,
  Program,
} from './types.js'

// esto es un compilador jit casero q genera js al vuelo pq el interprete por AST iba lentisimo en fib(24)

export class IsmaJitSandboxError extends IsmaError {}

const UNSET = Symbol('isma-unset')

export type JitRunOptions = {
  write?: (text: string) => void
  initialMemory?: ReadonlyMap<string, IsmaValue>
  maxSteps?: number
  maxTimeMs?: number
}

type CompiledProgram = {
  fn: (rt: JitRuntimeHelpers) => void
  slotNames: string[]
}

type JitRuntimeHelpers = {
  UNSET: symbol
  initValues: (IsmaValue | symbol)[]
  maxSteps: number
  maxTimeMs: number | undefined
  startTime: number
  output: string[]
  outMemory: Map<string, IsmaValue>
  slotNames: string[]
  stepLimit: (line: number) => never
  timeLimit: (line: number) => never
  depthLimit: (line: number) => never
  whileLimit: (line: number) => never
  repeatLimit: (line: number) => never
  rangeLimit: (line: number) => never
  missing: (
    name: string,
    line: number,
    values: (IsmaValue | symbol)[],
    hint?: string,
  ) => never
  constErr: (name: string, line: number) => never
  overflow: (line: number) => never
  divZero: (line: number) => never
  calc: (
    left: IsmaValue,
    op: ArithmeticOperator,
    right: IsmaValue,
    line: number,
  ) => number
  cmp: (
    left: IsmaValue,
    op: ComparisonOperator,
    right: IsmaValue,
    line: number,
  ) => boolean
  eq: (left: IsmaValue, right: IsmaValue) => boolean
  truthy: (value: IsmaValue) => boolean
  print: (text: string, line: number) => void
  renderText: (
    template: string,
    line: number,
    values: (IsmaValue | symbol)[],
  ) => string
  makeObj: (
    entries: Array<[string, IsmaValue]>,
    line: number,
  ) => Record<string, IsmaValue>
  readField: (value: IsmaValue, field: string, line: number) => IsmaValue
  addField: (
    current: IsmaValue,
    name: string,
    field: string,
    val: IsmaValue,
    line: number,
  ) => Record<string, IsmaValue>
  setField: (
    current: IsmaValue,
    name: string,
    field: string,
    val: IsmaValue,
    line: number,
  ) => Record<string, IsmaValue>
  removeField: (
    current: IsmaValue,
    name: string,
    field: string,
    line: number,
  ) => Record<string, IsmaValue>
  index: (
    source: IsmaValue,
    pos: 'first' | 'last' | IsmaValue,
    line: number,
  ) => IsmaValue
  count: (
    value: IsmaValue,
    target: 'list' | 'object' | undefined,
    line: number,
  ) => number
  keys: (value: IsmaValue, line: number) => string[]
  randNum: (min: IsmaValue, max: IsmaValue, line: number) => number
  randItem: (source: IsmaValue, line: number) => IsmaValue
  transform: (
    op: 'mayusculas' | 'minusculas' | 'redondear' | 'longitud',
    value: IsmaValue,
    line: number,
  ) => IsmaValue
  toJson: (value: IsmaValue, line: number) => string
  fromJson: (value: IsmaValue, line: number) => IsmaValue
  append: (
    current: IsmaValue,
    name: string,
    val: IsmaValue,
    line: number,
    shared: WeakSet<IsmaValue[]>,
  ) => IsmaValue
  remove: (
    current: IsmaValue,
    name: string,
    val: IsmaValue,
    line: number,
  ) => IsmaValue[]
  markShared: (val: IsmaValue, shared: WeakSet<IsmaValue[]>) => IsmaValue
  shared: WeakSet<IsmaValue[]>
  assertRange: (from: IsmaValue, to: IsmaValue, line: number) => number
  assertRepeat: (times: IsmaValue, line: number) => number
  assertList: (value: IsmaValue, line: number) => IsmaValue[]
  noReturn: (name: string, line: number) => never
  assertFail: (desc: string, line: number) => never
  throwMsg: (val: IsmaValue, line: number) => never
  isSandboxError: (err: unknown) => boolean
  errorMessage: (err: unknown) => string
  rangeMatchCheck: (
    subject: IsmaValue,
    min: IsmaValue,
    max: IsmaValue,
    line: number,
  ) => boolean
  syncMemory: (values: (IsmaValue | symbol)[]) => void
}

const SUPPORTED_INSTRUCTIONS = new Set<Instruction['kind']>([
  'print',
  'store',
  'add-field',
  'set-field',
  'remove-field',
  'change',
  'append',
  'remove',
  'call',
  'return',
  'repeat',
  'while',
  'for-each',
  'range-loop',
  'condition',
  'match',
  'try-catch',
  'throw-error',
  'assert',
])
function isInstructionListSupported(instructions: Instruction[]): boolean {
  for (const instr of instructions) {
    if (!SUPPORTED_INSTRUCTIONS.has(instr.kind)) return false
    if (instr.kind === 'condition') {
      if (
        !isInstructionListSupported(instr.body) ||
        !isInstructionListSupported(instr.otherwise)
      )
        return false
    } else if (
      instr.kind === 'repeat' ||
      instr.kind === 'while' ||
      instr.kind === 'for-each' ||
      instr.kind === 'range-loop'
    ) {
      if (!isInstructionListSupported(instr.body)) return false
    } else if (instr.kind === 'try-catch') {
      if (
        !isInstructionListSupported(instr.body) ||
        !isInstructionListSupported(instr.handler)
      )
        return false
    } else if (instr.kind === 'match') {
      for (const c of instr.cases) {
        if (!isInstructionListSupported(c.body)) return false
      }
    }
  }
  return true
}

export function isJitEligible(program: Program): boolean {
  if (!isInstructionListSupported(program.instructions)) return false
  for (const fn of program.functions) {
    if (!isInstructionListSupported(fn.body)) return false
  }
  return true
}

function collectExprNames(expr: Expression, out: Set<string>): void {
  switch (expr.kind) {
    case 'literal':
      return
    case 'memory':
    case 'maybe-memory':
      out.add(expr.name)
      return
    case 'list':
      for (const item of expr.items) collectExprNames(item, out)
      return
    case 'object':
      for (const f of expr.fields) collectExprNames(f.value, out)
      return
    case 'count':
      collectExprNames(expr.value, out)
      return
    case 'keys':
    case 'random-item':
      collectExprNames(expr.source, out)
      return
    case 'index':
      collectExprNames(expr.source, out)
      if (expr.position !== 'first' && expr.position !== 'last')
        collectExprNames(expr.position, out)
      return
    case 'field':
      collectExprNames(expr.source, out)
      return
    case 'calculation':
      collectExprNames(expr.left, out)
      collectExprNames(expr.right, out)
      return
    case 'call':
      for (const arg of expr.arguments) collectExprNames(arg, out)
      return
    case 'random-number':
      collectExprNames(expr.min, out)
      collectExprNames(expr.max, out)
      return
    case 'transform':
    case 'to-json':
    case 'from-json':
      collectExprNames(expr.value, out)
      return
  }
}

function collectCondNames(cond: ConditionNode, out: Set<string>): void {
  if (cond.kind === 'compare') {
    collectExprNames(cond.left, out)
    collectExprNames(cond.right, out)
  } else if (cond.kind === 'truthy') {
    collectExprNames(cond.value, out)
  } else {
    collectCondNames(cond.left, out)
    collectCondNames(cond.right, out)
  }
}

function collectInstrNames(
  instructions: Instruction[],
  out: Set<string>,
  constants: Set<string>,
  hasPrint: { value: boolean },
): void {
  for (const instr of instructions) {
    switch (instr.kind) {
      case 'print':
        hasPrint.value = true
        break
      case 'store':
        out.add(instr.name)
        if (instr.constant) constants.add(instr.name)
        collectExprNames(instr.value, out)
        break
      case 'add-field':
      case 'set-field':
        out.add(instr.name)
        collectExprNames(instr.value, out)
        break
      case 'remove-field':
        out.add(instr.name)
        break
      case 'change':
      case 'append':
      case 'remove':
        out.add(instr.name)
        collectExprNames(instr.value, out)
        break
      case 'call':
        for (const arg of instr.arguments) collectExprNames(arg, out)
        break
      case 'return':
        collectExprNames(instr.value, out)
        break
      case 'repeat':
        collectExprNames(instr.times, out)
        collectInstrNames(instr.body, out, constants, hasPrint)
        break
      case 'while':
        collectCondNames(instr.condition, out)
        collectInstrNames(instr.body, out, constants, hasPrint)
        break
      case 'for-each':
        out.add(instr.itemName)
        collectExprNames(instr.source, out)
        collectInstrNames(instr.body, out, constants, hasPrint)
        break
      case 'range-loop':
        out.add(instr.itemName)
        collectExprNames(instr.from, out)
        collectExprNames(instr.to, out)
        collectInstrNames(instr.body, out, constants, hasPrint)
        break
      case 'condition':
        collectCondNames(instr.condition, out)
        collectInstrNames(instr.body, out, constants, hasPrint)
        collectInstrNames(instr.otherwise, out, constants, hasPrint)
        break
      case 'match':
        collectExprNames(instr.subject, out)
        for (const c of instr.cases) {
          if (c.pattern.kind === 'value' || c.pattern.kind === 'compare')
            collectExprNames(c.pattern.value, out)
          else if (c.pattern.kind === 'range') {
            collectExprNames(c.pattern.min, out)
            collectExprNames(c.pattern.max, out)
          }
          collectInstrNames(c.body, out, constants, hasPrint)
        }
        break
      case 'try-catch':
        if (instr.errorName) out.add(instr.errorName)
        collectInstrNames(instr.body, out, constants, hasPrint)
        collectInstrNames(instr.handler, out, constants, hasPrint)
        break
      case 'throw-error':
        collectExprNames(instr.message, out)
        break
      case 'assert':
        collectCondNames(instr.condition, out)
        break
      default:
        break
    }
  }
}

const compiledCache = new WeakMap<Program, CompiledProgram>()

export function compileProgramToJit(program: Program): CompiledProgram | null {
  const cached = compiledCache.get(program)
  if (cached) return cached
  if (!isJitEligible(program)) return null

  const allNames = new Set<string>()
  const possibleConstants = new Set<string>()
  let topNames = new Set<string>()
  const topPrint = { value: false }
  collectInstrNames(program.instructions, topNames, possibleConstants, topPrint)
  for (const n of topNames) allNames.add(n)

  const fnOwnNames = new Map<string, Set<string>>()
  const fnStoredNames = new Map<string, Set<string>>()
  let fnHasPrint = new Map<string, boolean>()
  const fnByName = new Map<string, { index: number; def: IsmaFunction }>()

  const collectStored = (
    instructions: Instruction[],
    out: Set<string>,
  ): void => {
    for (const instr of instructions) {
      if (instr.kind === 'store') out.add(instr.name)
      else if (instr.kind === 'condition') {
        collectStored(instr.body, out)
        collectStored(instr.otherwise, out)
      } else if (
        instr.kind === 'repeat' ||
        instr.kind === 'while' ||
        instr.kind === 'for-each' ||
        instr.kind === 'range-loop'
      ) {
        collectStored(instr.body, out)
      } else if (instr.kind === 'try-catch') {
        collectStored(instr.body, out)
        collectStored(instr.handler, out)
      } else if (instr.kind === 'match') {
        for (const c of instr.cases) collectStored(c.body, out)
      }
    }
  }

  program.functions.forEach((fn, index) => {
    fnByName.set(fn.name, { index, def: fn })
    const names = new Set<string>(fn.parameters)
    let fp = { value: false }
    collectInstrNames(fn.body, names, possibleConstants, fp)
    const stored = new Set<string>()
    collectStored(fn.body, stored)
    fnOwnNames.set(fn.name, names)
    fnStoredNames.set(fn.name, stored)
    fnHasPrint.set(fn.name, fp.value)
    for (const n of names) allNames.add(n)
  })

  const slotNames = [...allNames]
  let slotIndex = new Map<string, number>()
  slotNames.forEach((name, idx) => slotIndex.set(name, idx))

  // 2 putos meses para codear esta parte y todavia me da miedo tocarla
  // si la funcion no imprime ni comparte variables con otras, podemos usar vars locales en js
  // (nota: antes esto rompia la recursion pq pisaba los slots globales, ya esta arreglado)
  let lexicalParamsByFn = new Map<string, Map<string, string>>()
  const lexicalLocalsByFn = new Map<
    string,
    Array<{ name: string; jsVar: string }>
  >()
  for (const fn of program.functions) {
    const lexMap = new Map<string, string>()
    const localList: Array<{ name: string; jsVar: string }> = []
    const hasPrintInFn = fnHasPrint.get(fn.name) === true
    if (!hasPrintInFn) {
      const isUsedByOtherFn = (varName: string): boolean => {
        for (const other of program.functions) {
          if (other.name === fn.name) continue
          if (fnHasPrint.get(other.name)) return true
          if (
            !other.parameters.includes(varName) &&
            fnOwnNames.get(other.name)?.has(varName)
          )
            return true
        }
        return false
      }
      fn.parameters.forEach((param, pIdx) => {
        if (!isUsedByOtherFn(param)) {
          lexMap.set(param, `_p${pIdx}`)
        }
      })
      let localIdx = 0
      for (const storedName of fnStoredNames.get(fn.name) ?? []) {
        if (lexMap.has(storedName)) continue
        if (!topNames.has(storedName) && !isUsedByOtherFn(storedName)) {
          const jsVar = `_l${localIdx++}`
          lexMap.set(storedName, jsVar)
          localList.push({ name: storedName, jsVar })
        }
      }
    }
    lexicalParamsByFn.set(fn.name, lexMap)
    lexicalLocalsByFn.set(fn.name, localList)
  }

  let tmpId = 0
  const nextTmp = () => `_t${tmpId++}`

  const slotExpr = (name: string, lex: ReadonlyMap<string, string>): string => {
    const p = lex.get(name)
    if (p) return p
    return `v${slotIndex.get(name)!}`
  }

  const slotRead = (
    name: string,
    line: number,
    lex: ReadonlyMap<string, string>,
  ): string => {
    let p = lex.get(name)
    if (p) return p
    const v = `v${slotIndex.get(name)!}`
    return `(${v} !== UNSET ? ${v} : __rt.missing(${JSON.stringify(name)}, ${line}, _snap()))`
  }

  let emitExpr = (
    expr: Expression,
    line: number,
    lex: ReadonlyMap<string, string>,
  ): string => {
    switch (expr.kind) {
      case 'literal':
        return JSON.stringify(expr.value)
      case 'memory':
        return slotRead(expr.name, line, lex)
      case 'maybe-memory': {
        const p = lex.get(expr.name)
        if (p) return p
        const idx = slotIndex.get(expr.name)
        if (idx === undefined) return JSON.stringify(expr.raw)
        return `(v${idx} !== UNSET ? v${idx} : ${JSON.stringify(expr.raw)})`
      }
      case 'calculation': {
        const l = emitExpr(expr.left, line, lex)
        const r = emitExpr(expr.right, line, lex)
        const a = nextTmp()
        const b = nextTmp()
        const res = nextTmp()
        if (expr.operator === 'sumar') {
          return `((${a} = ${l}), (${b} = ${r}), (typeof ${a} === 'number' && typeof ${b} === 'number' && Number.isFinite(${res} = ${a} + ${b})) ? ${res} : __rt.calc(${a}, 'sumar', ${b}, ${line}))`
        }
        if (expr.operator === 'restar') {
          return `((${a} = ${l}), (${b} = ${r}), (typeof ${a} === 'number' && typeof ${b} === 'number' && Number.isFinite(${res} = ${a} - ${b})) ? ${res} : __rt.calc(${a}, 'restar', ${b}, ${line}))`
        }
        if (expr.operator === 'multiplicar') {
          return `((${a} = ${l}), (${b} = ${r}), (typeof ${a} === 'number' && typeof ${b} === 'number' && Number.isFinite(${res} = ${a} * ${b})) ? ${res} : __rt.calc(${a}, 'multiplicar', ${b}, ${line}))`
        }
        if (expr.operator === 'dividir') {
          return `((${a} = ${l}), (${b} = ${r}), (typeof ${a} === 'number' && typeof ${b} === 'number' && ${b} !== 0 && Number.isFinite(${res} = ${a} / ${b})) ? ${res} : __rt.calc(${a}, 'dividir', ${b}, ${line}))`
        }
        return `((${a} = ${l}), (${b} = ${r}), (typeof ${a} === 'number' && typeof ${b} === 'number' && ${b} !== 0 && Number.isFinite(${res} = ${a} % ${b})) ? ${res} : __rt.calc(${a}, 'modulo', ${b}, ${line}))`
      }
      case 'list':
        return `[${expr.items.map((item) => `__rt.markShared(${emitExpr(item, line, lex)}, _sh)`).join(', ')}]`
      case 'object': {
        const o = nextTmp()
        let assigns = expr.fields
          .map(
            (f) =>
              `(${o}[${JSON.stringify(f.name)}] = ${emitExpr(f.value, line, lex)})`,
          )
          .join(', ')
        return assigns
          ? `((${o} = Object.create(null)), ${assigns}, ${o})`
          : `Object.create(null)`
      }
      case 'count':
        return `__rt.count(${emitExpr(expr.value, line, lex)}, ${JSON.stringify(expr.target)}, ${line})`
      case 'keys':
        return `__rt.keys(${emitExpr(expr.source, line, lex)}, ${line})`
      case 'index': {
        const src = emitExpr(expr.source, line, lex)
        const pos =
          expr.position === 'first' || expr.position === 'last'
            ? JSON.stringify(expr.position)
            : emitExpr(expr.position, line, lex)
        return `__rt.index(${src}, ${pos}, ${line})`
      }
      case 'field': {
        const src = nextTmp()
        const k = JSON.stringify(expr.field)
        return `((${src} = ${emitExpr(expr.source, line, lex)}), (${src} !== null && typeof ${src} === 'object' && !Array.isArray(${src}) && Object.hasOwn(${src}, ${k})) ? ${src}[${k}] : __rt.readField(${src}, ${k}, ${line}))`
      }
      case 'call': {
        const target = fnByName.get(expr.name)!
        const args = expr.arguments
          .map((a) => `__rt.markShared(${emitExpr(a, line, lex)}, _sh)`)
          .join(', ')
        const prefix = args ? `${args}, ` : ''
        return `f${target.index}(${prefix}${line}, true)`
      }
      case 'random-number':
        return `__rt.randNum(${emitExpr(expr.min, line, lex)}, ${emitExpr(expr.max, line, lex)}, ${line})`
      case 'random-item':
        return `__rt.randItem(${emitExpr(expr.source, line, lex)}, ${line})`
      case 'transform':
        return `__rt.transform(${JSON.stringify(expr.operation)}, ${emitExpr(expr.value, line, lex)}, ${line})`
      case 'to-json':
        return `__rt.toJson(${emitExpr(expr.value, line, lex)}, ${line})`
      case 'from-json':
        return `__rt.fromJson(${emitExpr(expr.value, line, lex)}, ${line})`
    }
  }

  let emitCond = (
    cond: ConditionNode,
    line: number,
    lex: ReadonlyMap<string, string>,
  ): string => {
    if (cond.kind === 'truthy') {
      const val = emitExpr(cond.value, line, lex)
      return cond.negated ? `!__rt.truthy(${val})` : `__rt.truthy(${val})`
    }
    if (cond.kind === 'compound') {
      return `(${emitCond(cond.left, line, lex)} ${cond.operator === 'y' ? '&&' : '||'} ${emitCond(cond.right, line, lex)})`
    }
    const l = emitExpr(cond.left, line, lex)
    const r = emitExpr(cond.right, line, lex)
    const a = nextTmp()
    let b = nextTmp()
    if (cond.operator === 'menor') {
      return `((${a} = ${l}), (${b} = ${r}), (typeof ${a} === 'number' && typeof ${b} === 'number') ? (${a} < ${b}) : __rt.cmp(${a}, 'menor', ${b}, ${line}))`
    }
    if (cond.operator === 'mayor') {
      return `((${a} = ${l}), (${b} = ${r}), (typeof ${a} === 'number' && typeof ${b} === 'number') ? (${a} > ${b}) : __rt.cmp(${a}, 'mayor', ${b}, ${line}))`
    }
    if (cond.operator === 'menor-o-igual') {
      return `((${a} = ${l}), (${b} = ${r}), (typeof ${a} === 'number' && typeof ${b} === 'number') ? (${a} <= ${b}) : __rt.cmp(${a}, 'menor-o-igual', ${b}, ${line}))`
    }
    if (cond.operator === 'mayor-o-igual') {
      return `((${a} = ${l}), (${b} = ${r}), (typeof ${a} === 'number' && typeof ${b} === 'number') ? (${a} >= ${b}) : __rt.cmp(${a}, 'mayor-o-igual', ${b}, ${line}))`
    }
    if (cond.operator === 'igual') {
      return `((${a} = ${l}), (${b} = ${r}), (typeof ${a} === 'number' && typeof ${b} === 'number') ? (${a} === ${b}) : __rt.eq(${a}, ${b}))`
    }
    if (cond.operator === 'distinto') {
      return `((${a} = ${l}), (${b} = ${r}), (typeof ${a} === 'number' && typeof ${b} === 'number') ? (${a} !== ${b}) : !__rt.eq(${a}, ${b}))`
    }
    return `__rt.cmp(${l}, ${JSON.stringify(cond.operator)}, ${r}, ${line})`
  }

  const stepGuard = (line: number): string =>
    `if (++_steps > _maxSteps) __rt.stepLimit(${line}); if ((_steps & 4095) === 0 && _maxTime !== undefined && Date.now() - _startTime > _maxTime) __rt.timeLimit(${line});`

  const emitBody = (
    instructions: Instruction[],
    lex: ReadonlyMap<string, string>,
    inFunction: boolean,
  ): string => {
    const out: string[] = []
    for (const instr of instructions) {
      out.push(stepGuard(instr.line))
      switch (instr.kind) {
        case 'print':
          out.push(
            `__rt.print(__rt.renderText(${JSON.stringify(instr.text)}, ${instr.line}, _snap()), ${instr.line});`,
          )
          break
        case 'store': {
          const target = slotExpr(instr.name, lex)
          const idx = slotIndex.get(instr.name)!
          let mayBeConst = possibleConstants.has(instr.name)
          if (mayBeConst && !lex.has(instr.name)) {
            out.push(
              `if (_c${idx}) __rt.constErr(${JSON.stringify(instr.name)}, ${instr.line});`,
            )
          }
          let valExpr = emitExpr(instr.value, instr.line, lex)
          const needsShareMark =
            instr.value.kind !== 'list' &&
            instr.value.kind !== 'literal' &&
            instr.value.kind !== 'calculation'
          out.push(
            `${target} = ${needsShareMark ? `__rt.markShared(${valExpr}, _sh)` : valExpr};`,
          )
          if (instr.constant && !lex.has(instr.name)) {
            out.push(`_c${idx} = true;`)
          }
          break
        }
        case 'change': {
          const target = slotExpr(instr.name, lex)
          const idx = slotIndex.get(instr.name)!
          let isLex = lex.has(instr.name)
          if (!isLex) {
            out.push(
              `if (${target} === UNSET) __rt.missing(${JSON.stringify(instr.name)}, ${instr.line}, _snap(), ${JSON.stringify(`Antes de cambiarlo, escribe '${instr.name} es ...' o 'Guarda ${instr.name} como ...'.`)});`,
            )
            if (possibleConstants.has(instr.name)) {
              out.push(
                `if (_c${idx}) __rt.constErr(${JSON.stringify(instr.name)}, ${instr.line});`,
              )
            }
          }
          let d = nextTmp()
          const r = nextTmp()
          out.push(`${d} = ${emitExpr(instr.value, instr.line, lex)};`)
          if (instr.operator === 'sumar') {
            out.push(
              `if (typeof ${target} === 'number' && typeof ${d} === 'number') { ${r} = ${target} + ${d}; if (!Number.isFinite(${r})) __rt.overflow(${instr.line}); ${target} = ${r}; } else { ${target} = __rt.calc(${target}, 'sumar', ${d}, ${instr.line}); }`,
            )
          } else if (instr.operator === 'restar') {
            out.push(
              `if (typeof ${target} === 'number' && typeof ${d} === 'number') { ${r} = ${target} - ${d}; if (!Number.isFinite(${r})) __rt.overflow(${instr.line}); ${target} = ${r}; } else { ${target} = __rt.calc(${target}, 'restar', ${d}, ${instr.line}); }`,
            )
          } else if (instr.operator === 'multiplicar') {
            out.push(
              `if (typeof ${target} === 'number' && typeof ${d} === 'number') { ${r} = ${target} * ${d}; if (!Number.isFinite(${r})) __rt.overflow(${instr.line}); ${target} = ${r}; } else { ${target} = __rt.calc(${target}, 'multiplicar', ${d}, ${instr.line}); }`,
            )
          } else if (instr.operator === 'dividir') {
            out.push(
              `if (typeof ${target} === 'number' && typeof ${d} === 'number' && ${d} !== 0) { ${r} = ${target} / ${d}; if (!Number.isFinite(${r})) __rt.overflow(${instr.line}); ${target} = ${r}; } else { ${target} = __rt.calc(${target}, 'dividir', ${d}, ${instr.line}); }`,
            )
          } else {
            out.push(
              `if (typeof ${target} === 'number' && typeof ${d} === 'number' && ${d} !== 0) { ${r} = ${target} % ${d}; if (!Number.isFinite(${r})) __rt.overflow(${instr.line}); ${target} = ${r}; } else { ${target} = __rt.calc(${target}, 'modulo', ${d}, ${instr.line}); }`,
            )
          }
          break
        }
        case 'append': {
          const target = slotExpr(instr.name, lex)
          if (!lex.has(instr.name)) {
            out.push(
              `if (${target} === UNSET) __rt.missing(${JSON.stringify(instr.name)}, ${instr.line}, _snap(), ${JSON.stringify(`Antes de añadir elementos, escribe 'Guarda ${instr.name} como una lista vacía'.`)});`,
            )
          }
          let valTmp = nextTmp()
          out.push(`${valTmp} = ${emitExpr(instr.value, instr.line, lex)};`)
          out.push(
            `if (Array.isArray(${target}) && ${target}.length < ${MAX_LIST_ITEMS} && !_sh.has(${target})) { ${target}.push(${valTmp}); } else { ${target} = __rt.append(${target}, ${JSON.stringify(instr.name)}, ${valTmp}, ${instr.line}, _sh); }`,
          )
          break
        }
        case 'remove': {
          const target = slotExpr(instr.name, lex)
          if (!lex.has(instr.name)) {
            out.push(
              `if (${target} === UNSET) __rt.missing(${JSON.stringify(instr.name)}, ${instr.line}, _snap());`,
            )
          }
          out.push(
            `${target} = __rt.remove(${target}, ${JSON.stringify(instr.name)}, ${emitExpr(instr.value, instr.line, lex)}, ${instr.line});`,
          )
          break
        }
        case 'add-field': {
          const target = slotExpr(instr.name, lex)
          if (!lex.has(instr.name)) {
            out.push(
              `if (${target} === UNSET) __rt.missing(${JSON.stringify(instr.name)}, ${instr.line}, _snap(), ${JSON.stringify(`Antes de añadir un campo, escribe 'Guarda ${instr.name} como un objeto con ...'.`)});`,
            )
          }
          out.push(
            `${target} = __rt.addField(${target}, ${JSON.stringify(instr.name)}, ${JSON.stringify(instr.field)}, ${emitExpr(instr.value, instr.line, lex)}, ${instr.line});`,
          )
          break
        }
        case 'set-field': {
          const target = slotExpr(instr.name, lex)
          if (!lex.has(instr.name)) {
            out.push(
              `if (${target} === UNSET) __rt.missing(${JSON.stringify(instr.name)}, ${instr.line}, _snap(), ${JSON.stringify(`Antes de actualizarlo, escribe 'Guarda ${instr.name} como un objeto con ...'.`)});`,
            )
          }
          out.push(
            `${target} = __rt.setField(${target}, ${JSON.stringify(instr.name)}, ${JSON.stringify(instr.field)}, ${emitExpr(instr.value, instr.line, lex)}, ${instr.line});`,
          )
          break
        }
        case 'remove-field': {
          const target = slotExpr(instr.name, lex)
          if (!lex.has(instr.name)) {
            out.push(
              `if (${target} === UNSET) __rt.missing(${JSON.stringify(instr.name)}, ${instr.line}, _snap(), ${JSON.stringify(`Antes de eliminar un campo, escribe 'Guarda ${instr.name} como un objeto con ...'.`)});`,
            )
          }
          out.push(
            `${target} = __rt.removeField(${target}, ${JSON.stringify(instr.name)}, ${JSON.stringify(instr.field)}, ${instr.line});`,
          )
          break
        }
        case 'call': {
          const target = fnByName.get(instr.name)!
          const args = instr.arguments
            .map((a) => `__rt.markShared(${emitExpr(a, instr.line, lex)}, _sh)`)
            .join(', ')
          const prefix = args ? `${args}, ` : ''
          out.push(`f${target.index}(${prefix}${instr.line}, false);`)
          break
        }
        case 'return': {
          if (inFunction) {
            out.push(`return ${emitExpr(instr.value, instr.line, lex)};`)
          }
          break
        }
        case 'condition': {
          out.push(`if (${emitCond(instr.condition, instr.line, lex)}) {`)
          out.push(emitBody(instr.body, lex, inFunction))
          if (instr.otherwise.length > 0) {
            out.push(`} else {`)
            out.push(emitBody(instr.otherwise, lex, inFunction))
          }
          out.push(`}`)
          break
        }
        case 'match': {
          const subj = nextTmp()
          out.push(`${subj} = ${emitExpr(instr.subject, instr.line, lex)};`)
          instr.cases.forEach((branch, idx) => {
            const kw = idx === 0 ? 'if' : 'else if'
            if (branch.pattern.kind === 'default') {
              out.push(idx === 0 ? `if (true) {` : `else {`)
            } else if (branch.pattern.kind === 'value') {
              out.push(
                `${kw} (__rt.eq(${subj}, ${emitExpr(branch.pattern.value, branch.line, lex)})) {`,
              )
            } else if (branch.pattern.kind === 'range') {
              out.push(
                `${kw} (__rt.rangeMatchCheck(${subj}, ${emitExpr(branch.pattern.min, branch.line, lex)}, ${emitExpr(branch.pattern.max, branch.line, lex)}, ${branch.line})) {`,
              )
            } else {
              out.push(
                `${kw} (__rt.cmp(${subj}, ${JSON.stringify(branch.pattern.operator)}, ${emitExpr(branch.pattern.value, branch.line, lex)}, ${branch.line})) {`,
              )
            }
            out.push(emitBody(branch.body, lex, inFunction))
            out.push(`}`)
          })
          break
        }
        case 'repeat': {
          let n = nextTmp()
          let i = nextTmp()
          out.push(
            `${n} = __rt.assertRepeat(${emitExpr(instr.times, instr.line, lex)}, ${instr.line});`,
          )
          out.push(`for (${i} = 0; ${i} < ${n}; ${i} += 1) {`)
          out.push(emitBody(instr.body, lex, inFunction))
          out.push(`}`)
          break
        }
        case 'range-loop': {
          let fromV = nextTmp()
          const toV = nextTmp()
          const totalV = nextTmp()
          const stepV = nextTmp()
          const i = nextTmp()
          const saved = nextTmp()
          const target = slotExpr(instr.itemName, lex)
          out.push(`${fromV} = ${emitExpr(instr.from, instr.line, lex)};`)
          out.push(`${toV} = ${emitExpr(instr.to, instr.line, lex)};`)
          out.push(
            `${totalV} = __rt.assertRange(${fromV}, ${toV}, ${instr.line});`,
          )
          out.push(`${stepV} = ${fromV} <= ${toV} ? 1 : -1;`)
          out.push(`${saved} = ${target};`)
          out.push(`try {`)
          out.push(`for (${i} = 0; ${i} < ${totalV}; ${i} += 1) {`)
          out.push(`${target} = ${fromV} + ${i} * ${stepV};`)
          out.push(emitBody(instr.body, lex, inFunction))
          out.push(`}`)
          out.push(`} finally { ${target} = ${saved}; }`)
          break
        }
        case 'for-each': {
          const itemsV = nextTmp()
          const lenV = nextTmp()
          const i = nextTmp()
          const saved = nextTmp()
          const target = slotExpr(instr.itemName, lex)
          const bodyCanMutate = (list: Instruction[]): boolean =>
            list.some(
              (ins) =>
                ins.kind === 'append' ||
                ins.kind === 'remove' ||
                ins.kind === 'call' ||
                (ins.kind === 'condition' &&
                  (bodyCanMutate(ins.body) || bodyCanMutate(ins.otherwise))) ||
                ((ins.kind === 'repeat' ||
                  ins.kind === 'while' ||
                  ins.kind === 'for-each' ||
                  ins.kind === 'range-loop') &&
                  bodyCanMutate(ins.body)),
            )
          const srcExpr = emitExpr(instr.source, instr.line, lex)
          if (bodyCanMutate(instr.body)) {
            out.push(`${itemsV} = __rt.assertList(${srcExpr}, ${instr.line});`)
          } else {
            out.push(
              `${itemsV} = ${srcExpr}; if (!Array.isArray(${itemsV})) __rt.assertList(${itemsV}, ${instr.line});`,
            )
          }
          out.push(`${lenV} = ${itemsV}.length;`)
          out.push(`${saved} = ${target};`)
          out.push(`try {`)
          out.push(`for (${i} = 0; ${i} < ${lenV}; ${i} += 1) {`)
          out.push(`${target} = ${itemsV}[${i}];`)
          out.push(emitBody(instr.body, lex, inFunction))
          out.push(`}`)
          out.push(`} finally { ${target} = ${saved}; }`)
          break
        }
        case 'while': {
          const iter = nextTmp()
          out.push(`${iter} = 0;`)
          out.push(`while (${emitCond(instr.condition, instr.line, lex)}) {`)
          out.push(
            `if (++${iter} > ${MAX_WHILE_ITERATIONS}) __rt.whileLimit(${instr.line});`,
          )
          out.push(emitBody(instr.body, lex, inFunction))
          out.push(`}`)
          break
        }
        case 'assert': {
          out.push(
            `if (!(${emitCond(instr.condition, instr.line, lex)})) __rt.assertFail(${JSON.stringify(instr.description)}, ${instr.line});`,
          )
          break
        }
        case 'throw-error': {
          out.push(
            `__rt.throwMsg(${emitExpr(instr.message, instr.line, lex)}, ${instr.line});`,
          )
          break
        }
        case 'try-catch': {
          const errVar = nextTmp()
          const saved = nextTmp()
          const target = instr.errorName ? slotExpr(instr.errorName, lex) : null
          out.push(`try {`)
          out.push(emitBody(instr.body, lex, inFunction))
          out.push(`} catch (${errVar}) {`)
          out.push(`if (__rt.isSandboxError(${errVar})) throw ${errVar};`)
          if (target) {
            out.push(`${saved} = ${target};`)
            out.push(`${target} = __rt.errorMessage(${errVar});`)
            out.push(`try {`)
            out.push(emitBody(instr.handler, lex, inFunction))
            out.push(`} finally { ${target} = ${saved}; }`)
          } else {
            out.push(emitBody(instr.handler, lex, inFunction))
          }
          out.push(`}`)
          break
        }
        default:
          break
      }
    }
    return out.join('\n')
  }

  const fnCodes: string[] = []
  program.functions.forEach((fn, fnIdx) => {
    const lex = lexicalParamsByFn.get(fn.name)!
    let localList = lexicalLocalsByFn.get(fn.name) ?? []
    const paramNames = fn.parameters.map((_, i) => `_p${i}`)
    const savedVars: Array<{ slot: string; save: string; param: string }> = []
    fn.parameters.forEach((param, i) => {
      if (!lex.has(param)) {
        savedVars.push({
          slot: `v${slotIndex.get(param)!}`,
          save: `_sv${fnIdx}_${i}`,
          param: `_p${i}`,
        })
      }
    })
    const prevTmp = tmpId
    tmpId = 0
    const bodyCode = emitBody(fn.body, lex, true)
    let fnTempCount = tmpId
    tmpId = prevTmp
    const fnLocalDecl =
      localList.length > 0
        ? `let ${localList.map((l) => `${l.jsVar} = UNSET`).join(', ')};`
        : ''
    const fnTempDecl =
      fnTempCount > 0
        ? `let ${Array.from({ length: fnTempCount }, (_, i) => `_t${i}`).join(', ')};`
        : ''
    const argsSig = [...paramNames, '_callLine', '_reqRes'].join(', ')
    const lines: string[] = []
    lines.push(`function f${fnIdx}(${argsSig}) {`)
    lines.push(`if (_depth >= ${MAX_CALL_DEPTH}) __rt.depthLimit(_callLine);`)
    lines.push(`_depth++;`)
    for (const s of savedVars) {
      lines.push(`const ${s.save} = ${s.slot}; ${s.slot} = ${s.param};`)
    }
    if (fnLocalDecl) lines.push(fnLocalDecl)
    if (fnTempDecl) lines.push(fnTempDecl)
    lines.push(`try {`)
    lines.push(bodyCode)
    lines.push(
      `if (_reqRes) __rt.noReturn(${JSON.stringify(fn.name)}, _callLine);`,
    )
    lines.push(`return undefined;`)
    lines.push(`} finally {`)
    lines.push(`_depth -= 1;`)
    for (const s of savedVars) lines.push(`${s.slot} = ${s.save};`)
    lines.push(`}`)
    lines.push(`}`)
    fnCodes.push(lines.join('\n'))
  })

  const emptyLex = new Map<string, string>()
  tmpId = 0
  const mainBody = emitBody(program.instructions, emptyLex, false)

  const tempDecls =
    tmpId > 0
      ? `let ${Array.from({ length: tmpId }, (_, i) => `_t${i}`).join(', ')};`
      : ''
  const slotDecls = slotNames
    .map((_, i) => `let v${i} = __rt.initValues[${i}];`)
    .join('\n')
  const constDecls = slotNames
    .map((name, i) =>
      possibleConstants.has(name) ? `let _c${i} = false;` : '',
    )
    .filter(Boolean)
    .join('\n')
  const snapBody = `return [${slotNames.map((_, i) => `v${i}`).join(', ')}];`

  let source = [
    '"use strict";',
    'const globalThis = undefined, window = undefined, self = undefined, global = undefined, process = undefined, Function = undefined, require = undefined;',
    'const UNSET = __rt.UNSET;',
    'const _sh = __rt.shared;',
    'const _maxSteps = __rt.maxSteps;',
    'const _maxTime = __rt.maxTimeMs;',
    'const _startTime = __rt.startTime;',
    'let _steps = 0;',
    'let _depth = 0;',
    slotDecls,
    constDecls,
    tempDecls,
    `function _snap() { ${snapBody} }`,
    ...fnCodes,
    mainBody,
    '__rt.syncMemory(_snap());',
  ].join('\n')

  const compiledFn = new Function('__rt', source) as (
    rt: JitRuntimeHelpers,
  ) => void
  const unit: CompiledProgram = { fn: compiledFn, slotNames }
  compiledCache.set(program, unit)
  // console.log('JIT compilado:', slotNames.length, 'slots') // quitar dsp
  return unit
}

// valuesEqual, cloneRecord, readField y convertJsonValue movidos a shared.ts pq eran un copia y pega de runtime.ts

function buildMemoryMap(
  slotNames: string[],
  values: (IsmaValue | symbol)[],
  baseMemory?: ReadonlyMap<string, IsmaValue>,
): Map<string, IsmaValue> {
  const mem = new Map<string, IsmaValue>(baseMemory)
  for (let i = 0; i < slotNames.length; i++) {
    const v = values[i]
    if (v === UNSET) mem.delete(slotNames[i])
    else mem.set(slotNames[i], v as IsmaValue)
  }
  return mem
}
function renderTemplateWithMemory(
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
    return unquoted.replace(/\{([^{}]+)\}/g, (_full, inner: string) => {
      const trimmed = inner.trim()
      const dotMatch = trimmed.match(/^([^.]+)\.([^.]+)$/)
      if (dotMatch) {
        const objName = normalizeMemoryName(dotMatch[1])
        if (!memory.has(objName))
          throw new IsmaError(`Todavía no has guardado '${objName}'.`, { line })
        return displayValue(
          readField(memory.get(objName) as IsmaValue, dotMatch[2].trim(), line),
        )
      }
      let fieldMatch = normalizeText(trimmed).match(/^el campo (.+) de (.+)$/)
      if (fieldMatch) {
        const name = normalizeMemoryName(fieldMatch[2])
        if (!memory.has(name))
          throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
        return displayValue(
          readField(memory.get(name) as IsmaValue, fieldMatch[1], line),
        )
      }
      const exact = normalizeMemoryName(trimmed)
      if (memory.has(exact)) return displayValue(memory.get(exact) as IsmaValue)
      throw new IsmaError(`Todavía no has guardado '${exact}'.`, { line })
    })
  }

  const exactName = normalizeMemoryName(unquoted)
  if (memory.has(exactName))
    return displayValue(memory.get(exactName) as IsmaValue)

  const norm = normalizeText(unquoted)
  const fieldMatch = norm.match(/^el campo (.+) de (.+)$/)
  if (fieldMatch) {
    let name = normalizeMemoryName(fieldMatch[2])
    if (!memory.has(name))
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
    return displayValue(
      readField(memory.get(name) as IsmaValue, fieldMatch[1], line),
    )
  }
  const keysMatch = norm.match(/^los campos de (.+)$/)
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
  let fieldCountMatch = norm.match(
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
  const firstItemMatch = norm.match(
    /^(?:el )?primer(?:o)?(?: elemento)? de (.+)$/,
  )
  if (firstItemMatch) {
    const name = normalizeMemoryName(firstItemMatch[1])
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
    return displayValue(value[0])
  }
  const lastItemMatch = norm.match(/^(?:el )?ultimo(?: elemento)? de (.+)$/)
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
  const indexItemMatch = norm.match(/^el elemento (.+?) de (.+)$/)
  if (indexItemMatch) {
    let positionSource = indexItemMatch[1].trim()
    const name = normalizeMemoryName(indexItemMatch[2])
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
    let rawIndex: IsmaValue
    if (/^-?\d+(?:[.,]\d+)?$/.test(positionSource)) {
      rawIndex = Number(positionSource.replace(',', '.'))
    } else {
      const explicitRef = positionSource.match(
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
  const countMatch = norm.match(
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
  const name = normalizeMemoryName(match[1])
  if (!memory.has(name))
    throw new IsmaError(`Todavía no has guardado '${name}'.`, { line })
  return `${unquoted.slice(0, match.index)}${displayValue(memory.get(name) as IsmaValue)}`.trimEnd()
}

export function executeProgramJit(
  program: Program,
  options: JitRunOptions = {},
): ExecutionResult | null {
  const unit = compileProgramToJit(program)
  if (!unit) return null

  const output: string[] = []
  let outputChars = 0
  let write = options.write ?? (() => undefined)
  const outMemory = new Map<string, IsmaValue>(options.initialMemory)
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS
  const initValues: (IsmaValue | symbol)[] = unit.slotNames.map((name) =>
    options.initialMemory && options.initialMemory.has(name)
      ? (options.initialMemory.get(name) as IsmaValue)
      : UNSET,
  )
  const shared = new WeakSet<IsmaValue[]>()
  if (options.initialMemory) {
    for (const v of options.initialMemory.values()) {
      if (Array.isArray(v)) shared.add(v)
    }
  }

  const rt: JitRuntimeHelpers = {
    UNSET,
    initValues,
    maxSteps,
    maxTimeMs: options.maxTimeMs,
    startTime: Date.now(),
    output,
    outMemory,
    slotNames: unit.slotNames,
    shared,
    stepLimit(line) {
      throw new IsmaJitSandboxError(
        `El programa superó el límite seguro de ${maxSteps} pasos de ejecución.`,
        {
          line,
          hint: 'Revisa si hay un bucle infinito o divide el trabajo en pasos más pequeños.',
        },
      )
    },
    timeLimit(line) {
      throw new IsmaJitSandboxError(
        `El programa superó el tiempo máximo de ${options.maxTimeMs} ms en modo aislado.`,
        {
          line,
        },
      )
    },
    depthLimit(line) {
      throw new IsmaError(
        `Se alcanzó el límite seguro de ${MAX_CALL_DEPTH} llamadas de tareas anidadas.`,
        { line },
      )
    },
    whileLimit(line) {
      throw new IsmaError(
        `El bucle 'Mientras' superó el límite seguro de ${MAX_WHILE_ITERATIONS} vueltas.`,
        {
          line,
          hint: 'Comprueba que la condición pueda dejar de cumplirse.',
        },
      )
    },
    repeatLimit(line) {
      throw new IsmaError(
        'La repetición supera el límite seguro de 100000 veces.',
        { line },
      )
    },
    rangeLimit(line) {
      throw new IsmaError(
        `El conteo supera el límite seguro de ${MAX_WHILE_ITERATIONS} pasos.`,
        { line },
      )
    },
    missing(name, line, values, defaultHint) {
      const mem = buildMemoryMap(unit.slotNames, values, options.initialMemory)
      const suggestion = findClosestMatch(name, mem.keys())
      const hint = suggestion
        ? `¿Quisiste decir '${suggestion}' en lugar de '${name}'?`
        : (defaultHint ??
          `Antes de usarlo, escribe '${name} es ...' o 'Guarda ${name} como ...'.`)
      throw new IsmaError(`Todavía no has guardado '${name}'.`, { line, hint })
    },
    constErr(name, line) {
      throw new IsmaError(`No puedes modificar la constante '${name}'.`, {
        line,
        hint: 'Las constantes mantienen su valor inicial. Si necesitas cambiarlo, guárdalo sin la palabra "constante".',
      })
    },
    overflow(line) {
      throw new IsmaError(
        'El cálculo produce un número fuera del límite permitido.',
        { line },
      )
    },
    divZero(line) {
      throw new IsmaError('No puedo dividir entre cero.', { line })
    },
    calc(left, op, right, line) {
      if (typeof left !== 'number' || typeof right !== 'number') {
        throw new IsmaError('Para hacer cálculos necesito números.', { line })
      }
      if ((op === 'dividir' || op === 'modulo') && right === 0) {
        throw new IsmaError('No puedo dividir entre cero.', { line })
      }
      let res: number
      if (op === 'sumar') res = left + right
      else if (op === 'restar') res = left - right
      else if (op === 'multiplicar') res = left * right
      else if (op === 'modulo') res = left % right
      else res = left / right
      if (!Number.isFinite(res)) {
        throw new IsmaError(
          'El cálculo produce un número fuera del límite permitido.',
          { line },
        )
      }
      return res
    },
    eq: valuesEqual,
    cmp(left, operator, right, line) {
      if (operator === 'esta-vacio' || operator === 'no-esta-vacio') {
        let empty = false
        if (left === null) empty = true
        else if (typeof left === 'string') empty = left.trim().length === 0
        else if (Array.isArray(left)) empty = left.length === 0
        else if (typeof left === 'object')
          empty = Object.keys(left).length === 0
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
        if (typeof right !== 'string')
          throw new IsmaError('El nombre del campo debe ser un texto.', {
            line,
          })
        const target = normalizeText(right)
        let hasField =
          Object.hasOwn(left, right) ||
          Object.keys(left).some((k) => normalizeText(k) === target)
        return operator === 'tiene-campo' ? hasField : !hasField
      }
      if (operator === 'contiene' || operator === 'no-contiene') {
        if (Array.isArray(left)) {
          const contains = left.some((v) => valuesEqual(v, right))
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
      if (
        operator === 'mayor' ||
        operator === 'menor' ||
        operator === 'mayor-o-igual' ||
        operator === 'menor-o-igual'
      ) {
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
    },
    truthy(value) {
      return (
        value !== false &&
        value !== null &&
        value !== 0 &&
        value !== '' &&
        !(Array.isArray(value) && value.length === 0)
      )
    },
    print(text, line) {
      if (output.length >= MAX_OUTPUT_LINES) {
        throw new IsmaJitSandboxError(
          `La salida superó el límite seguro de ${MAX_OUTPUT_LINES} líneas.`,
          { line },
        )
      }
      outputChars += text.length
      if (outputChars > MAX_OUTPUT_CHARS) {
        throw new IsmaJitSandboxError(
          `La salida superó el límite seguro de ${MAX_OUTPUT_CHARS} caracteres.`,
          { line },
        )
      }
      output.push(text)
      write(text)
    },
    renderText(template, line, values) {
      const mem = buildMemoryMap(unit.slotNames, values, options.initialMemory)
      const rendered = renderTemplateWithMemory(template, mem, line)
      if (rendered.length > MAX_STRING_LENGTH) {
        throw new IsmaJitSandboxError(
          `El texto supera el límite seguro de ${MAX_STRING_LENGTH} caracteres.`,
          { line },
        )
      }
      return rendered
    },
    makeObj(entries) {
      const obj: Record<string, IsmaValue> = Object.create(null) as Record<
        string,
        IsmaValue
      >
      for (const [k, v] of entries) {
        obj[k] = v
      }
      return obj
    },
    readField: readField,
    addField(current, name, field, val, line) {
      if (
        current === null ||
        Array.isArray(current) ||
        typeof current !== 'object'
      ) {
        throw new IsmaError(`'${name}' no es un objeto con campos.`, { line })
      }
      const keys = Object.keys(current)
      if (keys.some((k) => normalizeText(k) === normalizeText(field))) {
        throw new IsmaError(
          `El objeto '${name}' ya tiene el campo '${field}'.`,
          {
            line,
            hint: `Si quieres cambiar su valor, escribe 'Actualiza el campo ${field} de ${name} a ...'.`,
          },
        )
      }
      if (keys.length >= MAX_OBJECT_FIELDS) {
        throw new IsmaError(
          `El objeto '${name}' ha alcanzado el límite de ${MAX_OBJECT_FIELDS} campos.`,
          { line },
        )
      }
      const updated = cloneRecord(current)
      updated[field] = val
      return updated
    },
    setField(current, name, field, val, line) {
      if (
        current === null ||
        Array.isArray(current) ||
        typeof current !== 'object'
      ) {
        throw new IsmaError(`'${name}' no es un objeto con campos.`, { line })
      }
      const matches = Object.keys(current).filter(
        (k) => normalizeText(k) === normalizeText(field),
      )
      if (matches.length === 0) {
        throw new IsmaError(
          `El objeto '${name}' no tiene el campo '${field}'.`,
          {
            line,
            hint: `Si quieres crearlo, escribe 'Añade el campo ${field} a ${name} con el valor ...'.`,
          },
        )
      }
      if (matches.length > 1) {
        throw new IsmaError(
          `El campo '${field}' es ambiguo porque aparece con distintas mayúsculas o tildes.`,
          { line },
        )
      }
      const updated = cloneRecord(current)
      updated[matches[0]] = val
      return updated
    },
    removeField(current, name, field, line) {
      if (
        current === null ||
        Array.isArray(current) ||
        typeof current !== 'object'
      ) {
        throw new IsmaError(`'${name}' no es un objeto con campos.`, { line })
      }
      const matches = Object.keys(current).filter(
        (k) => normalizeText(k) === normalizeText(field),
      )
      if (matches.length === 0) {
        throw new IsmaError(
          `El objeto '${name}' no tiene el campo '${field}'.`,
          {
            line,
            hint: 'Comprueba el nombre del campo antes de eliminarlo.',
          },
        )
      }
      if (matches.length > 1) {
        throw new IsmaError(
          `El campo '${field}' es ambiguo porque aparece con distintas mayúsculas o tildes.`,
          { line },
        )
      }
      return cloneRecord(current, matches[0])
    },
    index(source, pos, line) {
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
      if (pos === 'first') return source[0]
      if (pos === 'last') return source[source.length - 1]
      if (typeof pos !== 'number' || !Number.isInteger(pos) || pos < 1) {
        throw new IsmaError(
          'La posición de un elemento debe ser un número entero a partir de 1.',
          { line },
        )
      }
      if (pos > source.length) {
        throw new IsmaError(
          `La lista solo tiene ${source.length} ${source.length === 1 ? 'elemento' : 'elementos'}; no existe la posición ${pos}.`,
          { line },
        )
      }
      return source[pos - 1]
    },
    count(value, target, line) {
      if (target === 'object') {
        if (
          value === null ||
          Array.isArray(value) ||
          typeof value !== 'object'
        ) {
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
    },
    keys(value, line) {
      if (value === null || Array.isArray(value) || typeof value !== 'object') {
        throw new IsmaError('Solo puedo obtener los campos de un objeto.', {
          line,
        })
      }
      return Object.keys(value)
    },
    randNum(min, max, line) {
      if (typeof min !== 'number' || typeof max !== 'number') {
        throw new IsmaError(
          'Para elegir un número al azar necesito dos números.',
          { line },
        )
      }
      let low = Math.ceil(Math.min(min, max))
      const high = Math.floor(Math.max(min, max))
      return Math.floor(Math.random() * (high - low + 1)) + low
    },
    randItem(source, line) {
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
    },
    transform(op, value, line) {
      if (op === 'mayusculas')
        return displayValue(value).toLocaleUpperCase('es')
      if (op === 'minusculas')
        return displayValue(value).toLocaleLowerCase('es')
      if (op === 'redondear') {
        if (typeof value !== 'number')
          throw new IsmaError('Solo puedo redondear números.', { line })
        return Math.round(value)
      }
      if (typeof value === 'string') return value.length
      if (Array.isArray(value)) return value.length
      if (value !== null && typeof value === 'object')
        return Object.keys(value).length
      return displayValue(value).length
    },
    toJson(value, line) {
      const text = JSON.stringify(value)
      if (text.length > MAX_STRING_LENGTH) {
        throw new IsmaJitSandboxError(
          `El JSON generado supera el límite seguro de ${MAX_STRING_LENGTH} caracteres.`,
          { line },
        )
      }
      return text
    },
    fromJson(value, line) {
      if (typeof value !== 'string')
        throw new IsmaError('Para leer JSON necesito un texto.', { line })
      let parsed: unknown
      try {
        parsed = JSON.parse(value)
      } catch {
        throw new IsmaError('El archivo no contiene JSON válido.', { line })
      }
      return convertJsonValue(parsed, line)
    },
    append(current, name, val, line, sharedSet) {
      if (Array.isArray(current)) {
        if (current.length >= MAX_LIST_ITEMS) {
          throw new IsmaError(
            `La lista '${name}' ha alcanzado el límite de ${MAX_LIST_ITEMS} elementos.`,
            { line },
          )
        }
        if (sharedSet.has(current)) {
          const copy = current.slice()
          copy.push(val)
          return copy
        }
        current.push(val)
        return current
      }
      return rt.calc(current, 'sumar', val, line)
    },
    remove(current, name, val, line) {
      if (!Array.isArray(current))
        throw new IsmaError(`'${name}' no es una lista.`, { line })
      const index = current.findIndex((item) => valuesEqual(item, val))
      if (index < 0) return current
      return current.filter((_, itemIndex) => itemIndex !== index)
    },
    markShared(val, sharedSet) {
      if (Array.isArray(val)) sharedSet.add(val)
      return val
    },
    assertRange(from, to, line) {
      if (
        typeof from !== 'number' ||
        typeof to !== 'number' ||
        !Number.isInteger(from) ||
        !Number.isInteger(to)
      ) {
        throw new IsmaError('Para contar necesito dos números enteros.', {
          line,
        })
      }
      const total = Math.abs(to - from) + 1
      if (total > MAX_WHILE_ITERATIONS) {
        throw new IsmaError(
          `El conteo supera el límite seguro de ${MAX_WHILE_ITERATIONS} pasos.`,
          { line },
        )
      }
      return total
    },
    assertRepeat(times, line) {
      if (typeof times !== 'number' || !Number.isInteger(times) || times < 0) {
        throw new IsmaError(
          'La cantidad de repeticiones debe ser un número entero que no sea negativo.',
          { line },
        )
      }
      if (times > 100_000) {
        throw new IsmaError(
          'La repetición supera el límite seguro de 100000 veces.',
          { line },
        )
      }
      return times
    },
    assertList(value, line) {
      if (!Array.isArray(value))
        throw new IsmaError('Solo puedo recorrer una lista.', { line })
      return value.slice()
    },
    noReturn(name, line) {
      throw new IsmaError(
        `La tarea '${name}' terminó sin devolver un resultado.`,
        {
          line,
          hint: `Añade 'Devuelve ...' dentro de la tarea '${name}'.`,
        },
      )
    },
    assertFail(desc, line) {
      throw new IsmaError(`Falló la verificación '${desc}'.`, { line })
    },
    throwMsg(val, line) {
      throw new IsmaError(displayValue(val), { line })
    },
    isSandboxError(err) {
      return err instanceof IsmaJitSandboxError
    },
    errorMessage(err) {
      return err instanceof IsmaError
        ? err.message
        : err instanceof Error
          ? err.message
          : String(err)
    },
    rangeMatchCheck(subject, min, max, line) {
      if (typeof min !== 'number' || typeof max !== 'number') {
        throw new IsmaError(
          'Los límites de un rango en "Según" deben ser números.',
          { line },
        )
      }
      return (
        typeof subject === 'number' &&
        subject >= Math.min(min, max) &&
        subject <= Math.max(min, max)
      )
    },
    syncMemory(values) {
      for (let i = 0; i < unit.slotNames.length; i++) {
        const v = values[i]
        if (v === UNSET) outMemory.delete(unit.slotNames[i])
        else outMemory.set(unit.slotNames[i], v as IsmaValue)
      }
    },
  }

  unit.fn(rt)
  return { output, memory: outMemory }
}
