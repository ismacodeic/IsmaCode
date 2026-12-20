import assert from 'node:assert/strict'
import test from 'node:test'
import { executeProgram, parseProgram } from '../src/ismacode/interpreter.js'
import { IsmaSandboxError } from '../src/ismacode/errors.js'
import type { Instruction, IsmaValue, Program } from '../src/ismacode/types.js'

test('RUN-R3-01: orden total en listas mixtas y validación de campos', () => {
  const sort: Instruction = { kind: 'pipeline', source: { kind: 'memory', name: 'datos' }, steps: [{ kind: 'sort', direction: 'asc' }], targetName: 'resultado', line: 1 }
  for (const input of [[100, '20', 3], ['20', 100, 3], [3, '20', 100]]) {
    const result = executeProgram({ instructions: [sort], functions: [] }, { engine: 'interpreter', initialMemory: new Map<string, IsmaValue>([['datos', input]]) })
    assert.deepEqual(result.memory.get('resultado'), [3, 100, '20'])
  }
  const byField: Instruction = { ...sort, steps: [{ kind: 'sort', field: 'edad', direction: 'asc' }] }
  for (const input of [[{ edad: 1 }, null], [null]]) {
    assert.throws(() => executeProgram({ instructions: [byField], functions: [] }, { initialMemory: new Map<string, IsmaValue>([['datos', input]]) }), /campos|objeto/i)
  }
})

test('RUN-R3-04: rangos solo aceptan enteros seguros en ambos motores', () => {
  for (const engine of ['interpreter', 'jit'] as const) {
    assert.throws(() => executeProgram(parseProgram('Para i desde 9007199254740992 hasta 9007199254740994:\n Dime i\nFin'), { engine }), /enteros.*seguros/i)
    const result = executeProgram(parseProgram('Para i desde 9007199254740990 hasta 9007199254740991:\n Dime i\nFin'), { engine })
    assert.deepEqual(result.output, ['9007199254740990', '9007199254740991'])
  }
})

test('RUN-R3-03: evento no puede enlazar payload a una constante', () => {
  const source = 'Guarda constante secreto como "ORIG"\nCuando ocurra "ev" con secreto:\n Dime secreto\nFin\nEmite "ev" con "nuevo"'
  assert.throws(() => executeProgram(parseProgram(source), { engine: 'interpreter' }), /constante/i)
})

test('RUN-04: el temporizador está documentado y se ejecuta como simulación síncrona', () => {
  const program = parseProgram('Cada 60 segundos durante 3 veces:\n Dime "tick"\nFin')
  const originalSetTimeout = globalThis.setTimeout
  let scheduled = false
  try {
    globalThis.setTimeout = ((..._args: unknown[]) => {
      scheduled = true
      throw new Error('La simulación no debe programar una espera real.')
    }) as unknown as typeof setTimeout
    const result = executeProgram(program, { engine: 'interpreter' })
    assert.deepEqual(result.output, ['tick', 'tick', 'tick'])
    assert.equal(scheduled, false)
  } finally { globalThis.setTimeout = originalSetTimeout }
})

test('RUN-05: eventos recursivos respetan límite no capturable', () => {
  const source = 'Cuando ocurra "ping":\n Emite "ping"\nFin\nIntenta:\n Emite "ping"\nSi falla:\n Dime "escapado"\nFin'
  assert.throws(() => executeProgram(parseProgram(source), { engine: 'interpreter', maxSteps: 100_000 }), IsmaSandboxError)
})

test('RUN-05: Devuelve termina solo el listener y las suscripciones nuevas esperan al siguiente evento', () => {
  const source = `Para prueba:
Cuando ocurra "ping":
  Dime "primero"
  Cuando ocurra "ping":
    Dime "nuevo"
  Fin
  Devuelve 42
Fin
Cuando ocurra "ping":
  Dime "segundo"
Fin
Emite "ping"
Dime "entre"
Emite "ping"
Fin
Haz prueba`
  assert.deepEqual(executeProgram(parseProgram(source), { engine: 'interpreter' }).output, ['primero', 'segundo', 'entre', 'primero', 'segundo', 'nuevo'])
})

test('RUN-R3-05: resúmenes de pruebas también respetan el límite de salida', () => {
  const repeated: Instruction = {
    kind: 'repeat', times: { kind: 'literal', value: 11 }, line: 1,
    body: [{ kind: 'test-block', name: 'x'.repeat(1_000_000), body: [], line: 2 }],
  }
  assert.throws(() => executeProgram({ instructions: [repeated], functions: [] }, { engine: 'interpreter' }), IsmaSandboxError)
})

test('RUN-R3-02: esquemas y tablas prefieren campos exactos y rechazan ambigüedad y números no finitos', () => {
  const schema: Instruction = { kind: 'schema-define', name: 's', fields: [{ name: 'cafe', type: 'numero' }], line: 1 }
  const validate: Instruction = { kind: 'schema-validate', target: { kind: 'memory', name: 'dato' }, schemaName: 's', line: 2 }
  const runSchema = (dato: IsmaValue) => executeProgram({ instructions: [schema, validate], functions: [] }, { initialMemory: new Map([['dato', dato]]) })
  assert.throws(() => runSchema({ 'Café': 5, cafe: 'no-num' }), /tipo numero/i)
  assert.throws(() => runSchema({ cafe: Number.NaN }), /tipo numero/i)
  assert.throws(() => runSchema({ cafe: Number.POSITIVE_INFINITY }), /tipo numero/i)
  assert.throws(() => runSchema({ 'CAFÉ': 5, 'Cafe': 1 }), /ambiguo/i)
  assert.doesNotThrow(() => runSchema({ 'Café': 5, cafe: 1 }))
  const table: Instruction[] = [
    { kind: 'table-create', name: 't', line: 1 },
    { kind: 'table-insert', table: 't', value: { kind: 'memory', name: 'dato' }, line: 2 },
    { kind: 'table-query', table: 't', field: 'cafe', operator: 'mayor', value: { kind: 'literal', value: 50 }, targetName: 'res', line: 3 },
  ]
  const query = (dato: IsmaValue) => executeProgram({ instructions: table, functions: [] }, { initialMemory: new Map([['dato', dato]]) }).memory.get('res')
  assert.deepEqual(query({ 'Café': 100, cafe: 1 }), [])
  assert.deepEqual(query({ otro: 10 }), [])
  assert.throws(() => query({ cafe: Number.NaN }), /números finitos/i)
  assert.throws(() => query({ cafe: Number.POSITIVE_INFINITY }), /números finitos/i)
  assert.throws(() => query({ 'CAFÉ': 100, 'Cafe': 1 }), /ambiguo/i)

  const ordered:Program={functions:[],instructions:[{kind:'condition',line:1,condition:{kind:'compare',left:{kind:'memory',name:'valor'},operator:'mayor',right:{kind:'literal',value:0}},body:[],otherwise:[]}]}
  for (const engine of ['interpreter','jit'] as const)
    assert.throws(()=>executeProgram(ordered,{engine,strictEngine:true,initialMemory:new Map([['valor',Number.NaN]])}),/números finitos/i,engine)
})

test('RUN-03: invariantes provocan rollback atómico en store, change y append', () => {
  const invariant: Instruction = { kind: 'invariant', condition: { kind: 'compare', left: { kind: 'memory', name: 'vida' }, operator: 'mayor-o-igual', right: { kind: 'literal', value: 0 } }, description: 'vida no negativa', line: 2 }
  const invalids: Instruction[] = [
    { kind: 'store', name: 'vida', value: { kind: 'literal', value: -1 }, constant: true, line: 3 },
    { kind: 'change', name: 'vida', operator: 'restar', value: { kind: 'literal', value: 20 }, line: 4 },
    { kind: 'append', name: 'vida', value: { kind: 'literal', value: -20 }, line: 5 },
  ]
  for (const invalid of invalids) {
    const program: Program = { functions: [], instructions: [
      { kind: 'store' as const, name: 'vida', value: { kind: 'literal' as const, value: 10 }, line: 1 }, invariant,
      { kind: 'try-catch' as const, body: [invalid], handler: [], line: 3 },
      { kind: 'change' as const, name: 'vida', operator: 'sumar' as const, value: { kind: 'literal' as const, value: 1 }, line: 6 },
      { kind: 'print' as const, text: '"{vida}"', line: 7 },
    ] }
    assert.deepEqual(executeProgram(program, { engine: 'interpreter' }).output, ['11'], invalid.kind)
  }
})

test('RUN-03: invariantes protegen también listas modificadas', () => {
  const program: Program = { functions: [], instructions: [
    { kind: 'store' as const, name: 'lista', value: { kind: 'list' as const, items: [{ kind: 'literal' as const, value: 1 }] }, line: 1 },
    { kind: 'invariant' as const, condition: { kind: 'compare' as const, left: { kind: 'count' as const, target: 'list' as const, value: { kind: 'memory' as const, name: 'lista' } }, operator: 'menor-o-igual' as const, right: { kind: 'literal' as const, value: 1 } }, description: 'máximo uno', line: 2 },
    { kind: 'try-catch' as const, body: [{ kind: 'append' as const, name: 'lista', value: { kind: 'literal' as const, value: 2 }, line: 3 }], handler: [], line: 3 },
    { kind: 'print' as const, text: '"{lista}"', line: 4 },
  ] }
  assert.deepEqual(executeProgram(program, { engine: 'interpreter' }).output, ['1'])
})

test('RUN-03/RUN-08: Añade optimizado revierte en sitio si rompe una garantía', () => {
  const program: Program = { functions: [], instructions: [
    { kind: 'store', name: 'lista', value: { kind: 'list', items: [{ kind: 'literal', value: 1 }] }, line: 1 },
    { kind: 'invariant', description: 'máximo uno', line: 2, condition: {
      kind: 'compare', left: { kind: 'count', target: 'list', value: { kind: 'memory', name: 'lista' } },
      operator: 'menor-o-igual', right: { kind: 'literal', value: 1 },
    } },
    { kind: 'try-catch', line: 3, body: [{ kind: 'append', name: 'lista', value: { kind: 'literal', value: 2 }, line: 3 }], handler: [
      { kind: 'print', text: '"rechazado"', line: 4 },
    ] },
    { kind: 'print', text: 'lista', line: 5 },
  ] }
  const result = executeProgram(program, { engine: 'interpreter' })
  assert.deepEqual(result.output, ['rechazado', '1'])
  assert.deepEqual(result.memory.get('lista'), [1])
})

test('RUN-03: capturar la violación no elude la garantía y conserva escrituras previas válidas', () => {
  const source = `Guarda vida como 10
Asegura que vida es mayor o igual que 0
Intenta:
  Guarda registro como 1
  Guarda vida como -1
Si falla:
  Dime "violación rechazada"
Fin
Suma 1 a vida
Dime "{vida}|{registro}"`
  const result = executeProgram(parseProgram(source), { engine: 'interpreter' })
  assert.deepEqual(result.output, ['violación rechazada', '11|1'])
  assert.equal(result.memory.get('vida'), 11)
  assert.equal(result.memory.get('registro'), 1)
})

test('RUN-03: la reproducción original revierte vida después de capturar la violación',()=>{
  const source='vida es 10\nAsegura que vida nunca baje de 0\nIntenta:\n vida es -50\nSi falla con e:\n Dime "{vida}"\nFin'
  const result=executeProgram(parseProgram(source),{engine:'interpreter'})
  assert.deepEqual(result.output,['10'])
  assert.equal(result.memory.get('vida'),10)
})

test('RUN-02: todas las rutas de escritura comprueban las constantes', () => {
  const lit = (value: IsmaValue) => ({ kind: 'literal' as const, value })
  const constant = (name: string, value: IsmaValue): Instruction => ({ kind: 'store', name, value: lit(value), constant: true, line: 1 })
  const cases: Array<{ name: string; instructions: Instruction[] }> = [
    { name: 'store', instructions: [constant('x', 1), { kind: 'store', name: 'x', value: lit(2), line: 2 }] },
    { name: 'change', instructions: [constant('x', 1), { kind: 'change', name: 'x', operator: 'sumar', value: lit(1), line: 2 }] },
    { name: 'append', instructions: [constant('lista', [1]), { kind: 'append', name: 'lista', value: lit(2), line: 2 }] },
    { name: 'remove', instructions: [constant('lista', [1]), { kind: 'remove', name: 'lista', value: lit(1), line: 2 }] },
    { name: 'add-field', instructions: [constant('obj', { x: 1 }), { kind: 'add-field', name: 'obj', field: 'y', value: lit(2), line: 2 }] },
    { name: 'set-field', instructions: [constant('obj', { x: 1 }), { kind: 'set-field', name: 'obj', field: 'x', value: lit(2), line: 2 }] },
    { name: 'remove-field', instructions: [constant('obj', { x: 1 }), { kind: 'remove-field', name: 'obj', field: 'x', line: 2 }] },
    { name: 'range-loop', instructions: [constant('i', 7), { kind: 'range-loop', from: lit(1), to: lit(1), itemName: 'i', body: [], line: 2 }] },
    { name: 'for-each', instructions: [constant('i', 7), { kind: 'for-each', source: lit([1]), itemName: 'i', body: [], line: 2 }] },
    { name: 'table-query', instructions: [constant('resultado', []), { kind: 'table-create', name: 't', line: 2 }, { kind: 'table-query', table: 't', targetName: 'resultado', line: 3 }] },
    { name: 'pipeline', instructions: [constant('resultado', []), { kind: 'pipeline', source: lit([1]), steps: [], targetName: 'resultado', line: 2 }] },
    { name: 'file-read', instructions: [constant('texto', 'anterior'), { kind: 'file-read', path: 'dato.txt', name: 'texto', format: 'text', line: 2 }] },
    { name: 'event payload', instructions: [constant('dato', 'original'), { kind: 'event-listen', eventName: 'ev', payloadName: 'dato', body: [], line: 2 }, { kind: 'event-emit', eventName: 'ev', payload: lit('nuevo'), line: 3 }] },
  ]
  const files = { readText: (_path: string) => 'leído', writeText: (_path: string, _contents: string) => {} }
  for (const engine of ['interpreter', 'jit'] as const) for (const item of cases) {
    assert.throws(
      () => executeProgram({ functions: [], instructions: item.instructions }, { engine, files }),
      /constante/i,
      `${engine}: ${item.name}`,
    )
  }
})

test('RUN-03: campos, consultas, archivos y variables temporales revierten ante una garantía', () => {
  const lit = (value: IsmaValue) => ({ kind: 'literal' as const, value })
  const ref = (name: string) => ({ kind: 'memory' as const, name })
  const count = (name: string) => ({ kind: 'count' as const, target: 'list' as const, value: ref(name) })
  const objectCount = (name: string) => ({ kind: 'count' as const, target: 'object' as const, value: ref(name) })
  const valid = (left: import('../src/ismacode/types.js').Expression, operator: import('../src/ismacode/types.js').ComparisonOperator, right: import('../src/ismacode/types.js').Expression) => ({
    kind: 'compare' as const, left, operator, right,
  })
  const inv = (condition: import('../src/ismacode/types.js').ConditionNode): Instruction => ({ kind: 'invariant', condition, description: 'límite seguro', line: 2 })
  const caught = (body: Instruction[]): Instruction => ({ kind: 'try-catch', body, handler: [], line: 3 })
  const cases: Array<{ name: string; program: Program; expected: IsmaValue }> = [
    { name: 'obj', expected: { score: 0 }, program: { functions: [], instructions: [
      { kind: 'store', name: 'obj', value: lit({ score: 0 }), line: 1 },
      inv(valid({ kind: 'field', source: ref('obj'), field: 'score' }, 'mayor-o-igual', lit(0))),
      caught([{ kind: 'set-field', name: 'obj', field: 'score', value: lit(-1), line: 3 }]),
    ] } },
    { name: 'obj', expected: { score: 0 }, program: { functions: [], instructions: [
      { kind: 'store', name: 'obj', value: lit({ score: 0 }), line: 1 },
      inv(valid({ kind: 'field', source: ref('obj'), field: 'score' }, 'mayor-o-igual', lit(0))),
      caught([{ kind: 'remove-field', name: 'obj', field: 'score', line: 3 }]),
    ] } },
    { name: 'obj', expected: { x: 1 }, program: { functions: [], instructions: [
      { kind: 'store', name: 'obj', value: lit({ x: 1 }), line: 1 },
      inv(valid(objectCount('obj'), 'menor-o-igual', lit(1))),
      caught([{ kind: 'add-field', name: 'obj', field: 'y', value: lit(2), line: 3 }]),
    ] } },
    { name: 'lista', expected: [1], program: { functions: [], instructions: [
      { kind: 'store', name: 'lista', value: lit([1]), line: 1 },
      inv(valid(count('lista'), 'mayor-o-igual', lit(1))),
      caught([{ kind: 'remove', name: 'lista', value: lit(1), line: 3 }]),
    ] } },
    { name: 'resultado', expected: [], program: { functions: [], instructions: [
      { kind: 'store', name: 'resultado', value: lit([]), line: 1 },
      { kind: 'table-create', name: 't', line: 2 },
      { kind: 'table-insert', table: 't', value: lit({ x: 1 }), line: 3 },
      { kind: 'table-insert', table: 't', value: lit({ x: 2 }), line: 4 },
      inv(valid(count('resultado'), 'menor-o-igual', lit(1))),
      caught([{ kind: 'table-query', table: 't', targetName: 'resultado', line: 6 }]),
    ] } },
    { name: 'datos', expected: [], program: { functions: [], instructions: [
      { kind: 'store', name: 'datos', value: lit([]), line: 1 },
      inv(valid(count('datos'), 'menor-o-igual', lit(1))),
      caught([{ kind: 'file-read', path: 'datos.json', name: 'datos', format: 'json', line: 3 }]),
    ] } },
    { name: 'i', expected: 0, program: { functions: [], instructions: [
      { kind: 'store', name: 'i', value: lit(0), line: 1 },
      inv(valid(ref('i'), 'menor-o-igual', lit(0))),
      caught([{ kind: 'range-loop', from: lit(1), to: lit(1), itemName: 'i', body: [], line: 3 }]),
    ] } },
    { name: 'i', expected: 0, program: { functions: [], instructions: [
      { kind: 'store', name: 'i', value: lit(0), line: 1 },
      { kind: 'store', name: 'datos', value: lit([1]), line: 2 },
      inv(valid(ref('i'), 'menor-o-igual', lit(0))),
      caught([{ kind: 'for-each', source: ref('datos'), itemName: 'i', body: [], line: 4 }]),
    ] } },
  ]
  const files = { readText: (_path: string) => '[1,2]', writeText: (_path: string, _contents: string) => {} }
  for (const engine of ['interpreter', 'jit'] as const) for (const item of cases) {
    const result = executeProgram(item.program, { engine, files })
    assert.deepEqual(result.memory.get(item.name), item.expected, `${engine}: ${item.name}`)
  }
})

test('RUN-07: pruebas aíslan tablas, eventos y artefactos web existentes', () => {
  const program: Program = { functions: [], instructions: [
    { kind: 'table-create', name: 't', line: 1 },
    { kind: 'web-create', title: 'original', theme: 'claro', accent: '#123456', elements: [], line: 2 },
    { kind: 'test-block', name: 'aislada', line: 3, body: [
      { kind: 'table-insert', table: 't', value: { kind: 'object', fields: [{ name: 'x', value: { kind: 'literal', value: 1 } }] }, line: 4 },
      { kind: 'event-listen', eventName: 'e', body: [{ kind: 'print', text: '"filtrado"', line: 5 }], line: 5 },
      { kind: 'web-add', element: { kind: 'text', text: 'temporal' }, line: 6 },
      { kind: 'web-create', title: 'extra', theme: 'claro', accent: '#123456', elements: [], line: 7 },
    ] },
    { kind: 'table-query', table: 't', targetName: 'filas', line: 8 },
    { kind: 'event-emit', eventName: 'e', line: 9 },
  ] }
  const result = executeProgram(program, { engine: 'interpreter' })
  assert.deepEqual(result.memory.get('filas'), [])
  assert.equal(result.output.includes('filtrado'), false)
  assert.equal(result.artifacts?.length, 1)
  const page = result.artifacts?.[0]
  assert.ok(page && page.kind === 'web')
  assert.deepEqual(page.elements, [])
})

test('RUN-06: recursión conserva variables asignadas dentro de Intenta', () => {
  const source = `Para suma con n:
 Si n es menor o igual que 0:
  Devuelve 0
 Fin
 Intenta:
  Guarda tmp como n
  Guarda anterior como n menos 1
  Guarda sub como el resultado de suma con anterior
  Guarda total como tmp mas sub
 Si falla con error:
  Devuelve 0
 Fin
 Devuelve total
Fin
Guarda res como el resultado de suma con 5
Dime res`
  const program = parseProgram(source)
  for (const engine of ['interpreter', 'jit'] as const)
    assert.deepEqual(executeProgram(program, { engine }).output, ['15'], engine)
})

test('RUN-09: crear dos veces una tabla existente no borra sus datos', () => {
  const program: Program = {functions:[], instructions:[
    {kind:'table-create',name:'t',line:1},
    {kind:'table-insert',table:'t',value:{kind:'object',fields:[{name:'x',value:{kind:'literal',value:1}}]},line:2},
    {kind:'try-catch',body:[{kind:'table-create',name:'t',line:3}],handler:[],line:3},
    {kind:'table-query',table:'t',targetName:'resultado',line:4},
  ]}
  const result = executeProgram(program, {engine:'interpreter'})
  assert.equal((result.memory.get('resultado') as IsmaValue[]).length, 1)
})

test('RUN-R2-03: un evento sin payload aísla su parámetro y restaura la variable exterior', () => {
  const source = 'dato es "externo"\nCuando ocurra "ev" con dato:\n Dime dato\nFin\nEmite "ev"\nDime dato'
  assert.deepEqual(executeProgram(parseProgram(source), {engine:'interpreter'}).output, ['nulo','externo'])
  const constant = 'Guarda constante dato como "externo"\nCuando ocurra "ev" con dato:\n Dime dato\nFin\nEmite "ev"'
  assert.throws(() => executeProgram(parseProgram(constant), {engine:'interpreter'}), /constante/i)
})

test('RUN-R2-02: actualizar y eliminar campo privilegia la coincidencia exacta en ambos motores', () => {
  const base: Instruction = { kind:'store', name:'obj', value:{kind:'literal',value:{'Café':1,cafe:2}}, line:1 }
  const update: Instruction = {kind:'set-field',name:'obj',field:'cafe',value:{kind:'literal',value:3},line:2}
  const remove: Instruction = {kind:'remove-field',name:'obj',field:'cafe',line:3}
  for (const engine of ['jit','interpreter'] as const) {
    assert.deepEqual({...executeProgram({functions:[],instructions:[base,update]}, {engine}).memory.get('obj') as object}, {'Café':1,cafe:3})
    assert.deepEqual({...executeProgram({functions:[],instructions:[base,remove]}, {engine}).memory.get('obj') as object}, {'Café':1})
    assert.throws(() => executeProgram({functions:[],instructions:[base,{...remove,field:'CAFE'}]}, {engine}), /ambiguo/i)
  }
})

test('RUN-R2-06: el título del gráfico y su resumen interpolan el mismo valor', () => {
  const result = executeProgram(parseProgram('mes es "abril"\nCrea un gráfico de barras llamado "Ventas {mes}" con datos A: 1'), {engine:'interpreter'})
  assert.match(result.output[0], /Ventas abril/)
  assert.equal(result.artifacts?.[0]?.title, 'Ventas abril')
})

test('RUN-R2-05: reactividad funciona con botones añadidos después y anidados en componentes', () => {
  const start: Instruction = {kind:'store',name:'puntos',value:{kind:'literal',value:10},line:1}
  const text = {kind:'text' as const,text:'Puntos: {puntos}'}
  const button = {kind:'button' as const,label:'Subir',action:{kind:'mutate' as const,target:'puntos',mode:'add' as const,value:1}}
  const create: Instruction = {kind:'web-create',title:'Web',theme:'oscuro',accent:'#000000',elements:[text],line:2}
  const add: Instruction = {kind:'web-add',element:button,line:3}
  const define: Instruction = {kind:'web-component-define',component:{name:'controles',parameters:[],elements:[button],line:1},line:1}
  const use: Instruction = {...create,elements:[text,{kind:'component-use',name:'controles',arguments:[]}]}
  for (const instructions of [[start,create,add], [start,define,use]]) {
    const result = executeProgram({functions:[],instructions},{engine:'interpreter'})
    const page = result.artifacts?.[0]
    assert.ok(page?.kind === 'web')
    const first = page.elements[0]
    assert.ok(first.kind === 'text')
    assert.equal(first.text, 'Puntos: {puntos}')
    assert.equal(page.initialState?.puntos, 10)
  }
})

test('RUN-R2-05: las plantillas capturan la raíz de rutas de campos anidadas',()=>{
  const nestedValue=(value:number):import('../src/ismacode/types.js').Expression=>({
    kind:'object',fields:[{name:'nivel',value:{kind:'object',fields:[{name:'valor',value:{kind:'literal',value}}]}}],
  })
  const instructions:Instruction[]=[
    {kind:'store',name:'objeto',value:nestedValue(7),line:1},
    {kind:'web-create',title:'Web',theme:'claro',accent:'#123456',elements:[{kind:'text',text:'Inicial: {objeto.nivel.valor}'}],line:2},
    {kind:'store',name:'objeto',value:nestedValue(8),line:3},
    {kind:'web-add',element:{kind:'text',text:'Nuevo: {objeto.nivel.valor}'},line:4},
  ]
  const page=executeProgram({functions:[],instructions},{engine:'interpreter'}).artifacts?.[0]
  assert.ok(page?.kind==='web')
  assert.deepEqual(page.elements.filter(e=>e.kind==='text').map(e=>e.text),['Inicial: 7','Nuevo: 8'])
})

test('RUN-R2-05: las plantillas capturan la raíz antes de resolver un campo explícito anidado',()=>{
  const profile=(city:string):import('../src/ismacode/types.js').Expression=>({
    kind:'object',fields:[{name:'direccion',value:{kind:'object',fields:[{name:'ciudad',value:{kind:'literal',value:city}}]}}],
  })
  const instructions:Instruction[]=[
    {kind:'store',name:'perfil',value:profile('Zaragoza'),line:1},
    {kind:'web-create',title:'Web',theme:'claro',accent:'#123456',elements:[{kind:'text',text:'Inicial: {el campo ciudad de perfil.direccion}'}],line:2},
    {kind:'store',name:'perfil',value:profile('Huesca'),line:3},
    {kind:'web-add',element:{kind:'text',text:'Nuevo: {el campo ciudad de perfil.direccion}'},line:4},
  ]
  const page=executeProgram({functions:[],instructions},{engine:'interpreter'}).artifacts?.[0]
  assert.ok(page?.kind==='web')
  assert.deepEqual(page.elements.filter(e=>e.kind==='text').map(e=>e.text),['Inicial: Zaragoza','Nuevo: Huesca'])
})

test('RUN-R2-05: reactividad respeta valores capturados y parámetros de componentes', () => {
  const instructions: Instruction[] = [
    {kind:'store',name:'puntos',value:{kind:'literal',value:1},line:1},
    {kind:'store',name:'usuario',value:{kind:'literal',value:{nombre:'Ana'}},line:1},
    {kind:'web-component-define',component:{name:'tarjeta',parameters:['titulo'],elements:[{kind:'text',text:'{titulo}: {usuario.nombre} / {puntos}'},{kind:'button',label:'+',action:{kind:'mutate',target:'puntos',mode:'add',value:1}}],line:1},line:1},
    {kind:'web-create',title:'Web',theme:'claro',accent:'#123456',elements:[{kind:'component-use',name:'tarjeta',arguments:['Marcador']}],line:2},
    {kind:'store',name:'usuario',value:{kind:'literal',value:{nombre:'Bea'}},line:3},
    {kind:'web-add',element:{kind:'text',text:'Otra: {usuario.nombre}'},line:4},
  ]
  const page = executeProgram({functions:[],instructions}, {engine:'interpreter'}).artifacts?.[0]
  assert.ok(page?.kind === 'web')
  assert.deepEqual(page.elements.filter(e=>e.kind==='text').map(e=>e.text), ['Marcador: Ana / {puntos}','Otra: Bea'])
})

test('RUN-R2-05: plantillas sobreviven a bloques de prueba y sesiones sin filtrar cambios', async () => {
  const {createRuntimeSession} = await import('../src/ismacode/runtime.js')
  const session = createRuntimeSession()
  const text = {kind:'text' as const,text:'N: {n}'}
  session.execute({functions:[],instructions:[{kind:'store',name:'n',value:{kind:'literal',value:1},line:1},{kind:'web-create',title:'web',theme:'claro',accent:'#000',elements:[text],line:2}]})
  session.execute({functions:[],instructions:[{kind:'test-block',name:'aislada',line:3,body:[{kind:'web-add',element:{kind:'text',text:'NO'},line:4}]}]})
  const result = session.execute({functions:[],instructions:[{kind:'web-add',element:{kind:'button',label:'+',action:{kind:'mutate',target:'n',mode:'add',value:1}},line:5}]})
  const page = result.artifacts?.[0]
  assert.ok(page?.kind === 'web')
  assert.deepEqual(page.elements.map(e=>e.kind==='text' ? e.text : e.kind), ['N: {n}','button'])
})

test('RUN-R2-08: la traza detecta cambios exactos de mayúsculas y tildes, incluso anidados', () => {
  const {instructions} = parseProgram('s es "cafe"\ns es "Café"')
  const nested: Instruction[] = [
    {kind:'store',name:'obj',value:{kind:'literal',value:{x:'hola'}},line:3},
    {kind:'set-field',name:'obj',field:'x',value:{kind:'literal',value:'HOLA'},line:4},
  ]
  const events: import('../src/ismacode/types.js').TraceEvent[] = []
  executeProgram({functions:[],instructions:[...instructions,...nested]}, {engine:'interpreter',trace:e=>events.push(e)})
  const changes = events.filter(e=>e.kind==='instruction-end').flatMap(e=>e.kind==='instruction-end'?e.memoryChanges:[])
  assert.equal(changes.filter(c=>c.name==='s').length,2)
  assert.equal(changes.filter(c=>c.name==='obj').length,2)
})

test('RUN-11: las trazas comparan solo enlaces escritos y respetan ámbitos anidados', () => {
  const instructions:Instruction[]=[
    {kind:'store',name:'x',value:{kind:'literal',value:2},line:1},
    {kind:'condition',condition:{kind:'truthy',value:{kind:'literal',value:true}},line:2,body:[{kind:'store',name:'x',value:{kind:'literal',value:3},line:3}],otherwise:[]},
    {kind:'test-block',name:'temporal',line:4,body:[{kind:'store',name:'x',value:{kind:'literal',value:99},line:5}]},
    {kind:'for-each',source:{kind:'list',items:[{kind:'literal',value:1},{kind:'literal',value:2}]},itemName:'temporal',line:6,body:[{kind:'change',name:'x',operator:'sumar',value:{kind:'literal',value:1},line:7}]},
  ]
  const initialMemory=new Map<string,IsmaValue>([['x',1],['temporal','anterior']])
  for(let i=0;i<5_000;i++) initialMemory.set(`sin-cambio-${i}`,{datos:Array(10).fill(i)})
  const events:import('../src/ismacode/types.js').TraceEvent[]=[]
  const result=executeProgram({functions:[],instructions},{engine:'interpreter',initialMemory,trace:event=>events.push(event)})
  const changesAt=(line:number)=>events.filter((event):event is Extract<import('../src/ismacode/types.js').TraceEvent,{kind:'instruction-end'}>=>event.kind==='instruction-end'&&event.line===line).at(-1)?.memoryChanges.map(change=>change.name)
  assert.deepEqual(changesAt(1),['x'])
  assert.deepEqual(changesAt(2),['x'])
  assert.deepEqual(changesAt(3),['x'])
  assert.deepEqual(changesAt(4),[])
  assert.deepEqual(changesAt(5),['x'])
  assert.deepEqual(changesAt(6),['x'])
  assert.deepEqual(result.memory.get('x'),5)
  assert.equal(result.memory.get('temporal'),'anterior')
})

test('SEC-07: interpolación web limita el tamaño antes de construir texto desmesurado', () => {
  const instructions: Instruction[] = [
    {kind:'store',name:'grande',value:{kind:'literal',value:'x'.repeat(300_000)},line:1},
    {kind:'web-create',title:'x',theme:'oscuro',accent:'#000',elements:[{kind:'text',text:'{grande}{grande}'}],line:2},
  ]
  assert.throws(() => executeProgram({functions:[],instructions},{engine:'interpreter'}), IsmaSandboxError)
})

test('SEC-07: muchos elementos web no pueden expandir memoria sin límite', () => {
  const elements = Array.from({length: 20}, () => ({kind:'text' as const,text:'{grande}'}))
  const instructions: Instruction[] = [
    {kind:'store',name:'grande',value:{kind:'literal',value:'x'.repeat(300_000)},line:1},
    {kind:'web-create',title:'x',theme:'oscuro',accent:'#000',elements,line:2},
  ]
  assert.throws(() => executeProgram({functions:[],instructions},{engine:'interpreter'}), IsmaSandboxError)
})

test('SEC-07: títulos interpolados también están limitados', () => {
  const instructions: Instruction[] = [
    {kind:'store',name:'x',value:{kind:'literal',value:'x'.repeat(300_000)},line:1},
    {kind:'chart-create',title:'{x}{x}',chartType:'barras',items:[],line:2},
  ]
  assert.throws(() => executeProgram({functions:[],instructions},{engine:'interpreter'}), IsmaSandboxError)
})

test('RUN-03: variables temporales de bucle respetan garantías y se restauran al fallar', () => {
  const loopBodies:Instruction[] = [
    {kind:'range-loop',itemName:'vida',from:{kind:'literal',value:-1},to:{kind:'literal',value:-1},line:3,body:[{kind:'print',text:'"no"',line:4}]},
    {kind:'for-each',itemName:'vida',source:{kind:'list',items:[{kind:'literal',value:-1}]},line:3,body:[{kind:'print',text:'"no"',line:4}]},
  ]
  for (const loop of loopBodies) {
    const program:Program={functions:[],instructions:[{kind:'store',name:'vida',value:{kind:'literal',value:1},line:1},{kind:'invariant',description:'vida positiva',line:2,condition:{kind:'compare',left:{kind:'memory',name:'vida'},operator:'mayor-o-igual',right:{kind:'literal',value:0}}},{kind:'try-catch',line:3,body:[loop],handler:[{kind:'print',text:'"bloqueado"',line:5}]},{kind:'print',text:'vida',line:6}]}
    assert.deepEqual(executeProgram(program,{engine:'interpreter'}).output,['bloqueado','1'])
  }
})

test('RUN-03: el payload temporal de un evento respeta garantías y deja intacta la memoria', () => {
  const program:Program={functions:[],instructions:[
    {kind:'store',name:'vida',value:{kind:'literal',value:1},line:1},
    {kind:'invariant',description:'vida positiva',line:2,condition:{kind:'compare',left:{kind:'memory',name:'vida'},operator:'mayor-o-igual',right:{kind:'literal',value:0}}},
    {kind:'event-listen',eventName:'daño',payloadName:'vida',line:3,body:[{kind:'print',text:'"no"',line:4}]},
    {kind:'try-catch',line:5,body:[{kind:'event-emit',eventName:'daño',payload:{kind:'literal',value:-1},line:5}],handler:[{kind:'print',text:'"bloqueado"',line:6}]},
    {kind:'print',text:'vida',line:7},
  ]}
  assert.deepEqual(executeProgram(program,{engine:'interpreter'}).output,['bloqueado','1'])
})

test('RUN-03: restaurar una variable de bucle no deja garantías violadas por otros cambios', () => {
  for (const loop of [
    {kind:'range-loop' as const,itemName:'a',from:{kind:'literal' as const,value:20},to:{kind:'literal' as const,value:20},line:4,body:[{kind:'store' as const,name:'b',value:{kind:'literal' as const,value:15},line:5}]},
    {kind:'for-each' as const,itemName:'a',source:{kind:'list' as const,items:[{kind:'literal' as const,value:20}]},line:4,body:[{kind:'store' as const,name:'b',value:{kind:'literal' as const,value:15},line:5}]},
  ]) {
    const program:Program={functions:[],instructions:[{kind:'store',name:'a',value:{kind:'literal',value:10},line:1},{kind:'store',name:'b',value:{kind:'literal',value:0},line:2},{kind:'invariant',description:'a >= b',line:3,condition:{kind:'compare',left:{kind:'memory',name:'a'},operator:'mayor-o-igual',right:{kind:'memory',name:'b'}}},{kind:'try-catch',line:4,body:[loop],handler:[{kind:'print',text:'"bloqueado"',line:6}]},{kind:'print',text:'"{a} {b}"',line:7}]}
    assert.deepEqual(executeProgram(program,{engine:'interpreter'}).output,['bloqueado','10 0'])
  }
})

test('RUN-03: restaurar payload de evento no invalida garantías por cambios del manejador', () => {
  const program:Program={functions:[],instructions:[
    {kind:'store',name:'a',value:{kind:'literal',value:10},line:1}, {kind:'store',name:'b',value:{kind:'literal',value:0},line:2},
    {kind:'invariant',description:'a >= b',line:3,condition:{kind:'compare',left:{kind:'memory',name:'a'},operator:'mayor-o-igual',right:{kind:'memory',name:'b'}}},
    {kind:'event-listen',eventName:'e',payloadName:'a',line:4,body:[{kind:'store',name:'b',value:{kind:'literal',value:15},line:5}]},
    {kind:'try-catch',line:6,body:[{kind:'event-emit',eventName:'e',payload:{kind:'literal',value:20},line:6}],handler:[{kind:'print',text:'"bloqueado"',line:7}]},
    {kind:'print',text:'"{a} {b}"',line:8},
  ]}
  assert.deepEqual(executeProgram(program,{engine:'interpreter'}).output,['bloqueado','10 0'])
})

test('RUN-02/03: la variable temporal de Si falla respeta constantes y garantías', () => {
  for (const constant of [true,false]) {
    const instructions:Instruction[]=[
      {kind:'store',name:'valor',value:{kind:'literal',value:10},constant,line:1},
      ...(!constant ? [{kind:'invariant' as const,description:'valor numérico',line:2,condition:{kind:'compare' as const,left:{kind:'memory' as const,name:'valor'},operator:'mayor-o-igual' as const,right:{kind:'literal' as const,value:0}}}] : []),
      {kind:'try-catch',line:3,body:[{kind:'try-catch',line:3,body:[{kind:'throw-error',message:{kind:'literal',value:'error'},line:4}],errorName:'valor',handler:[{kind:'print',text:'"manejador"',line:5}]}],handler:[{kind:'print',text:'"bloqueado"',line:6}]},
      {kind:'print',text:'valor',line:7},
    ]
    assert.deepEqual(executeProgram({functions:[],instructions},{engine:'interpreter'}).output,['bloqueado','10'])
  }
})

test('RUN-03: al restaurar la variable Si falla se validan garantías y se revierte la memoria', () => {
  const instructions:Instruction[]=[
    {kind:'store',name:'a',value:{kind:'literal',value:'largo'},line:1},{kind:'store',name:'b',value:{kind:'literal',value:1},line:2},
    {kind:'invariant',description:'longitud suficiente',line:3,condition:{kind:'compare',left:{kind:'transform',operation:'longitud',value:{kind:'memory',name:'a'}},operator:'mayor-o-igual',right:{kind:'memory',name:'b'}}},
    {kind:'try-catch',line:4,body:[{kind:'try-catch',line:4,errorName:'a',body:[{kind:'throw-error',message:{kind:'literal',value:'muy largo'},line:5}],handler:[{kind:'store',name:'b',value:{kind:'literal',value:8},line:6}]}],handler:[{kind:'print',text:'"bloqueado"',line:7}]},
    {kind:'print',text:'"{a} {b}"',line:8},
  ]
  assert.deepEqual(executeProgram({functions:[],instructions},{engine:'interpreter'}).output,['bloqueado','largo 1'])
})

test('RUN-R2-04: la escritura constante inválida se revierte sin dejar el nombre bloqueado', () => {
  const program=parseProgram(`Guarda x como 1
Asegura que x es mayor o igual que 1
Intenta:
  Guarda constante x como -5
Si falla:
  Dime "bloqueado"
Fin
Suma 1 a x
Dime x`)
  assert.deepEqual(executeProgram(program,{engine:'interpreter'}).output,['bloqueado','2'])
})

test('RUN-R2-04: parámetros y retorno de tareas no eluden garantías al restaurar ámbitos', () => {
  const source:Program={functions:[{name:'tarea',parameters:['a'],line:1,body:[{kind:'store',name:'b',value:{kind:'literal',value:15},line:2},{kind:'return',value:{kind:'literal',value:1},line:3}]}],instructions:[
    {kind:'store',name:'a',value:{kind:'literal',value:10},line:4},{kind:'store',name:'b',value:{kind:'literal',value:0},line:5},
    {kind:'invariant',description:'a >= b',line:6,condition:{kind:'compare',left:{kind:'memory',name:'a'},operator:'mayor-o-igual',right:{kind:'memory',name:'b'}}},
    {kind:'try-catch',line:7,body:[{kind:'call',name:'tarea',arguments:[{kind:'literal',value:20}],line:7}],handler:[{kind:'print',text:'"bloqueado"',line:8}]},
    {kind:'print',text:'"{a} {b}"',line:9},
  ]}
  assert.deepEqual(executeProgram(source,{engine:'interpreter'}).output,['bloqueado','10 0'])
  const constant:Program={...source,instructions:source.instructions.map(i=>i.kind==='store'&&i.name==='a'?{...i,constant:true}:i)}
  assert.deepEqual(executeProgram(constant,{engine:'interpreter'}).output,['bloqueado','10 0'])
  const invalid:Program={...source,functions:[{name:'tarea',parameters:['a'],line:1,body:[{kind:'print',text:'"no"',line:2}]}],instructions:constant.instructions.map(i=>i.kind==='try-catch'?{...i,body:[{kind:'call',name:'tarea',arguments:[{kind:'literal',value:-1}],line:7}]}:i)}
  assert.deepEqual(executeProgram(invalid,{engine:'interpreter'}).output,['bloqueado','10 0'])
})

test('RUN-R2-04: garantías pueden llamar tareas puras sin recursión infinita', () => {
  const program:Program={functions:[{name:'identidad',parameters:['x'],line:1,body:[{kind:'return',value:{kind:'memory',name:'x'},line:2}]}],instructions:[
    {kind:'store',name:'a',value:{kind:'literal',value:1},line:3},
    {kind:'invariant',description:'positivo',line:4,condition:{kind:'compare',left:{kind:'call',name:'identidad',arguments:[{kind:'memory',name:'a'}]},operator:'mayor',right:{kind:'literal',value:0}}},
    {kind:'change',name:'a',operator:'sumar',value:{kind:'literal',value:1},line:5},
  ]}
  assert.equal(executeProgram(program,{engine:'interpreter'}).memory.get('a'),2)
})

test('RUN-02/03: filtro temporal no sobrescribe constantes ni deja garantías violadas', () => {
  const pipeline:Instruction={kind:'pipeline',source:{kind:'literal',value:[{a:20}]},targetName:'res',line:5,steps:[{kind:'filter',condition:{kind:'truthy',value:{kind:'call',name:'cambia',arguments:[]}}}]}
  const guarded:Instruction={kind:'try-catch',line:5,body:[pipeline],handler:[{kind:'print',text:'"bloqueado"',line:6}]}
  const func={name:'cambia',parameters:[],line:1,body:[{kind:'store' as const,name:'b',value:{kind:'literal' as const,value:15},line:2},{kind:'return' as const,value:{kind:'literal' as const,value:true},line:3}]}
  for (const constant of [false,true]) {
    const instructions:Instruction[]=[{kind:'store',name:'a',value:{kind:'literal',value:10},constant,line:1},{kind:'store',name:'b',value:{kind:'literal',value:0},line:2},
      ...(!constant?[{kind:'invariant' as const,description:'a >= b',line:3,condition:{kind:'compare' as const,left:{kind:'memory' as const,name:'a'},operator:'mayor-o-igual' as const,right:{kind:'memory' as const,name:'b'}}}]:[]),guarded,{kind:'print',text:'"{a} {b}"',line:7}]
    assert.deepEqual(executeProgram({functions:[func],instructions},{engine:'interpreter'}).output,['bloqueado','10 0'])
  }
})

test('RUN-R3-06: toma y salta indican correctamente que cero está permitido', () => {
  for (const kind of ['take','skip'] as const) {
    const make=(n:number):Program=>({functions:[],instructions:[{kind:'pipeline',source:{kind:'literal',value:[1,2]},steps:[{kind,count:{kind:'literal',value:n}}],targetName:'res',line:1}]})
    assert.deepEqual(executeProgram(make(0),{engine:'interpreter'}).memory.get('res'),kind==='take'?[]:[1,2])
    assert.throws(() => executeProgram(make(-1),{engine:'interpreter'}),/entero.*mayor o igual.*0/i)
  }
})

test('RUN-03: una garantía no puede romper otra mediante una tarea con efectos laterales', () => {
  const program:Program={functions:[{name:'comprobar',parameters:[],line:1,body:[{kind:'condition',line:2,condition:{kind:'truthy',value:{kind:'memory',name:'activar'}},body:[{kind:'store',name:'b',value:{kind:'literal',value:-1},line:3}],otherwise:[]},{kind:'return',value:{kind:'literal',value:true},line:4}]}],instructions:[
    {kind:'store',name:'b',value:{kind:'literal',value:0},line:5},{kind:'store',name:'activar',value:{kind:'literal',value:false},line:6},
    {kind:'invariant',description:'b no negativo',line:7,condition:{kind:'compare',left:{kind:'memory',name:'b'},operator:'mayor-o-igual',right:{kind:'literal',value:0}}},
    {kind:'invariant',description:'comprobación',line:8,condition:{kind:'truthy',value:{kind:'call',name:'comprobar',arguments:[]}}},
    {kind:'try-catch',line:9,body:[{kind:'store',name:'activar',value:{kind:'literal',value:true},line:9}],handler:[{kind:'print',text:'"bloqueado"',line:10}]},
    {kind:'print',text:'"{b} {activar}"',line:11},
  ]}
  assert.deepEqual(executeProgram(program,{engine:'interpreter'}).output,['bloqueado','0 falso'])
})

test('RUN-03: evaluación inicial de garantía también prohíbe efectos de tareas', () => {
  const p:Program={functions:[{name:'efecto',parameters:[],line:1,body:[{kind:'store',name:'x',value:{kind:'literal',value:99},line:1},{kind:'return',value:{kind:'literal',value:true},line:1}]}],instructions:[
    {kind:'store',name:'x',value:{kind:'literal',value:1},line:1},
    {kind:'try-catch',line:2,body:[{kind:'invariant',description:'pura',line:2,condition:{kind:'truthy',value:{kind:'call',name:'efecto',arguments:[]}}}],handler:[{kind:'print',text:'"bloqueado"',line:3}]},
    {kind:'print',text:'x',line:4},
  ]}
  assert.deepEqual(executeProgram(p,{engine:'interpreter'}).output,['bloqueado','1'])
})

test('RUN-03: tareas de garantías no alteran tablas ni suscriptores al evaluarse', () => {
  const effects:Instruction[]=[
    {kind:'table-create',name:'nueva',line:1},
    {kind:'table-insert',table:'tabla',value:{kind:'literal',value:{x:1}},line:1},
    {kind:'event-listen',eventName:'ping',body:[],line:1},
  ]
  for(const effect of effects) {
    const p:Program={functions:[{name:'efecto',parameters:[],line:1,body:[effect,{kind:'return',value:{kind:'literal',value:true},line:1}]}],instructions:[
      {kind:'table-create',name:'tabla',line:1},
      {kind:'try-catch',line:2,body:[{kind:'invariant',description:'pura',line:2,condition:{kind:'truthy',value:{kind:'call',name:'efecto',arguments:[]}}}],handler:[{kind:'print',text:'"bloqueado"',line:2}]},
    ]}
    assert.deepEqual(executeProgram(p,{engine:'interpreter'}).output,['bloqueado'],effect.kind)
  }
})

test('RUN-R2-07: filtro con alias explícito conserva variables exteriores y campos homónimos', () => {
  const source='Toma personas -> filtra cada p donde p.edad > edad -> guarda como resultado'
  const input=new Map<string,IsmaValue>([['edad',18],['p','anterior'],['elemento','externo'],['personas',[{edad:12,elemento:'a'},{edad:25,elemento:'b'}]]])
  const result=executeProgram(parseProgram(source),{engine:'interpreter',initialMemory:input})
  assert.deepEqual(result.memory.get('resultado'),[{edad:25,elemento:'b'}])
  assert.equal(result.memory.get('edad'),18)
  assert.equal(result.memory.get('elemento'),'externo')
  assert.equal(result.memory.get('p'),'anterior')
})

test('RUN-R2-07: la sintaxis heredada de filtro no sombrea homónimos exteriores', () => {
  const source='Toma personas -> filtra donde edad > 18 -> guarda como resultado'
  const people=[{edad:12,elemento:'a'},{edad:25,elemento:'b'}]
  const initialMemory=new Map<string,IsmaValue>([['edad',30],['elemento','externo'],['personas',people]])
  const result=executeProgram(parseProgram(source),{engine:'interpreter',initialMemory})
  assert.deepEqual(result.memory.get('resultado'),people)
  assert.equal(result.memory.get('edad'),30)
  assert.equal(result.memory.get('elemento'),'externo')
})

test('RUN-R2-07: alias explícito respeta constantes y mantiene sintaxis anterior', () => {
  const legacy=parseProgram('Toma personas -> filtra donde edad > 18 -> guarda como resultado')
  const result=executeProgram(legacy,{engine:'interpreter',initialMemory:new Map([['personas',[{edad:12},{edad:25}]]])})
  assert.deepEqual(result.memory.get('resultado'),[{edad:25}])
  const source='Guarda constante p como 1\nToma personas -> filtra cada p donde p.edad > 18 -> guarda como resultado'
  assert.throws(()=>executeProgram(parseProgram(source),{engine:'interpreter',initialMemory:new Map([['personas',[{edad:25}]]])}),/constante/i)
})

test('RUN-R2-07: una propiedad elemento no sustituye al elemento completo', () => {
  const program=parseProgram('Toma personas -> filtra donde elemento.edad > 18 -> guarda como resultado')
  const initialMemory=new Map<string,IsmaValue>([['personas',[{elemento:'dato',edad:22},{elemento:'dato',edad:10}]]])
  assert.deepEqual(executeProgram(program,{engine:'interpreter',initialMemory}).memory.get('resultado'),[{elemento:'dato',edad:22}])
})

test('SEC-R3-07: traza acotada deja de producir eventos y conserva el resultado', () => {
  const events:import('../src/ismacode/types.js').TraceEvent[]=[]
  const program=parseProgram('Guarda x como 0\nRepite 200 veces:\n Suma 1 a x\nFin\nDime x')
  const options={engine:'interpreter' as const,trace:(event:import('../src/ismacode/types.js').TraceEvent)=>{events.push(event)},maxTraceEvents:5}
  const result=executeProgram(program,options)
  assert.deepEqual(result.output,['200'])
  assert.equal(events.length,6)
  assert.equal(events[5].kind,'trace-limit')
  assert.deepEqual(events[5],{kind:'trace-limit',limit:5})
})

test('RUN-07: pruebas fallidas y anidadas restauran esquemas, componentes, eventos y página activa', () => {
  type Instruction=import('../src/ismacode/types.js').Instruction
  const define=(text:string):Instruction=>({kind:'web-component-define',component:{name:'caja',parameters:[],line:1,elements:[{kind:'text',text}]},line:1})
  const add:Instruction={kind:'web-add',element:{kind:'component-use',name:'caja',arguments:[]},line:1}
  const program:Program={functions:[],instructions:[
    {kind:'schema-define',name:'s',fields:[{name:'x',type:'numero'}],line:1},define('original'),
    {kind:'web-create',title:'persistente',theme:'claro',accent:'#000',elements:[],line:1},
    {kind:'event-listen',eventName:'evento',body:[{kind:'print',text:'"persistente"',line:1}],line:1},
    {kind:'test-block',name:'externa',line:2,body:[
      {kind:'schema-define',name:'s',fields:[{name:'x',type:'texto'}],line:2},define('temporal'),add,
      {kind:'event-listen',eventName:'evento',body:[{kind:'print',text:'"filtrado"',line:2}],line:2},
      {kind:'test-block',name:'interna',body:[define('anidado'),add],line:2},
      {kind:'throw-error',message:{kind:'literal',value:'fallo deliberado'},line:2},
    ]},
    {kind:'store',name:'dato',value:{kind:'object',fields:[{name:'x',value:{kind:'literal',value:1}}]},line:3},
    {kind:'schema-validate',target:{kind:'memory',name:'dato'},schemaName:'s',line:3},add,
    {kind:'event-emit',eventName:'evento',line:4},
  ]}
  const result=executeProgram(program,{engine:'interpreter'})
  assert.equal(result.tests?.find(t=>t.name==='externa')?.passed,false)
  assert.equal(result.tests?.find(t=>t.name==='interna')?.passed,true)
  assert.equal(result.output.filter(x=>x==='persistente').length,1)
  assert.ok(!result.output.includes('filtrado'))
  assert.equal(result.artifacts?.length,1)
  const page=result.artifacts?.[0];assert.ok(page?.kind==='web')
  assert.deepEqual(page.elements,[{kind:'text',text:'original'}])
})

test('RUN-R3-06: los resultados cero de cálculo y redondeo no conservan signo negativo',()=>{
  const program=parseProgram('a es 0 por -5\nb es -1 módulo 1\nc es redondear -0.5')
  for(const engine of ['interpreter','jit'] as const){
    const result=executeProgram(program,{engine,strictEngine:engine==='jit'})
    for(const name of ['a','b','c']) assert.equal(Object.is(result.memory.get(name),-0),false,`${engine}: ${name}`)
  }
})

test('RUN-10: verdad y vacío mantienen semántica documentada en ambos motores',()=>{
  const condition=(name:string,op:'verdad'|'vacio'):import('../src/ismacode/types.js').ConditionNode=>op==='verdad'?{kind:'truthy',value:{kind:'memory',name}}:{kind:'compare',left:{kind:'memory',name},operator:'esta-vacio',right:{kind:'literal',value:null}}
  const values:Array<[string,IsmaValue,boolean,boolean]>=[['lista',[],false,true],['objeto',{},true,true],['espacios',' ',true,true],['texto','hola',true,false],['cero',0,false,false]]
  for(const [name,value,truthy,empty] of values)for(const engine of ['interpreter','jit'] as const){
    const program:Program={functions:[],instructions:['verdad','vacio'].map((kind,i)=>({kind:'condition',line:i+1,condition:condition(name,kind as 'verdad'|'vacio'),body:[{kind:'print',line:i+1,text:'"'+kind+'"'}],otherwise:[]}))}
    assert.deepEqual(executeProgram(program,{engine,strictEngine:engine==='jit',initialMemory:new Map([[name,value]])}).output,[...(truthy?['verdad']:[]),...(empty?['vacio']:[])])
  }
})

test('RUN-11: bucles vacíos consumen presupuesto de pasos',()=>{
  for(const engine of ['interpreter','jit'] as const){
    assert.throws(()=>executeProgram(parseProgram('Repite 100 veces:\nFin'),{engine,strictEngine:engine==='jit',maxSteps:10}),/pasos/i)
  }
})

test('RUN-06: asignaciones en Según y manejadores se conservan en recursión',()=>{
  const source=`Para suma con n:
 Si n es menor o igual que 0:
  Devuelve 0
 Fin
 Según n:
  en otro caso:
   Guarda tmp como n
 Fin
 Intenta:
  Lanza un error "controlado"
 Si falla con error:
  Guarda auxiliar como n
 Fin
 Guarda anterior como n menos 1
 Guarda sub como el resultado de suma con anterior
 Guarda total como tmp mas auxiliar
 Guarda resultado como total mas sub
 Devuelve resultado
Fin
Guarda res como el resultado de suma con 5
Dime res`
  for(const engine of ['interpreter','jit'] as const)assert.deepEqual(executeProgram(parseProgram(source),{engine,strictEngine:engine==='jit'}).output,['30'])
})

test('RUN-06: recursión restaura variables guardadas en cuerpos de temporizador',()=>{
  const L=(value:number)=>({kind:'literal' as const,value}),R=(name:string)=>({kind:'memory' as const,name})
  const program:Program={functions:[{name:'suma',parameters:['n'],line:1,body:[
    {kind:'condition',line:2,condition:{kind:'compare',left:R('n'),operator:'menor-o-igual',right:L(0)},body:[{kind:'return',value:L(0),line:2}],otherwise:[]},
    {kind:'timer',line:3,intervalSeconds:L(1),count:L(1),body:[{kind:'store',name:'tmp',value:R('n'),line:3}]},
    {kind:'store',name:'sub',line:4,value:{kind:'call',name:'suma',arguments:[{kind:'calculation',left:R('n'),operator:'restar',right:L(1)}]}},
    {kind:'return',line:5,value:{kind:'calculation',left:R('tmp'),operator:'sumar',right:R('sub')}}
  ]}],instructions:[{kind:'store',name:'total',value:{kind:'call',name:'suma',arguments:[L(5)]},line:6}]}
  const result=executeProgram(program,{engine:'interpreter'})
  assert.equal(result.memory.get('total'),15)
})

test('RUN-R3-06: longitud de texto cuenta grafemas completos y conserva compatibilidad con booleanos',()=>{
  const source='a es la longitud de "👨‍👩‍👧‍👦"\nb es la longitud de "ñ"\nc es la longitud de "🇪🇸"\nd es la longitud de verdadero\nDime "{a},{b},{c},{d}"'
  for(const engine of ['interpreter','jit'] as const)assert.deepEqual(executeProgram(parseProgram(source),{engine,strictEngine:engine==='jit'}).output,['1,1,1,9'])
})

test('RUN-R3-06: longitud extensa respeta presupuesto temporal y límite de texto',()=>{
  const program:Program={functions:[],instructions:[{kind:'store',name:'x',value:{kind:'transform',operation:'longitud',value:{kind:'memory',name:'texto'}},line:1}]}
  for(const engine of ['interpreter','jit'] as const){
    assert.throws(()=>executeProgram(program,{engine,strictEngine:engine==='jit',initialMemory:new Map([['texto','x'.repeat(500001)]])}),/límite/i)
    const now=Date.now;let tick=0
    try{Date.now=()=>tick++;assert.throws(()=>executeProgram(program,{engine,strictEngine:engine==='jit',maxTimeMs:2,initialMemory:new Map([['texto','á'.repeat(10000)]])}),/tiempo/i)}finally{Date.now=now}
  }
})

test('RUN-R2-02: lectura, actualización y eliminación comparten prioridad exacta y rechazo de ambigüedad',()=>{
  const base={kind:'literal' as const,value:{'Café':1,cafe:2}}
  const read=(field:string):Program=>({functions:[],instructions:[{kind:'store',name:'o',value:base,line:1},{kind:'store',name:'x',value:{kind:'field',source:{kind:'memory',name:'o'},field},line:2}]})
  for(const engine of ['interpreter','jit'] as const){
    assert.equal(executeProgram(read('cafe'),{engine,strictEngine:engine==='jit'}).memory.get('x'),2)
    assert.equal(executeProgram(read('Café'),{engine,strictEngine:engine==='jit'}).memory.get('x'),1)
    assert.throws(()=>executeProgram(read('CAFE'),{engine,strictEngine:engine==='jit'}),/ambiguo/i)
    for(const kind of ['set-field','remove-field'] as const){
      const instruction:Instruction=kind==='set-field'?{kind,name:'o',field:'CAFE',value:{kind:'literal',value:3},line:2}:{kind,name:'o',field:'CAFE',line:2}
      assert.throws(()=>executeProgram({functions:[],instructions:[{kind:'store',name:'o',value:base,line:1},instruction]},{engine,strictEngine:engine==='jit'}),/ambiguo/i)
    }
    const fallback:Program={functions:[],instructions:[{kind:'store',name:'o',value:{kind:'literal',value:{'Café':1}},line:1},{kind:'set-field',name:'o',field:'CAFE',value:{kind:'literal',value:5},line:2},{kind:'store',name:'x',value:{kind:'field',source:{kind:'memory',name:'o'},field:'cafe'},line:3}]}
    assert.equal(executeProgram(fallback,{engine,strictEngine:engine==='jit'}).memory.get('x'),5)
  }
})
