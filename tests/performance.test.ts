import assert from 'node:assert/strict'
import test from 'node:test'
import {executeProgram, parseProgram} from '../src/ismacode/interpreter.js'
import type {Instruction, IsmaValue, Program} from '../src/ismacode/types.js'

const lit = (value:IsmaValue) => ({kind:'literal' as const,value})
const ref = (name:string) => ({kind:'memory' as const,name})
const store = (name:string,value:import('../src/ismacode/types.js').Expression):Instruction => ({kind:'store',name,value,line:1})
const append = (name:string,value:import('../src/ismacode/types.js').Expression):Instruction => ({kind:'append',name,value,line:1})
const list = (...items:import('../src/ismacode/types.js').Expression[]) => ({kind:'list' as const,items})
const run = (instructions:Instruction[], initialMemory?:ReadonlyMap<string,IsmaValue>) => executeProgram({functions:[],instructions},{engine:'interpreter',initialMemory})

test('RUN-08: listas compartidas, anidadas y autoinserción mantienen semántica de copia', () => {
  const instr = [store('a',list()),store('alias',ref('a')),append('a',lit(1)),store('contenedor', {kind:'object' as const,fields:[{name:'x',value:ref('a')}]}),append('a',lit(2)),append('a',ref('a'))]
  const m=run(instr).memory
  assert.deepEqual(m.get('alias'),[])
  assert.deepEqual(m.get('a'),[1,2,[1,2]])
  assert.deepEqual({...m.get('contenedor') as object},{x:[1]})
})

test('RUN-08: elementos de bucle y memoria inicial no se alteran mediante alias', () => {
  const initial:IsmaValue[] = [[1]]
  const instructions:Instruction[] = [
    {kind:'for-each',itemName:'item',source:ref('externa'),line:1,body:[append('item',lit(2))]},
  ]
  run(instructions,new Map([['externa',initial]]))
  assert.deepEqual(initial,[[1]])
  const nested:Program={functions:[],instructions:[store('a',list()),store('caja',list(ref('a'))),{kind:'for-each',itemName:'item',source:ref('caja'),line:2,body:[append('item',lit(3))]}]}
  const result=executeProgram(nested,{engine:'interpreter'})
  assert.deepEqual(result.memory.get('a'),[])
  assert.deepEqual(result.memory.get('caja'),[[]])
})

test('RUN-08: pruebas, trazas e invariantes mantienen instantáneas al modificar listas', () => {
  const program:Program={functions:[],instructions:[store('lista',list(lit(1))),
    {kind:'test-block',name:'aislada',line:2,body:[append('lista',lit(2))]},
    {kind:'invariant',line:3,description:'solo uno',condition:{kind:'compare',left:{kind:'count',target:'list',value:ref('lista')},operator:'menor-o-igual',right:lit(1)}},
    {kind:'try-catch',line:4,body:[append('lista',lit(3))],handler:[]}]}
  const events:import('../src/ismacode/types.js').TraceEvent[]=[]
  const result=executeProgram(program,{engine:'interpreter',trace:e=>events.push(e)})
  assert.deepEqual(result.memory.get('lista'),[1])
  assert.ok(events.some(e=>e.kind==='instruction-end'&&e.memoryChanges.some(c=>c.name==='lista')))
})

test('RUN-08: acumulación de 25000 elementos produce el resultado correcto', () => {
  const program=parseProgram('Guarda datos como una lista vacía\nDesde 1 hasta 25000 como i:\n Añade i a datos\nFin')
  const result=executeProgram(program,{engine:'interpreter',maxSteps:100_000})
  const values=result.memory.get('datos') as IsmaValue[]
  assert.equal(values.length,25000)
  assert.equal(values[0],1)
  assert.equal(values[24999],25000)
})

test('RUN-08: añadir en una tarea conserva coste lineal para listas locales exclusivas', () => {
  const program=parseProgram('Para llenar:\n Guarda datos como una lista vacía\n Desde 1 hasta 25000 como i:\n  Añade i a datos\n Fin\n Devuelve datos\nFin\nGuarda resultado como el resultado de llenar')
  const started=performance.now()
  const result=executeProgram(program,{engine:'interpreter',maxSteps:100_000})
  assert.equal((result.memory.get('resultado') as IsmaValue[]).length,25_000)
  assert.ok(performance.now()-started<2_000,'Añade dentro de tarea debe evitar las copias cuadráticas')
})

test('RUN-08: la copia por Añade es lineal dentro de Prueba y bajo Asegura que cuenta', () => {
  const makeLoop = (): Instruction => ({
    kind: 'range-loop', from: lit(1), to: lit(25_000), itemName: 'i', line: 3,
    body: [append('datos', ref('i'))],
  })
  const inTest: Program = { functions: [], instructions: [
    store('datos', list()),
    { kind: 'test-block', name: 'acumula', line: 2, body: [makeLoop()] },
  ] }
  const testStarted = performance.now()
  const testResult = executeProgram(inTest, { engine: 'interpreter', maxSteps: 100_000 })
  assert.equal(testResult.tests?.[0]?.passed, true)
  assert.deepEqual(testResult.memory.get('datos'), [])
  assert.ok(performance.now() - testStarted < 2_000, 'Prueba debe preservar una sola instantánea por lista')

  const withInvariant: Program = { functions: [], instructions: [
    store('datos', list()),
    { kind: 'invariant', description: 'límite de lista', line: 2, condition: {
      kind: 'compare', left: { kind: 'count', target: 'list', value: ref('datos') },
      operator: 'menor-o-igual', right: lit(25_000),
    } },
    makeLoop(),
  ] }
  const invariantStarted = performance.now()
  const invariantResult = executeProgram(withInvariant, { engine: 'interpreter', maxSteps: 100_000 })
  assert.equal((invariantResult.memory.get('datos') as IsmaValue[]).length, 25_000)
  assert.ok(performance.now() - invariantStarted < 2_000, 'Asegura debe comprobar y revertir sin copiar cada prefijo')
})

test('RUN-08: resultados de consulta de tabla también admiten acumulación lineal', () => {
  const program: Program = { functions: [], instructions: [
    { kind: 'table-create', name: 'registros', line: 1 },
    { kind: 'table-insert', table: 'registros', value: {
      kind: 'object', fields: [{ name: 'base', value: lit(0) }],
    }, line: 2 },
    { kind: 'table-query', table: 'registros', targetName: 'datos', line: 3 },
    { kind: 'range-loop', from: lit(1), to: lit(25_000), itemName: 'i', line: 4,
      body: [append('datos', ref('i'))] },
  ] }
  const started = performance.now()
  const result = executeProgram(program, { engine: 'interpreter', maxSteps: 100_000 })
  const values = result.memory.get('datos') as IsmaValue[]
  assert.equal(values.length, 25_001)
  assert.equal((values[0] as Record<string, IsmaValue>).base, 0)
  assert.equal(values[25_000], 25_000)
  assert.ok(performance.now() - started < 2_000, 'una consulta materializada debe conservar propiedad exclusiva')
})

test('RUN-08: lista creada solo dentro de otra no debe mutar desde variable de recorrido', () => {
  const instructions:Instruction[] = [store('caja',list(list())),{kind:'for-each',itemName:'item',source:ref('caja'),line:1,body:[append('item',lit(7))]}]
  assert.deepEqual(run(instructions).memory.get('caja'),[[]])
})

test('RUN-08: argumentos de tareas, retorno y alias de campos respetan valor anterior', () => {
  const source = 'Para modifica con l:\n Añade 9 a l\n Devuelve l\nFin\nGuarda a como una lista vacía\nGuarda resultado como el resultado de modifica con a\nGuarda obj como un objeto con campo: resultado\nAñade 1 a resultado'
  const memory=executeProgram(parseProgram(source),{engine:'interpreter'}).memory
  assert.deepEqual(memory.get('a'),[])
  assert.deepEqual(memory.get('resultado'),[9,1])
  assert.deepEqual({...memory.get('obj') as object},{campo:[9]})
})

test('RUN-08: una plantilla web captura el valor previo sin que Añade lo altere', () => {
  const instructions:Instruction[] = [store('a',list()),
    {kind:'web-create',title:'x',theme:'oscuro',accent:'#000',elements:[{kind:'text',text:'previo={a}'}],line:2},
    append('a',lit(1)),{kind:'web-add',element:{kind:'text',text:'fin'},line:4}]
  const page=run(instructions).artifacts?.[0]
  assert.ok(page?.kind==='web')
  assert.deepEqual(page.elements.filter(e=>e.kind==='text').map(e=>e.text), ['previo=','fin'])
})

test('RUN-03/RUN-08: rollback de bucle conserva instantánea aun con append optimizado', () => {
  const program:Program={functions:[],instructions:[store('a',lit(10)),store('b',lit(0)),store('lista',list()),
    {kind:'try-catch',line:4,body:[{kind:'range-loop',itemName:'a',from:lit(20),to:lit(20),line:4,body:[append('lista',lit(1)),store('b',lit(15)),{kind:'invariant',description:'a >= b',line:5,condition:{kind:'compare',left:ref('a'),operator:'mayor-o-igual',right:ref('b')}}]}],handler:[]},
  ]}
  const result=executeProgram(program,{engine:'interpreter'})
  assert.deepEqual(result.memory.get('lista'),[])
  assert.equal(result.memory.get('a'),10)
  assert.equal(result.memory.get('b'),0)
})
