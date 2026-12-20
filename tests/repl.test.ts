import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'

function consoleRun(input: string) {
  return spawnSync(process.execPath, [path.resolve('dist/src/cli.js'), 'consola'], { input, encoding:'utf8', timeout:5000 })
}

test('CLI-01: consola acumula bloques y conserva funciones y constantes entre entradas', () => {
  const result = consoleRun('Para doble con x:\n  Devuelve x por 2\nFin\nGuarda resultado como el resultado de doble con 5\nDime resultado\nGuarda constante fijo como 8\nGuarda fijo como 99\nDime fijo\nsalir\n')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /\b10\b/)
  assert.match(result.stdout, /\b8\b/)
  assert.match(result.stderr, /constante/i)
  assert.doesNotMatch(result.stderr, /Falta.*Fin|No existe la tarea/i)
})

test('CLI-01: consola conserva tablas y eventos y descarta cambios de entradas fallidas', () => {
  const result = consoleRun('Crea una tabla t\nGuarda fila como un objeto con x: 1\nGuarda en tabla t fila\nBusca en tabla t como filas\nDime filas\nCuando ocurra "ping":\n Dime "evento"\nFin\nEmite "ping"\nSi 1 es igual a 1:\n Guarda temporal como 2\n Lanza un error "fallo"\nFin\nSuma 1 a temporal\nsalir\n')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /"x":\s*1/)
  assert.match(result.stdout, /evento/)
  assert.match(result.stderr, /fallo/)
  assert.match(result.stderr, /Todavía no has guardado 'temporal'/)
})

test('CLI-01: bloques anidados, Intenta, cancelación y fin de entrada incompleta', () => {
  const result = consoleRun('Si 1 es igual a 1:\n Repite 2 veces:\n  Dime "ok"\n Fin\nFin\nIntenta:\n Lanza un error "fallo"\nSi falla:\n Dime "capturado"\nFin\nSi 1 es igual a 1:\n cancelar\nDime "después"\nsalir\n')
  assert.equal(result.status, 0, result.stderr)
  assert.equal((result.stdout.match(/ok/g) ?? []).length, 2)
  assert.match(result.stdout, /capturado/)
  assert.match(result.stdout, /después/)
  assert.equal(result.stderr, '')
  const incomplete = consoleRun('Si 1 es igual a 1:\n Dime "pendiente"\n')
  assert.match(incomplete.stderr, /bloque quedó incompleto/i)
  assert.doesNotMatch(incomplete.stdout, /pendiente/)
})

test('CLI-01: funciones persistentes se validan por aridad y fallos no registran definiciones', () => {
  const result = consoleRun('Para doble con x:\n Devuelve x por 2\nFin\nHaz doble\nPara fallida:\n Devuelve 1\nFin\nGuarda constante fijo como 4\nSi 1 es igual a 1:\n Guarda fijo como 8\nFin\nDime fijo\nsalir\n')
  assert.match(result.stderr, /necesita 1 argumento/)
  assert.match(result.stderr, /constante/)
  assert.match(result.stdout, /\b4\b/)
})

test('CLI-01: estado de sesión confirma solo entradas correctas y conserva garantías', async () => {
  const {createRuntimeSession} = await import('../src/ismacode/runtime.js')
  const {parseProgram} = await import('../src/ismacode/parser.js')
  const session = createRuntimeSession()
  session.execute(parseProgram('vida es 10'))
  const invariant = {kind:'invariant' as const,condition:{kind:'compare' as const,left:{kind:'memory' as const,name:'vida'},operator:'mayor-o-igual' as const,right:{kind:'literal' as const,value:0}},description:'vida no negativa',line:1}
  session.execute({functions:[],instructions:[invariant]})
  assert.throws(() => session.execute(parseProgram('vida es -1')), /garantía/i)
  assert.deepEqual(session.execute(parseProgram('Dime vida')).output, ['10'])
  assert.throws(() => session.execute({functions:[{name:'tarea_fallida',parameters:[],body:[],line:1}],instructions:[{kind:'throw-error',message:{kind:'literal',value:'fallo'},line:2}]}), /fallo/)
  assert.throws(() => session.execute({functions:[],instructions:[{kind:'call',name:'tarea_fallida',arguments:[],line:1}]}), /No existe la tarea/i)
})

test('CLI-01: no admite redefinir una tarea persistente con aridad incompatible', () => {
  const result = consoleRun('Para doble con x:\n Devuelve x por 2\nFin\nPara doble con x, y:\n Devuelve x mas y\nFin\nGuarda resultado como el resultado de doble con 5\nDime resultado\nsalir\n')
  assert.match(result.stderr, /aridad|argumentos/i)
  assert.match(result.stdout, /\b10\b/)
})

test('JIT-R2-06: CLI advierte el fallback y permite exigir JIT', async () => {
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const dir=mkdtempSync(path.join(tmpdir(),'isma-motor-'))
  const cli=path.resolve('dist/src/cli.js')
  try {
    const unsupported=path.join(dir,'tabla.ic'), simple=path.join(dir,'simple.ic')
    writeFileSync(unsupported,'Crea una tabla t\n')
    writeFileSync(simple,'Dime "ok"\n')
    const run=(...args:string[])=>spawnSync(process.execPath,[cli,'ejecutar',...args],{encoding:'utf8',timeout:5000})
    const fallback=run(unsupported,'--motor','jit')
    assert.equal(fallback.status,0)
    assert.match(fallback.stderr,/jit.*intérprete/i)
    const strict=run(unsupported,'--motor','jit','--motor-estricto')
    assert.notEqual(strict.status,0)
    assert.match(strict.stderr,/jit.*no.*disponible/i)
    const supported=run(simple,'--motor','jit','--motor-estricto')
    assert.equal(supported.status,0,supported.stderr)
    assert.equal(supported.stdout.trim(),'ok')
    assert.notEqual(run(simple,'--motor-estricto').status,0)
  } finally {rmSync(dir,{recursive:true,force:true})}
})
