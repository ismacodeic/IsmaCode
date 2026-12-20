import assert from 'node:assert/strict'
import test from 'node:test'
import {
  executePlaygroundRequest,
  MAX_PLAYGROUND_RESPONSE_BYTES,
  MAX_SOURCE_LENGTH,
} from '../src/web/playground.js'
import {
  formatTraceValue,
  moveTraceSelection,
  presentTraceEvent,
  reconstructMemoryAtStep,
} from '../src/web/trace-presentation.js'

// pruebas del playground, la salida, las trazas y los límites de seguridad.

test('el playground ejecuta un programa simple y devuelve salida y js exportado', () => {
  const res = executePlaygroundRequest({
    source: 'Me llamo Isma\nDime "Hola {mi nombre}"',
    includeExport: true,
  })
  assert.equal(res.status, 200)
  if ('output' in res.body) {
    assert.deepEqual(res.body.output, ['Hola Isma'])
    assert.ok(res.body.exportedJs && res.body.exportedJs.includes('Hola'))
    assert.equal(res.body.memorySnapshot?.['mi nombre'], 'Isma')
  } else {
    assert.fail('no deberia haber fallado')
  }
})

test('rechaza peticiones malas o programas demasiado largos', () => {
  const bad = executePlaygroundRequest(null)
  assert.equal(bad.status, 400)

  const huge = executePlaygroundRequest({
    source: 'Dime "a"\n'.repeat(Math.ceil(MAX_SOURCE_LENGTH / 8)),
  })
  assert.equal(huge.status, 400)
})

test('la traza web captura cambios de memoria y se reconstruye bien', () => {
  const res = executePlaygroundRequest({
    source: 'Guarda x como 5\nSuma 3 a x\nDime x',
    trace: true,
  })
  assert.equal(res.status, 200)
  assert.ok(
    'trace' in res.body &&
      Array.isArray(res.body.trace) &&
      res.body.trace.length > 0,
  )

  const trace = res.body.trace!
  const presented = presentTraceEvent(trace[0])
  assert.equal(presented.category, 'instruction')

  const memAtEnd = reconstructMemoryAtStep(trace, trace.length - 1)
  assert.ok(memAtEnd.some((entry) => entry.name === 'x' && entry.value === 8))
  assert.equal(moveTraceSelection(0, -1, trace.length), 0)
  assert.equal(formatTraceValue(true), 'verdadero')
})

test('WEB-03: la respuesta del worker queda acotada incluso con nombres de tarea largos', () => {
  const name = 'x'.repeat(44_000)
  const source = `Tarea ${name}:\nFin\nRepite 100 veces:\n Haz ${name}\nFin`
  const result = executePlaygroundRequest({ source, trace: true, includeExport: true })
  assert.equal(result.status, 200)
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= MAX_PLAYGROUND_RESPONSE_BYTES)
  if ('output' in result.body) {
    assert.equal(result.body.traceTruncated, true)
    assert.ok((result.body.trace ?? []).length < 1_000)
    const taskEvent = result.body.trace?.find(event => event.kind === 'task-start')
    if (taskEvent?.kind === 'task-start') assert.ok(taskEvent.name.length <= 2_001)
  }

  const largeText = 'x'.repeat(1_900)
  const oversized = executePlaygroundRequest({
    source: `Repite 100 veces:\n Dime "${largeText}"\nFin`,
    trace: true,
    includeExport: true,
  })
  assert.equal(oversized.status, 200)
  assert.ok(Buffer.byteLength(JSON.stringify(oversized), 'utf8') <= MAX_PLAYGROUND_RESPONSE_BYTES)
  if ('output' in oversized.body) {
    assert.equal(oversized.body.responseTruncated, true)
    assert.equal(oversized.body.trace, undefined)
    assert.equal(oversized.body.traceTruncated, true)
    assert.equal(oversized.body.outputTruncated, true)
  }
})

test('CLI-R2-01: el archivo demo perfil.json acepta ./ sin permitir escapar del sandbox', () => {
  for (const file of ['perfil.json', './perfil.json']) {
    const res = executePlaygroundRequest({
      source: `Lee el archivo ${file} como datos usando JSON\nDime el campo nombre de datos`,
    })
    assert.equal(res.status, 200, file)
    if ('output' in res.body) assert.deepEqual(res.body.output, ['IsmaCode'], file)
    else assert.fail(`fallo al leer ${file}`)
  }
  const traversal = executePlaygroundRequest({
    source: 'Lee el archivo ../perfil.json como datos usando JSON\nDime el campo nombre de datos',
  })
  assert.equal(traversal.status, 422)
})

test('el JS exportado es completo o se omite con aviso; nunca se corta por la mitad', async () => {
  const vm = await import('node:vm')
  const simple = executePlaygroundRequest({ source: 'Dime "Hola"', includeExport: true })
  assert.equal(simple.status, 200)
  if (!('output' in simple.body)) assert.fail('falló la ejecución')
  assert.ok(simple.body.exportedJs?.includes('Hola'))
  const code = simple.body.exportedJs!
  assert.doesNotThrow(() => new vm.Script(code))

  const large = executePlaygroundRequest({ source: 'Dime "' + '\\'.repeat(75_000) + '"', includeExport: true })
  assert.equal(large.status, 200)
  if (!('output' in large.body)) assert.fail('falló la ejecución')
  assert.equal(large.body.exportedJs, undefined)
  assert.equal((large.body as { exportedJsOmitted?: boolean }).exportedJsOmitted, true)
})

test('SEC-R3-07: traza web se trunca, informa límite y termina el programa', () => {
  const result=executePlaygroundRequest({source:'Guarda x como 0\nRepite 600 veces:\n Suma 1 a x\nFin\nDime x',trace:true})
  assert.equal(result.status,200)
  assert.ok('output' in result.body)
  if(!('output' in result.body))return
  assert.deepEqual(result.body.output,['600'])
  assert.equal(result.body.traceTruncated,true)
  assert.ok(result.body.trace && result.body.trace.length<=1000)
  assert.deepEqual(result.body.trace.at(-1),{kind:'trace-limit',limit:1000})
})

test('WEB-01: HTML grande se omite con bandera; JavaScript devuelto es completo y válido',async()=>{
  const vm=await import('node:vm')
  const source='Crea una página web llamada "Grande"\n'+Array.from({length:150},(_,i)=>` Pon un texto "${i}-${'x'.repeat(350)}"`).join('\n')+'\nFin'
  const result=executePlaygroundRequest({source,includeExport:true})
  assert.equal(result.status,200)
  if(!('output' in result.body))return assert.fail('falló ejecución')
  assert.equal(result.body.desktopHtml,undefined)
  assert.equal(result.body.desktopHtmlOmitted,true)
  assert.equal(result.body.exportedJsOmitted,true)
  if(result.body.exportedJs!==undefined){const code=result.body.exportedJs;assert.ok(code.length>2000);assert.doesNotThrow(()=>new vm.Script(code))}
  else assert.equal(result.body.exportedJsOmitted,true)
})
