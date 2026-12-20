import { IsmaError } from './errors.js'
import { explicitMemoryName, explicitMemoryReference, normalizeMemoryName } from './text.js'
import type {
  ConditionNode,
  Expression,
  Instruction,
  Program,
} from './types.js'

// exporta a js para correr el programa directamente en node, sin montar nada más.

// si un nombre no sirve en js, usamos un nombre interno que se puede traducir de vuelta.
const JS_RESERVED = new Set(('await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield eval arguments console Math JSON Object Number String Boolean Array Symbol Error Map Set WeakMap WeakSet globalThis undefined NaN Infinity RegExp Date Intl Promise BigInt Reflect Proxy').split(' '))
const jsIdent = (name: string): string => {
  const normalized = name.normalize('NFC')
  if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(normalized) &&
      !normalized.startsWith('_isma_') && !normalized.startsWith('_match_') &&
      !normalized.startsWith('_range_') && !normalized.startsWith('__isma') && normalized !== '_i' && normalized !== '_err' &&
      !JS_RESERVED.has(normalized)) return normalized
  return '_isma_' + Array.from(normalized, (char) =>
    /^[a-zA-Z0-9]$/.test(char) ? char : `_u${char.codePointAt(0)!.toString(16)}_`,
  ).join('')
}
const taskIdent = (name: string): string => `__ismaTask_${jsIdent(name)}`

function readableIdentifier(name: string, declared: ReadonlySet<string>): string {
  const identifier = jsIdent(name)
  return declared.has(identifier) ? identifier : '__ismaUnset'
}

function compileExpression(
  expr: Expression,
  declared: ReadonlySet<string>,
): string {
  switch (expr.kind) {
    case 'literal':
      return expr.value !== null && typeof expr.value === 'object'
        ? `JSON.parse(${JSON.stringify(JSON.stringify(expr.value))})`
        : JSON.stringify(expr.value)
    case 'memory':
      return `__ismaRead(${readableIdentifier(expr.name, declared)}, ${JSON.stringify(expr.name)})`
    case 'maybe-memory': {
      const id = jsIdent(expr.name)
      return declared.has(id) ? `(${id} === __ismaUnset ? ${JSON.stringify(expr.raw)} : ${id})` : JSON.stringify(expr.raw)
    }
    case 'list':
      return `[${expr.items.map((item) => compileExpression(item, declared)).join(', ')}]`
    case 'object':
      return `__ismaObject([${expr.fields.map((field) => `[() => ${'key' in field ? `__ismaKey(${compileExpression(field.key, declared)})` : JSON.stringify(field.name)}, () => ${compileExpression(field.value, declared)}]`).join(', ')}])`
    case 'count':
      return `__ismaCount(${compileExpression(expr.value, declared)}, ${JSON.stringify(expr.target ?? 'list')})`
    case 'keys':
      return `__ismaKeys(${compileExpression(expr.source, declared)})`
    case 'index': {
      const position = typeof expr.position === 'string' ? JSON.stringify(expr.position) : compileExpression(expr.position, declared)
      return `__ismaIndex(${compileExpression(expr.source, declared)}, () => ${position})`
    }
    case 'field':
      return `__ismaField(${compileExpression(expr.source, declared)}, ${JSON.stringify(expr.field)})`
    case 'calculation':
      return `__ismaCalc(${compileExpression(expr.left, declared)}, ${JSON.stringify(expr.operator)}, ${compileExpression(expr.right, declared)})`
    case 'call':
      return `${taskIdent(expr.name)}(${expr.arguments.map((arg) => compileExpression(arg, declared)).join(', ')})`
    case 'random-number':
      return `__ismaRandInt(${compileExpression(expr.min, declared)}, ${compileExpression(expr.max, declared)})`
    case 'random-item':
      return `__ismaRandomItem(${compileExpression(expr.source, declared)})`
    case 'transform':
      return `__ismaTransform(${JSON.stringify(expr.operation)}, ${compileExpression(expr.value, declared)})`
    case 'to-json':
      return `__ismaJson(${compileExpression(expr.value, declared)})`
    case 'from-json':
      return `__ismaFromJson(${compileExpression(expr.value, declared)})`
  }
}
function compileCondition(
  cond: ConditionNode,
  declared: ReadonlySet<string>,
): string {
  if (cond.kind === 'between') {
    return `((__ismaValue) => __ismaCompare(__ismaValue, 'mayor-o-igual', ${compileExpression(cond.min, declared)}) && __ismaCompare(__ismaValue, 'menor-o-igual', ${compileExpression(cond.max, declared)}))(${compileExpression(cond.value, declared)})`
  }
  if (cond.kind === 'truthy') {
    const val = compileExpression(cond.value, declared)
    return cond.negated ? `!__ismaTruthy(${val})` : `__ismaTruthy(${val})`
  }
  if (cond.kind === 'compound') {
    return `(${compileCondition(cond.left, declared)} ${cond.operator === 'y' ? '&&' : '||'} ${compileCondition(cond.right, declared)})`
  }
  const left = compileExpression(cond.left, declared)
  const right = compileExpression(cond.right, declared)
  return `__ismaCompare(${left}, ${JSON.stringify(cond.operator)}, ${right})`
}

function compileTemplate(text: string, declared: ReadonlySet<string>): string {
  const quoted = text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith('“') && text.endsWith('”')) || (text.startsWith("'") && text.endsWith("'")))
  const unquoted = quoted ? text.slice(1, -1) : text
  const explicitReference = !quoted ? explicitMemoryReference(unquoted) : undefined
  if (explicitReference) {
    const id = jsIdent(explicitReference.name)
    const value = declared.has(id) ? id : '__ismaUnset'
    const rendered = `__ismaStr(__ismaRead(${value}, ${JSON.stringify(explicitReference.name)}))`
    const prefix = explicitReference.prefix
    return prefix ? `${JSON.stringify(prefix)} + ${rendered}` : rendered
  }
  const exactId = jsIdent(normalizeMemoryName(unquoted))
  if (!quoted && !unquoted.includes('{') && !unquoted.includes('\\}') && declared.has(exactId)) return `(${exactId} === __ismaUnset ? ${JSON.stringify(unquoted)} : __ismaStr(${exactId}))`
  const interpolated = unquoted.replace(/\\[\\{}]|\{([^{}]+)\}|[\\`$]/g, (full, inner: string | undefined) => {
    if (inner === undefined) {
      if (full === '\\{' || full === '\\}') return full.slice(1)
      return full.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$/g, '\\$')
    }
    const trimmed = inner.trim()
    if (trimmed.includes('.')) {
      const [obj, ...fields] = trimmed.split('.')
      const name = normalizeMemoryName(obj.trim())
      const root = `__ismaRead(${readableIdentifier(name, declared)}, ${JSON.stringify(name)})`
      const access = fields.reduce((result, field) => `__ismaField(${result}, ${JSON.stringify(field.trim())})`, root)
      return `\${__ismaStr(${access})}`
    }
    const explicitName = explicitMemoryName(trimmed)
    if (explicitName) {
      const id = jsIdent(explicitName)
      const value = declared.has(id) ? id : '__ismaUnset'
      return `\${__ismaStr(__ismaRead(${value}, ${JSON.stringify(explicitName)}))}`
    }
    const name = normalizeMemoryName(trimmed)
    return `\${__ismaStr(__ismaRead(${readableIdentifier(name, declared)}, ${JSON.stringify(name)}))}`
  })
  return `\`${interpolated}\``
}
let temporaryIdentifierCounter = 0

function compileInstructions(
  instructions: Instruction[],
  declared: Set<string>,
  indent = '',
): string[] {
  const lines: string[] = []
  for (const instr of instructions) {
    switch (instr.kind) {
      case 'print':
        lines.push(`${indent}console.log(${compileTemplate(instr.text, declared)});`)
        break
      case 'store': {
        const id = jsIdent(instr.name)
        const val = compileExpression(instr.value, declared)
        lines.push(`${indent}__ismaGuard(${JSON.stringify(instr.name)});`)
        if (!declared.has(id)) {
          declared.add(id)
          lines.push(`${indent}let ${id} = ${val};`)
        } else {
          lines.push(`${indent}${id} = ${val};`)
        }
        if (instr.constant) lines.push(`${indent}__ismaConstants.add(${JSON.stringify(instr.name)});`)
        break
      }
      case 'change': {
        const id = jsIdent(instr.name)
        const current = readableIdentifier(instr.name, declared)
        lines.push(`${indent}__ismaGuard(${JSON.stringify(instr.name)});`)
        lines.push(`${indent}${id} = __ismaCalc(__ismaRead(${current}, ${JSON.stringify(instr.name)}), ${JSON.stringify(instr.operator)}, ${compileExpression(instr.value, declared)});`)
        break
      }
      case 'append': {
        const id = jsIdent(instr.name)
        const current = readableIdentifier(instr.name, declared)
        lines.push(`${indent}__ismaGuard(${JSON.stringify(instr.name)});`)
        lines.push(`${indent}${id} = __ismaAppend(__ismaRead(${current}, ${JSON.stringify(instr.name)}), ${compileExpression(instr.value, declared)}, ${JSON.stringify(instr.name)});`)
        break
      }
      case 'remove': {
        const id = jsIdent(instr.name)
        const current = readableIdentifier(instr.name, declared)
        lines.push(`${indent}__ismaGuard(${JSON.stringify(instr.name)});`)
        lines.push(`${indent}${id} = __ismaRemove(__ismaRead(${current}, ${JSON.stringify(instr.name)}), () => ${compileExpression(instr.value, declared)}, ${JSON.stringify(instr.name)});`)
        break
      }
      case 'add-field':
      case 'set-field':
      case 'remove-field': {
        const id = jsIdent(instr.name)
        const current = readableIdentifier(instr.name, declared)
        lines.push(`${indent}__ismaGuard(${JSON.stringify(instr.name)});`)
        const value = instr.kind === 'remove-field' ? 'null' : `() => ${compileExpression(instr.value, declared)}`
        lines.push(`${indent}${id} = __ismaMutateField(__ismaRead(${current}, ${JSON.stringify(instr.name)}), ${JSON.stringify(instr.name)}, ${JSON.stringify(instr.field)}, ${JSON.stringify(instr.kind)}, ${value});`)
        break
      }
      case 'set-index': {
        const id = jsIdent(instr.name)
        const current = readableIdentifier(instr.name, declared)
        lines.push(`${indent}__ismaGuard(${JSON.stringify(instr.name)});`)
        const position = compileExpression(instr.position, declared)
        const value = compileExpression(instr.value, declared)
        lines.push(`${indent}${id} = __ismaSetIndex(__ismaRead(${current}, ${JSON.stringify(instr.name)}), () => ${position}, () => ${value}, ${JSON.stringify(instr.name)});`)
        break
      }
      case 'throw-error':
        lines.push(`${indent}throw new Error(__ismaStr(${compileExpression(instr.message, declared)}));`)
        break
      case 'condition': {
        lines.push(
          `${indent}if (${compileCondition(instr.condition, declared)}) {`,
        )
        lines.push(
          ...compileInstructions(instr.body, new Set(declared), `${indent}  `),
        )
        if (instr.otherwise.length > 0) {
          lines.push(`${indent}} else {`)
          lines.push(
            ...compileInstructions(
              instr.otherwise,
              new Set(declared),
              `${indent}  `,
            ),
          )
        }
        lines.push(`${indent}}`)
        break
      }
      case 'match': {
        const subj = `_match_${instr.line}_${temporaryIdentifierCounter++}`
        lines.push(
          `${indent}const ${subj} = ${compileExpression(instr.subject, declared)};`,
        )
        for (const [idx, c] of instr.cases.entries()) {
          const prefix = idx === 0 ? 'if' : 'else if'
          if (c.pattern.kind === 'default') {
            lines.push(`${indent}${idx === 0 ? '{' : 'else {'}`)
          } else if (c.pattern.kind === 'range') {
            lines.push(
              `${indent}${prefix} (__ismaInRange(${subj}, ${compileExpression(c.pattern.min, declared)}, ${compileExpression(c.pattern.max, declared)})) {`,
            )
          } else if (c.pattern.kind === 'value') {
            lines.push(
              `${indent}${prefix} (__ismaEq(${subj}, ${compileExpression(c.pattern.value, declared)})) {`,
            )
          } else {
            lines.push(
              `${indent}${prefix} (__ismaCompare(${subj}, ${JSON.stringify(c.pattern.operator)}, ${compileExpression(c.pattern.value, declared)})) {`,
            )
          }
          lines.push(
            ...compileInstructions(c.body, new Set(declared), `${indent}  `),
          )
          lines.push(`${indent}}`)
          if (c.pattern.kind === 'default') break
        }
        break
      }
      case 'try-catch': {
        lines.push(`${indent}try {`)
        lines.push(
          ...compileInstructions(instr.body, new Set(declared), `${indent}  `),
        )
        const errId = instr.errorName ? jsIdent(instr.errorName) : undefined
        lines.push(`${indent}} catch (__ismaCaught) {`)
        lines.push(`${indent}  if (__ismaCaught instanceof __ismaSandboxError) throw __ismaCaught;`)
        if (errId) {
          lines.push(`${indent}  __ismaGuard(${JSON.stringify(instr.errorName)});`)
          lines.push(`${indent}  let ${errId} = __ismaCaught instanceof Error ? __ismaCaught.message : String(__ismaCaught);`)
        }
        lines.push(
          ...compileInstructions(
            instr.handler,
            new Set(errId ? [...declared, errId] : declared),
            `${indent}  `,
          ),
        )
        lines.push(`${indent}}`)
        break
      }
      case 'repeat':
        lines.push(`${indent}{`)
        lines.push(`${indent}  const __ismaRepeatCount = ${compileExpression(instr.times, declared)};`)
        lines.push(`${indent}  if (typeof __ismaRepeatCount !== 'number' || !Number.isInteger(__ismaRepeatCount) || __ismaRepeatCount < 0) throw new Error('La cantidad de repeticiones debe ser un número entero que no sea negativo.');`)
        lines.push(`${indent}  if (__ismaRepeatCount > 100000) throw new __ismaSandboxError('La repetición supera el límite seguro de 100000 veces.');`)
        lines.push(`${indent}  for (let _i = 0; _i < __ismaRepeatCount; _i++) {`)
        lines.push(...compileInstructions(instr.body, new Set(declared), `${indent}    `))
        lines.push(`${indent}  }`)
        lines.push(`${indent}}`)
        break
      case 'range-loop': {
        lines.push(`${indent}__ismaGuard(${JSON.stringify(instr.itemName)});`)
        const item = jsIdent(instr.itemName)
        const suffix = temporaryIdentifierCounter++
        const from = `_range_from_${instr.line}_${suffix}`
        const end = `_range_end_${instr.line}_${suffix}`
        const step = `_range_step_${instr.line}_${suffix}`
        const index = `_range_index_${suffix}`
        const total = `_range_total_${suffix}`
        lines.push(`${indent}{`)
        lines.push(`${indent}  const ${from} = ${compileExpression(instr.from, declared)}, ${end} = ${compileExpression(instr.to, declared)};`)
        lines.push(`${indent}  if (!Number.isSafeInteger(${from}) || !Number.isSafeInteger(${end})) throw new Error('Para contar necesito dos números enteros seguros.');`)
        lines.push(`${indent}  const ${total} = Math.abs(${end} - ${from}) + 1;`)
        lines.push(`${indent}  if (${total} > 100000) throw new __ismaSandboxError('El conteo supera el límite seguro de 100000 pasos.');`)
        lines.push(`${indent}  const ${step} = ${from} <= ${end} ? 1 : -1;`)
        lines.push(`${indent}  for (let ${index} = 0; ${index} < ${total}; ${index}++) {`)
        lines.push(`${indent}    let ${item} = ${from} + ${index} * ${step};`)
        lines.push(...compileInstructions(instr.body, new Set([...declared, item]), `${indent}    `))
        lines.push(`${indent}  }`)
        lines.push(`${indent}}`)
        break
      }
      case 'for-each': {
        lines.push(`${indent}__ismaGuard(${JSON.stringify(instr.itemName)});`)
        let item = jsIdent(instr.itemName)
        lines.push(
          `${indent}for (let ${item} of __ismaIterable(${compileExpression(instr.source, declared)})) {`,
        )
        lines.push(
          ...compileInstructions(
            instr.body,
            new Set([...declared, item]),
            `${indent}  `,
          ),
        )
        lines.push(`${indent}}`)
        break
      }
      case 'while':
        lines.push(`${indent}{`)
        lines.push(`${indent}  let __ismaIterations = 0;`)
        lines.push(`${indent}  while (${compileCondition(instr.condition, declared)}) {`)
        lines.push(`${indent}    if (++__ismaIterations > 100000) throw new __ismaSandboxError("El bucle 'Mientras' superó el límite seguro de 100000 vueltas.");`)
        lines.push(...compileInstructions(instr.body, new Set(declared), `${indent}    `))
        lines.push(`${indent}  }`)
        lines.push(`${indent}}`)
        break
      case 'return':
        lines.push(
          `${indent}return ${compileExpression(instr.value, declared)};`,
        )
        break
      case 'call':
        lines.push(
          `${indent}${taskIdent(instr.name)}(${instr.arguments.map((arg) => compileExpression(arg, declared)).join(', ')});`,
        )
        break
      case 'assert':
        lines.push(
          `${indent}if (!(${compileCondition(instr.condition, declared)})) throw new Error(${JSON.stringify(`Falló la verificación '${instr.description}'.`)});`,
        )
        break
      case 'test-block': {
        const saved = [...declared]
        lines.push(`${indent}{`)
        lines.push(`${indent}  const __ismaTestValues = [${saved.join(', ')}];`)
        lines.push(`${indent}  const __ismaTestConstants = new Set(__ismaConstants);`)
        lines.push(`${indent}  try {`)
        lines.push(`${indent}    (() => {`)
        lines.push(...compileInstructions(instr.body, new Set(declared), `${indent}      `))
        lines.push(`${indent}    })();`)
        lines.push(`${indent}    console.log(${JSON.stringify(`[OK] Prueba '${instr.name}' superada.`)});`)
        lines.push(`${indent}  } catch (__ismaTestError) {`)
        lines.push(`${indent}    if (__ismaTestError instanceof __ismaSandboxError) throw __ismaTestError;`)
        lines.push(`${indent}    console.log(${JSON.stringify(`[FALLO] Prueba '${instr.name}': `)} + (__ismaTestError instanceof Error ? __ismaTestError.message : String(__ismaTestError)));`)
        lines.push(`${indent}  } finally {`)
        for (const [index, id] of saved.entries()) lines.push(`${indent}    ${id} = __ismaTestValues[${index}];`)
        lines.push(`${indent}    __ismaConstants.clear(); for (const __ismaName of __ismaTestConstants) __ismaConstants.add(__ismaName);`)
        lines.push(`${indent}  }`)
        lines.push(`${indent}}`)
        break
      }
      default:
        throw new IsmaError(
          `No se puede exportar la instrucción '${instr.kind}' a JavaScript.`,
          {
            line: instr.line,
            hint: 'Ejecuta el programa con IsmaCode o elimina esa instrucción del archivo que quieras exportar.',
          },
        )
    }
  }
  return lines
}

function collectMemoryIdentifiers(program: Program): Set<string> {
  const names = new Set<string>()
  function visit(instructions: Instruction[]): void {
    for (const instr of instructions) {
      if (instr.kind === 'store' || instr.kind === 'change' || instr.kind === 'append' ||
          instr.kind === 'remove' || instr.kind === 'add-field' || instr.kind === 'set-field' ||
          instr.kind === 'remove-field' || instr.kind === 'set-index') {
        names.add(jsIdent(instr.name))
      }
      if (instr.kind === 'condition') {
        visit(instr.body); visit(instr.otherwise)
      } else if (instr.kind === 'match') {
        for (const branch of instr.cases) visit(branch.body)
      } else if (instr.kind === 'try-catch') {
        visit(instr.body); visit(instr.handler)
      } else if (instr.kind === 'repeat' || instr.kind === 'while' || instr.kind === 'range-loop' ||
                 instr.kind === 'for-each' || instr.kind === 'test-block') {
        visit(instr.body)
      }
    }
  }
  for (const fn of program.functions) visit(fn.body)
  visit(program.instructions)
  return names
}

export function exportProgramToJavaScript(program: Program): string {
  temporaryIdentifierCounter = 0
  const out: string[] = [
    '// generado automáticamente por IsmaCode 1.0.0',
    String.raw`function __ismaNorm(s) { return s.normalize('NFD').replace(/([nN])\u0303|[\u0300-\u036f]/g, function(_match, enye) { return enye ? (enye === 'n' ? 'ñ' : 'Ñ') : ''; }).toLocaleLowerCase('es').replace(/\s+/g, ' ').trim(); }
const __ismaUnset = Symbol('isma-unset');
const __ismaConstants = new Set();
function __ismaGuard(name) { if (__ismaConstants.has(name)) throw new Error("No puedes modificar la constante '" + name + "'."); }
class __ismaSandboxError extends Error {}
function __ismaIterable(value) { if (!Array.isArray(value)) throw new Error('Solo puedo recorrer una lista.'); return [...value]; }
function __ismaRead(v, name) { if (v === __ismaUnset) throw new Error("Todavía no has guardado '" + name + "'."); return v; }
function __ismaKey(value) { if (typeof value !== 'string') throw new Error('La clave de un objeto debe ser texto.'); return __ismaNorm(value); }
function __ismaObject(entries) { const value = Object.create(null); for (const [readKey, readValue] of entries) { const key = readKey(); if (Object.hasOwn(value, key)) throw new Error('El objeto repite un campo.'); value[key] = readValue(); } return value; }
function __ismaCalc(left, op, right) { if (op === 'sumar' && Array.isArray(left) && Array.isArray(right)) { if (left.length + right.length > 100000) throw new __ismaSandboxError('La lista supera el límite seguro de 100000 elementos.'); return [...left, ...right]; } if (op === 'sumar' && typeof left === 'string' && typeof right === 'string') { if (left.length + right.length > 500000) throw new __ismaSandboxError('El texto supera el límite seguro de 500000 caracteres.'); return left + right; } if (typeof left !== 'number' || typeof right !== 'number') throw new Error('Para hacer cálculos necesito números.'); if ((op === 'dividir' || op === 'modulo') && right === 0) throw new Error('No puedo dividir entre cero.'); let value; if (op === 'sumar') value = left + right; else if (op === 'restar') value = left - right; else if (op === 'multiplicar') value = left * right; else if (op === 'modulo') value = left % right; else value = left / right; if (!Number.isFinite(value)) throw new Error('El cálculo produce un número fuera del límite permitido.'); return value === 0 ? 0 : value; }
function __ismaAppend(current, value, name) { if (Array.isArray(current)) { if (current.length >= 100000) throw new __ismaSandboxError('La lista ' + name + ' ha alcanzado el límite de 100000 elementos.'); return [...current, value]; } return __ismaCalc(current, 'sumar', value); }
function __ismaFormat(root, display) {
  let length = 0, nodes = 0; const parts = [], active = new WeakSet();
  function append(s) { length += s.length; if (length > 500000) throw new __ismaSandboxError('El texto supera el límite seguro de 500000 caracteres.'); parts.push(s); }
  function write(x, depth, human) {
    if (++nodes > 100000 || depth > 100) throw new __ismaSandboxError('El valor supera el límite seguro de formato.');
    if (x === __ismaUnset) throw new Error('Todavía no has guardado el valor.');
    if (x === null || typeof x !== 'object') {
      if (typeof x === 'string' && x.length > 500000 - length) throw new __ismaSandboxError('El texto supera el límite seguro de 500000 caracteres.');
      append(human ? (x === null ? 'nulo' : x === true ? 'verdadero' : x === false ? 'falso' : String(x)) : JSON.stringify(x)); return;
    }
    if (active.has(x)) throw new __ismaSandboxError('No se puede formatear un valor circular.');
    active.add(x); try {
      const array = Array.isArray(x), keys = array ? [] : Object.keys(x), size = array ? x.length : keys.length;
      if (size > 100000 - nodes) throw new __ismaSandboxError('El valor supera el límite seguro de formato.');
      if (!human || !array) append(array ? '[' : '{');
      for (let i = 0; i < size; i++) {
        if (i) append(human && array ? ', ' : ',');
        if (!array) { const key = keys[i]; if (key.length > 500000 - length) throw new __ismaSandboxError('El texto supera el límite seguro de 500000 caracteres.'); append(JSON.stringify(key) + ':'); }
        write(array ? (x[i] ?? null) : x[keys[i]], depth + 1, human && array);
      }
      if (!human || !array) append(array ? ']' : '}');
    } finally { active.delete(x); }
  }
  write(root, 0, display); return parts.join('');
}
function __ismaStr(v) { return __ismaFormat(v, true); }
function __ismaJson(v) { return __ismaFormat(v, false); }
function __ismaEq(a, b, exact = false) { const pending = [[a,b]], seen = new WeakMap(); let count = 0; while (pending.length) { if (++count > 100000) throw new __ismaSandboxError('La comparación supera el límite seguro de valores.'); const [x,y] = pending.pop(); if (x === y) continue; if (typeof x === 'string' && typeof y === 'string') { if (exact ? x !== y : __ismaNorm(x) !== __ismaNorm(y)) return false; continue; } if (x === null || y === null || typeof x !== 'object' || typeof y !== 'object' || Array.isArray(x) !== Array.isArray(y)) return false; let pairs = seen.get(x); if (pairs && pairs.has(y)) continue; if (!pairs) { pairs = new WeakSet(); seen.set(x,pairs); } pairs.add(y); const keys = Object.keys(x); if (keys.length !== Object.keys(y).length) return false; if (count + pending.length + keys.length > 100000) throw new __ismaSandboxError('La comparación supera el límite seguro de valores.'); for (const k of keys) { if (!Object.hasOwn(y,k)) return false; pending.push([x[k],y[k]]); } } return true; }
function __ismaCompare(a, op, b) { if (op === 'igual' || op === 'distinto') return op === 'igual' ? __ismaEq(a,b) : !__ismaEq(a,b); if (op === 'esta-vacio' || op === 'no-esta-vacio') { const empty = a === null || (typeof a === 'string' ? a.trim().length === 0 : Array.isArray(a) ? a.length === 0 : typeof a === 'object' ? Object.keys(a).length === 0 : false); return op === 'esta-vacio' ? empty : !empty; } if (op === 'empieza-por' || op === 'termina-en') { if (typeof a !== 'string' || typeof b !== 'string') throw new Error('Para comprobar cómo empieza o termina un texto necesito dos textos.'); return op === 'empieza-por' ? __ismaNorm(a).startsWith(__ismaNorm(b)) : __ismaNorm(a).endsWith(__ismaNorm(b)); } if (op === 'contiene' || op === 'no-contiene' || op === 'contiene-exacto' || op === 'no-contiene-exacto') { let yes; const exact = op.endsWith('-exacto'); if (Array.isArray(a)) yes = a.some(x => __ismaEq(x,b,exact)); else if (typeof a === 'string') { if (typeof b !== 'string') throw new Error('Para comprobar si un texto contiene otro necesito texto.'); yes = exact ? a.includes(b) : __ismaNorm(a).includes(__ismaNorm(b)); } else throw new Error('Solo una lista o un texto pueden contener elementos.'); return (op === 'contiene' || op === 'contiene-exacto') ? yes : !yes; } if (op === 'tiene-campo' || op === 'no-tiene-campo') { if (a === null || typeof a !== 'object' || Array.isArray(a)) throw new Error('Solo un objeto puede tener campos.'); if (typeof b !== 'string') throw new Error('El nombre del campo debe ser un texto.'); const yes = Object.keys(a).some(k => __ismaNorm(k) === __ismaNorm(b)); return op === 'tiene-campo' ? yes : !yes; } if (typeof a !== 'number' || typeof b !== 'number') throw new Error('Para comparar tamaños necesito dos números.'); if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error('Para comparar tamaños necesito dos números finitos.'); if (op === 'mayor') return a > b; if (op === 'menor') return a < b; if (op === 'mayor-o-igual') return a >= b; if (op === 'menor-o-igual') return a <= b; throw new Error('Comparador no soportado.'); }
function __ismaField(value, field) { if (value === null || Array.isArray(value) || typeof value !== 'object') throw new Error('Solo los datos JSON con campos permiten consultar un campo.'); if (Object.hasOwn(value,field)) return value[field]; let found = null; for (const key of Object.keys(value)) { if (__ismaNorm(key) === __ismaNorm(field)) { if (found !== null) throw new Error("El campo '" + field + "' es ambiguo porque aparece con distintas mayúsculas o tildes."); found = key; } } if (found === null) throw new Error("Los datos JSON no tienen el campo '" + field + "'."); return value[found]; }
function __ismaKeys(value) { if (value === null || Array.isArray(value) || typeof value !== 'object') throw new Error('Solo puedo obtener los campos de un objeto.'); return Object.keys(value); }
function __ismaCount(value, target) { if (target === 'object') { if (value === null || Array.isArray(value) || typeof value !== 'object') throw new Error('Solo puedo contar los campos de un objeto.'); return Object.keys(value).length; } if (!Array.isArray(value)) throw new Error('Solo puedo contar los elementos de una lista.'); return value.length; }
function __ismaIndex(source, getPosition) { if (!Array.isArray(source)) throw new Error('Solo puedo obtener un elemento por posición de una lista.'); if (!source.length) throw new Error('La lista está vacía y no tiene elementos para leer.'); const position = getPosition(); if (position === 'first') return source[0]; if (position === 'last') return source[source.length - 1]; if (typeof position !== 'number' || !Number.isInteger(position) || position < 1) throw new Error('La posición de un elemento debe ser un número entero a partir de 1.'); if (position > source.length) throw new Error('La lista solo tiene ' + source.length + (source.length === 1 ? ' elemento' : ' elementos') + '; no existe la posición ' + position + '.'); return source[position-1]; }
function __ismaSetIndex(current, getPosition, getValue, name) { if (!Array.isArray(current)) throw new Error("'" + name + "' no es una lista."); if (!current.length) throw new Error("La lista '" + name + "' está vacía y no tiene elementos para actualizar."); const position = getPosition(); if (typeof position !== 'number' || !Number.isInteger(position) || position < 1) throw new Error('La posición de un elemento debe ser un número entero a partir de 1.'); if (position > current.length) throw new Error('La lista solo tiene ' + current.length + (current.length === 1 ? ' elemento' : ' elementos') + '; no existe la posición ' + position + '.'); const updated = [...current]; updated[position - 1] = getValue(); return updated; }
function __ismaRemove(current, getValue, name) { if (!Array.isArray(current)) throw new Error("'" + name + "' no es una lista."); const value = getValue(); const index = current.findIndex(item => __ismaEq(item, value)); return index < 0 ? current : current.filter((_item, i) => i !== index); }
function __ismaMutateField(current, name, field, op, getValue) { if (current === null || Array.isArray(current) || typeof current !== 'object') throw new Error("'" + name + "' no es un objeto con campos."); const keys = Object.keys(current); const matches = Object.hasOwn(current, field) ? [field] : keys.filter(key => __ismaNorm(key) === __ismaNorm(field)); if (op === 'add-field') { if (keys.some(key => __ismaNorm(key) === __ismaNorm(field))) throw new Error('El objeto ya tiene el campo ' + field + '.'); if (keys.length >= 10000) throw new __ismaSandboxError('El objeto alcanzó el límite seguro de campos.'); } else { if (!matches.length) throw new Error('El objeto no tiene el campo ' + field + '.'); if (matches.length > 1) throw new Error('El campo ' + field + ' es ambiguo.'); } const value = op === 'remove-field' ? null : getValue(); const out = Object.create(null); for (const key of keys) if (!(op === 'remove-field' && key === matches[0])) out[key] = current[key]; if (op === 'add-field') out[field] = value; else if (op === 'set-field') out[matches[0]] = value; return out; }
function __ismaRandomItem(source) { if (!Array.isArray(source)) throw new Error('Solo puedo elegir al azar un elemento de una lista.'); if (!source.length) throw new Error('La lista está vacía y no puedo elegir un elemento al azar.'); return source[Math.floor(Math.random() * source.length)]; }
function __ismaTransform(op, value) { if (op === 'mayusculas') return __ismaStr(value).toLocaleUpperCase('es'); if (op === 'minusculas') return __ismaStr(value).toLocaleLowerCase('es'); if (op === 'redondear') { if (typeof value !== 'number') throw new Error('Solo puedo redondear números.'); const rounded = Math.round(value); return rounded === 0 ? 0 : rounded; } if (typeof value === 'string') { if (value.length > 500000) throw new __ismaSandboxError('El texto supera el límite seguro de 500000 caracteres.'); let count = 0; for (const _ of new Intl.Segmenter('es', {granularity:'grapheme'}).segment(value)) count++; return count; } if (Array.isArray(value)) return value.length; if (value !== null && typeof value === 'object') return Object.keys(value).length; return __ismaStr(value).length; }
function __ismaFromJson(value) {
  if (typeof value !== 'string') throw new Error('Para leer JSON necesito un texto.');
  let parsed; try { parsed = JSON.parse(value); } catch (_error) { throw new Error('El texto no contiene JSON válido.'); }
  let count = 0, bytes = 0;
  function text(s) { if (s.length > 500000) throw new Error('El JSON supera el límite de caracteres por texto.'); for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 128) bytes++; else if (c < 2048) bytes += 2; else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; } else bytes += 3; if (bytes > 10000000) throw new Error('El JSON supera el límite de bytes de texto.'); } }
  function check(item, depth) {
    if (++count > 100000 || depth > 100) throw new Error('El JSON supera el límite seguro de valores o niveles.');
    if (typeof item === 'string') text(item);
    else if (typeof item === 'number' && !Number.isFinite(item)) throw new Error('El JSON contiene un número fuera del límite permitido.');
    else if (item !== null && typeof item === 'object') { const keys = Object.keys(item); if (!Array.isArray(item) && keys.length > 10000) throw new Error('El JSON supera el límite de campos.'); for (const key of keys) { if (!Array.isArray(item)) text(key); check(item[key], depth + 1); } }
  }
  check(parsed, 0); return parsed;
}
function __ismaTruthy(v) { return v !== false && v !== null && v !== 0 && v !== '' && !(Array.isArray(v) && v.length === 0); }`,
    `function __ismaInRange(v, a, b) { if (typeof a !== 'number' || typeof b !== 'number') throw new Error('Los límites de un rango en Según deben ser números.'); return typeof v === 'number' && v >= Math.min(a,b) && v <= Math.max(a,b); }`,
    `function __ismaRandInt(a, b) { if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) throw new Error('Para elegir un número al azar necesito dos números finitos.'); const low = Math.ceil(Math.min(a,b)), high = Math.floor(Math.max(a,b)); if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high) || high < low || !Number.isSafeInteger(high-low+1)) throw new Error('El intervalo aleatorio debe contener enteros seguros.'); return Math.floor(Math.random() * (high-low+1)) + low; }`,
  ]
  const globals = collectMemoryIdentifiers(program)
  if (globals.size) out.push(`let ${[...globals].map((id) => `${id} = __ismaUnset`).join(', ')};`)
  for (const fn of program.functions) {
    const params = fn.parameters.map(jsIdent)
    out.push(`function ${taskIdent(fn.name)}(${params.join(', ')}) {`)
    out.push(`  const __ismaSavedConstants = new Set(__ismaConstants);`)
    out.push(`  try {`)
    out.push(...compileInstructions(fn.body, new Set([...globals, ...params]), '    '))
    out.push(`  } finally { __ismaConstants.clear(); for (const __ismaName of __ismaSavedConstants) __ismaConstants.add(__ismaName); }`)
    out.push('}')
    out.push('')
  }
  out.push(...compileInstructions(program.instructions, new Set(globals)))
  return out.join('\n')
}
