import type {
  ConditionNode,
  Expression,
  Instruction,
  Program,
} from './types.js'

// exportador a js normal, un poco cutre pero saca codigo q corre directo en node

const jsIdent = (name: string): string => {
  let s = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  s = s.replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  if (!s) return '_var'
  if (/^\d/.test(s)) return '_' + s
  return s
}

function compileExpression(
  expr: Expression,
  declared: ReadonlySet<string>,
): string {
  switch (expr.kind) {
    case 'literal':
      return JSON.stringify(expr.value)
    case 'memory':
      return jsIdent(expr.name)
    case 'maybe-memory': {
      const id = jsIdent(expr.name)
      return declared.has(id) ? id : JSON.stringify(expr.raw)
    }
    case 'list':
      return `[${expr.items.map((item) => compileExpression(item, declared)).join(', ')}]`
    case 'object':
      return `{ ${expr.fields.map((f) => `${JSON.stringify(f.name)}: ${compileExpression(f.value, declared)}`).join(', ')} }`
    case 'count':
      return expr.target === 'object'
        ? `Object.keys(${compileExpression(expr.value, declared)}).length`
        : `${compileExpression(expr.value, declared)}.length`
    case 'keys':
      return `Object.keys(${compileExpression(expr.source, declared)})`
    case 'index': {
      const src = compileExpression(expr.source, declared)
      if (expr.position === 'first') return `${src}[0]`
      if (expr.position === 'last') return `${src}[${src}.length - 1]`
      return `${src}[(${compileExpression(expr.position, declared)}) - 1]`
    }
    case 'field':
      return `${compileExpression(expr.source, declared)}[${JSON.stringify(expr.field)}]`
    case 'calculation': {
      const opMap = {
        sumar: '+',
        restar: '-',
        multiplicar: '*',
        dividir: '/',
        modulo: '%',
      }
      return `(${compileExpression(expr.left, declared)} ${opMap[expr.operator]} ${compileExpression(expr.right, declared)})`
    }
    case 'call':
      return `${jsIdent(expr.name)}(${expr.arguments.map((arg) => compileExpression(arg, declared)).join(', ')})`
    case 'random-number':
      return `Math.floor(Math.random() * ((${compileExpression(expr.max, declared)}) - (${compileExpression(expr.min, declared)}) + 1)) + (${compileExpression(expr.min, declared)})`
    case 'random-item': {
      const src = compileExpression(expr.source, declared)
      return `${src}[Math.floor(Math.random() * ${src}.length)]`
    }
    case 'transform': {
      const val = compileExpression(expr.value, declared)
      if (expr.operation === 'mayusculas') return `String(${val}).toUpperCase()`
      if (expr.operation === 'minusculas') return `String(${val}).toLowerCase()`
      if (expr.operation === 'redondear') return `Math.round(${val})`
      return `${val}.length`
    }
    case 'to-json':
      return `JSON.stringify(${compileExpression(expr.value, declared)})`
    case 'from-json':
      return `JSON.parse(${compileExpression(expr.value, declared)})`
  }
}
function compileCondition(
  cond: ConditionNode,
  declared: ReadonlySet<string>,
): string {
  if (cond.kind === 'truthy') {
    const val = compileExpression(cond.value, declared)
    return cond.negated ? `!(${val})` : `Boolean(${val})`
  }
  if (cond.kind === 'compound') {
    return `(${compileCondition(cond.left, declared)} ${cond.operator === 'y' ? '&&' : '||'} ${compileCondition(cond.right, declared)})`
  }
  let l = compileExpression(cond.left, declared)
  const r = compileExpression(cond.right, declared)
  switch (cond.operator) {
    case 'igual':
      return `(${l} === ${r})`
    case 'distinto':
      return `(${l} !== ${r})`
    case 'mayor':
      return `(${l} > ${r})`
    case 'menor':
      return `(${l} < ${r})`
    case 'mayor-o-igual':
      return `(${l} >= ${r})`
    case 'menor-o-igual':
      return `(${l} <= ${r})`
    case 'contiene':
      return `${l}.includes(${r})`
    case 'no-contiene':
      return `!${l}.includes(${r})`
    case 'empieza-por':
      return `String(${l}).startsWith(${r})`
    case 'termina-en':
      return `String(${l}).endsWith(${r})`
    case 'tiene-campo':
      return `Object.hasOwn(${l}, ${r})`
    case 'no-tiene-campo':
      return `!Object.hasOwn(${l}, ${r})`
    case 'esta-vacio':
      return `(!${l} || ${l}.length === 0)`
    case 'no-esta-vacio':
      return `(Boolean(${l}) && ${l}.length > 0)`
  }
}

function compileTemplate(text: string): string {
  const unquoted =
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith('“') && text.endsWith('”'))
      ? text.slice(1, -1)
      : text
  const escaped = unquoted.replace(/`/g, '\\`').replace(/\$/g, '\\$')
  const interpolated = escaped.replace(/\{([^{}]+)\}/g, (_, inner: string) => {
    const trimmed = inner.trim()
    if (trimmed.includes('.')) {
      const [obj, field] = trimmed.split('.')
      return `\${${jsIdent(obj)}[${JSON.stringify(field.trim())}]}`
    }
    return `\${${jsIdent(trimmed)}}`
  })
  return `\`${interpolated}\``
}
function compileInstructions(
  instructions: Instruction[],
  declared: Set<string>,
  indent = '',
): string[] {
  const lines: string[] = []
  for (const instr of instructions) {
    switch (instr.kind) {
      case 'print':
        lines.push(`${indent}console.log(${compileTemplate(instr.text)});`)
        break
      case 'store': {
        const id = jsIdent(instr.name)
        const val = compileExpression(instr.value, declared)
        if (!declared.has(id)) {
          declared.add(id)
          lines.push(
            `${indent}${instr.constant ? 'const' : 'let'} ${id} = ${val};`,
          )
        } else {
          lines.push(`${indent}${id} = ${val};`)
        }
        break
      }
      case 'change': {
        const id = jsIdent(instr.name)
        const opMap = {
          sumar: '+=',
          restar: '-=',
          multiplicar: '*=',
          dividir: '/=',
          modulo: '%=',
        }
        lines.push(
          `${indent}${id} ${opMap[instr.operator]} ${compileExpression(instr.value, declared)};`,
        )
        break
      }
      case 'append':
        lines.push(
          `${indent}${jsIdent(instr.name)}.push(${compileExpression(instr.value, declared)});`,
        )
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
        const subj = `_match_${instr.line}`
        lines.push(
          `${indent}const ${subj} = ${compileExpression(instr.subject, declared)};`,
        )
        instr.cases.forEach((c, idx) => {
          const prefix = idx === 0 ? 'if' : 'else if'
          if (c.pattern.kind === 'default') {
            lines.push(`${indent}else {`)
          } else if (c.pattern.kind === 'range') {
            lines.push(
              `${indent}${prefix} (${subj} >= ${compileExpression(c.pattern.min, declared)} && ${subj} <= ${compileExpression(c.pattern.max, declared)}) {`,
            )
          } else if (c.pattern.kind === 'value') {
            lines.push(
              `${indent}${prefix} (${subj} === ${compileExpression(c.pattern.value, declared)}) {`,
            )
          } else {
            const opMap: Record<string, string> = {
              mayor: '>',
              menor: '<',
              'mayor-o-igual': '>=',
              'menor-o-igual': '<=',
              distinto: '!==',
              igual: '===',
            }
            lines.push(
              `${indent}${prefix} (${subj} ${opMap[c.pattern.operator] ?? '==='} ${compileExpression(c.pattern.value, declared)}) {`,
            )
          }
          lines.push(
            ...compileInstructions(c.body, new Set(declared), `${indent}  `),
          )
          lines.push(`${indent}}`)
        })
        break
      }
      case 'try-catch': {
        lines.push(`${indent}try {`)
        lines.push(
          ...compileInstructions(instr.body, new Set(declared), `${indent}  `),
        )
        const errId = instr.errorName ? jsIdent(instr.errorName) : '_err'
        lines.push(`${indent}} catch (${errId}) {`)
        lines.push(
          ...compileInstructions(
            instr.handler,
            new Set([...declared, errId]),
            `${indent}  `,
          ),
        )
        lines.push(`${indent}}`)
        break
      }
      case 'repeat':
        lines.push(
          `${indent}for (let _i = 0; _i < ${compileExpression(instr.times, declared)}; _i++) {`,
        )
        lines.push(
          ...compileInstructions(instr.body, new Set(declared), `${indent}  `),
        )
        lines.push(`${indent}}`)
        break
      case 'range-loop': {
        const item = jsIdent(instr.itemName)
        lines.push(
          `${indent}for (let ${item} = ${compileExpression(instr.from, declared)}; ${item} <= ${compileExpression(instr.to, declared)}; ${item}++) {`,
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
      case 'for-each': {
        let item = jsIdent(instr.itemName)
        lines.push(
          `${indent}for (const ${item} of ${compileExpression(instr.source, declared)}) {`,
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
        lines.push(
          `${indent}while (${compileCondition(instr.condition, declared)}) {`,
        )
        lines.push(
          ...compileInstructions(instr.body, new Set(declared), `${indent}  `),
        )
        lines.push(`${indent}}`)
        break
      case 'return':
        lines.push(
          `${indent}return ${compileExpression(instr.value, declared)};`,
        )
        break
      case 'call':
        lines.push(
          `${indent}${jsIdent(instr.name)}(${instr.arguments.map((arg) => compileExpression(arg, declared)).join(', ')});`,
        )
        break
      case 'assert':
        lines.push(
          `${indent}if (!(${compileCondition(instr.condition, declared)})) throw new Error(${JSON.stringify(`Falló verificación: ${instr.description}`)});`,
        )
        break
      case 'test-block':
        lines.push(`${indent}// Prueba: ${instr.name}`)
        lines.push(`${indent}(() => {`)
        lines.push(
          ...compileInstructions(instr.body, new Set(declared), `${indent}  `),
        )
        lines.push(
          `${indent}  console.log(${JSON.stringify(`[OK] Prueba '${instr.name}' superada.`)});`,
        )
        lines.push(`${indent}})();`)
        break
      default:
        lines.push(
          `${indent}// [${instr.kind}] ejecutado por el motor IsmaCode 1.0.0`,
        )
        break
    }
  }
  return lines
}

export function exportProgramToJavaScript(program: Program): string {
  const out: string[] = ['// Generado automáticamente por IsmaCode 1.0.0']
  for (const fn of program.functions) {
    const params = fn.parameters.map(jsIdent)
    out.push(`function ${jsIdent(fn.name)}(${params.join(', ')}) {`)
    out.push(...compileInstructions(fn.body, new Set(params), '  '))
    out.push('}')
    out.push('')
  }
  out.push(...compileInstructions(program.instructions, new Set()))
  return out.join('\n')
}
