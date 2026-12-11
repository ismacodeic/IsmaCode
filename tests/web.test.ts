import assert from 'node:assert/strict'
import test from 'node:test'
import {
  executePlaygroundRequest,
  MAX_SOURCE_LENGTH,
} from '../src/web/playground.js'
import {
  formatTraceValue,
  moveTraceSelection,
  presentTraceEvent,
  reconstructMemoryAtStep,
} from '../src/web/trace-presentation.js'

// pruebas basicas del playground web q tenia pendientes desde hace semanas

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

test('el archivo demo perfil.json funciona en el sandbox del playground', () => {
  const res = executePlaygroundRequest({
    source:
      'Lee el archivo perfil.json como datos usando JSON\nDime el campo nombre de datos',
  })
  assert.equal(res.status, 200)
  if ('output' in res.body) {
    assert.deepEqual(res.body.output, ['IsmaCode'])
  } else {
    assert.fail('fallo al leer perfil.json')
  }
})
