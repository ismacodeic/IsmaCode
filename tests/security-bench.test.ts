import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createProjectFileSystem } from '../src/ismacode/files.js'
import {
  executeProgram,
  IsmaError,
  parseProgram,
  run,
} from '../src/ismacode/interpreter.js'

test('JIT y el intérprete producen resultados idénticos en algoritmos complejos', () => {
  const source = `
Para fib con n:
  Si n es menor que 2:
    Devuelve n
  Fin
  Guarda a como n menos 1
  Guarda b como n menos 2
  Guarda r1 como el resultado de fib con a
  Guarda r2 como el resultado de fib con b
  Devuelve r1 mas r2
Fin
Guarda resultado como el resultado de fib con 14
Muestra resultado
`
  const prog = parseProgram(source)
  const jit = executeProgram(prog, { engine: 'jit' })
  const interp = executeProgram(prog, { engine: 'interpreter' })
  assert.deepEqual(jit.output, ['377'])
  assert.deepEqual(interp.output, ['377'])
})

test('bloquea escape por symlink, path traversal y null-byte en el sandbox de archivos', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'isma-sec-test-'))
  const outside = path.join(os.tmpdir(), `isma-outside-test-${Date.now()}.txt`)
  writeFileSync(outside, 'secreto', 'utf8')
  try {
    symlinkSync(outside, path.join(dir, 'enlace.txt'))
    const fsBox = createProjectFileSystem(dir)
    assert.throws(() => fsBox.readText('../../etc/passwd'))
    assert.throws(() => fsBox.readText('archivo\0.txt'))
    assert.throws(() => fsBox.readText('enlace.txt'))
    assert.throws(() => fsBox.writeText('enlace.txt', 'overwrite'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { force: true })
  }
})

test('protege contra Parser DoS por anidación excesiva (> 64 bloques)', () => {
  const deep = `${'Si 1 es igual a 1:\n'.repeat(70)}Muestra "hola"\n${'Fin\n'.repeat(70)}`
  assert.throws(
    () => parseProgram(deep),
    (err: unknown) => err instanceof IsmaError && /64/.test(err.message),
  )
})

test('protege contra JSON Bomb por profundidad excesiva (> 100)', () => {
  const deepJson = `${'['.repeat(120)}1${']'.repeat(120)}`
  assert.throws(
    () => run(`Guarda s como '${deepJson}'\nGuarda j como desde JSON s`),
    (err: unknown) => err instanceof IsmaError && /100/.test(err.message),
  )
})

test('el sandbox JIT impide capturar límites de seguridad dentro de Intenta / Si falla', () => {
  const source = `
Intenta:
  Guarda x como 0
  Mientras x es igual a 0:
    Suma 0 a x
  Fin
Si falla con error:
  Muestra "escapado"
Fin
`
  assert.throws(
    () =>
      executeProgram(parseProgram(source), { maxSteps: 5_000, engine: 'jit' }),
    (err: unknown) =>
      err instanceof IsmaError && /límite seguro/.test(err.message),
  )
})
