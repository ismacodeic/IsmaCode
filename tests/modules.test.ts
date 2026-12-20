import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createProject } from '../src/ismacode/project.js'
import { loadProgramFileWithMap, mapProgramSourceError } from '../src/ismacode/modules.js'
import { executeProgram, parseProgram } from '../src/ismacode/interpreter.js'

test('PKG-04: importa módulos relativos, los deduplica y conserva el orden de definiciones', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'isma-relative-module-'))
  try {
    const project = await createProject('consumer', root)
    const modules = path.join(project, 'lib')
    await mkdir(modules)
    const main = path.join(project, 'principal.ic')
    const helper = path.join(modules, 'doble.ic')
    await writeFile(helper, 'Para doble con numero:\n  Devuelve numero por 2\nFin\n')
    await writeFile(main, 'Usa el módulo ./lib/doble.ic\nUsa el módulo "./lib/doble.ic"\nGuarda resultado como el resultado de doble con 21\nDime resultado\n')

    const loaded = await loadProgramFileWithMap(main)
    assert.equal((loaded.source.match(/Para doble con numero/g) ?? []).length, 1)
    assert.deepEqual(loaded.sourceMap.slice(0, 4).map(({ file, line }) => [file, line]), [
      [helper, 1], [helper, 2], [helper, 3], [helper, 4],
    ])
    const result = executeProgram(parseProgram(loaded.source), { engine: 'interpreter' })
    assert.deepEqual(result.output, ['42'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('PKG-04: asigna errores de parseo y ejecución al archivo y línea de origen', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'isma-source-map-'))
  try {
    const project = await createProject('consumer', root)
    const main = path.join(project, 'principal.ic')
    const helper = path.join(project, 'lib', 'fallo.ic')
    await mkdir(path.dirname(helper))
    await writeFile(main, 'Dime "antes"\nUsa el módulo ./lib/fallo.ic\n')
    await writeFile(helper, 'Dime "{desconocida}"\n')
    const loaded = await loadProgramFileWithMap(main)
    let caught: unknown
    try {
      executeProgram(parseProgram(loaded.source), { engine: 'interpreter' })
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof Error)
    const mapped = mapProgramSourceError(caught, loaded, main)
    assert.ok(mapped instanceof Error)
    assert.match(mapped.message, /desconocida/)
    assert.equal('file' in mapped ? mapped.file : undefined, path.join('lib', 'fallo.ic'))
    assert.equal('line' in mapped ? mapped.line : undefined, 1)
    assert.match('format' in mapped && typeof mapped.format === 'function' ? mapped.format() : mapped.message, /lib[\\/]fallo\.ic, línea 1/)

    await writeFile(helper, 'Dime "válido"\nSi 1 es igual a 1:\n  Dime "sin cierre"')
    const parseLoaded = await loadProgramFileWithMap(main)
    let parseError: unknown
    try {
      parseProgram(parseLoaded.source)
    } catch (error) {
      parseError = error
    }
    assert.ok(parseError instanceof Error)
    const mappedParse = mapProgramSourceError(parseError, parseLoaded, main)
    assert.ok(mappedParse instanceof Error)
    assert.equal('file' in mappedParse ? mappedParse.file : undefined, path.join('lib', 'fallo.ic'))
    assert.equal('line' in mappedParse ? mappedParse.line : undefined, 2)

    await writeFile(helper, 'Dime "helper"\nDime "segunda línea"')
    await writeFile(main, 'Usa el módulo ./lib/fallo.ic\nLanza un error "principal"\n')
    const shifted = await loadProgramFileWithMap(main)
    let mainError: unknown
    try {
      executeProgram(parseProgram(shifted.source), { engine: 'interpreter' })
    } catch (error) {
      mainError = error
    }
    assert.ok(mainError instanceof Error)
    assert.equal('line' in mainError ? mainError.line : undefined, 3)
    const mappedMain = mapProgramSourceError(mainError, shifted, main)
    assert.ok(mappedMain instanceof Error)
    assert.equal('line' in mappedMain ? mappedMain.line : undefined, 2)
    assert.equal('file' in mappedMain ? mappedMain.file : undefined, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('PKG-04: rechaza imports relativos que intentan salir de su raíz', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'isma-relative-escape-'))
  try {
    const project = await createProject('consumer', root)
    const main = path.join(project, 'principal.ic')
    await writeFile(main, 'Usa el módulo ../fuera.ic\n')
    await assert.rejects(
      () => loadProgramFileWithMap(main),
      /relativo y seguro|sale de su carpeta|ruta del paquete/i,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('PKG-04: tareas de paquetes se aíslan por nombre incluso entre módulos relativos', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'isma-package-namespaces-'))
  try {
    const project = await createProject('consumer', root)
    const packages = path.join(project, '.isma', 'paquetes')
    const newline = String.fromCharCode(10)
    await mkdir(packages, { recursive: true })
    for (const [name, adjustment] of [['alpha', 1], ['beta', 100]] as const) {
      const directory = path.join(packages, name)
      const lib = path.join(directory, 'lib')
      await mkdir(lib, { recursive: true })
      await writeFile(path.join(directory, 'isma.json'), JSON.stringify({ name, version: '1.0.0', entry: 'principal.ic' }))
      await writeFile(path.join(lib, 'helper.ic'), [
        'Para helper con x:',
        `  Devuelve x más ${adjustment}`,
        'Fin',
      ].join(newline) + newline)
      await writeFile(path.join(directory, 'principal.ic'), [
        'Usa el módulo ./lib/helper.ic',
        'Para calcular con x:',
        '  valor es el resultado de helper con x',
        '  Devuelve valor por 2',
        'Fin',
      ].join(newline))
    }
    const main = path.join(project, 'principal.ic')
    await writeFile(main, [
      'Para helper con x:',
      '  Devuelve x por 1000',
      'Fin',
      'Usa el paquete alpha',
      'Usa el paquete beta',
      'a es el resultado de alpha.calcular con 3',
      'b es el resultado de beta.calcular con 3',
      'c es el resultado de helper con 3',
      'Dime "{a}, {b}, {c}"',
    ].join(newline))

    const loaded = await loadProgramFileWithMap(main)
    assert.ok(loaded.source.includes('Para alpha.helper con x'))
    assert.ok(loaded.source.includes('el resultado de alpha.helper con x'))
    assert.ok(loaded.source.includes('Para beta.helper con x'))
    assert.equal(loaded.sourceMap.length, loaded.source.split(newline).length)
    assert.deepEqual(executeProgram(parseProgram(loaded.source), { engine: 'interpreter' }).output, ['8, 206, 3000'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
