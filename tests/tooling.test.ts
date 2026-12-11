import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { installLocalPackage } from '../src/ismacode/packages.js'
import { createProject } from '../src/ismacode/project.js'

test('crea un proyecto ejecutable', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ismacode-project-'))
  const project = await createProject('Mi Proyecto', root)
  const source = await readFile(path.join(project, 'principal.ic'), 'utf8')
  assert.equal(source, 'Dime Hola desde IsmaCode\n')
  const manifest = JSON.parse(
    await readFile(path.join(project, 'isma.json'), 'utf8'),
  ) as { name: string; entry: string }
  assert.equal(manifest.name, 'mi-proyecto')
  assert.equal(manifest.entry, 'principal.ic')
})

test('instala un paquete local y genera bloqueo', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ismacode-packages-'))
  const project = await createProject('aplicacion', root)
  const packageDirectory = await createProject('saludos', root)
  await writeFile(
    path.join(packageDirectory, 'principal.ic'),
    'Dime Hola desde el paquete\n',
    'utf8',
  )
  const installed = await installLocalPackage('../saludos', project)
  assert.deepEqual(installed, { name: 'saludos', version: '0.1.0' })
  const copied = await readFile(
    path.join(project, '.isma', 'paquetes', 'saludos', 'principal.ic'),
    'utf8',
  )
  assert.equal(copied, 'Dime Hola desde el paquete\n')
  const lock = JSON.parse(
    await readFile(path.join(project, 'isma.lock'), 'utf8'),
  ) as { packages: Record<string, unknown> }
  assert.ok(lock.packages.saludos)
})

test('ejecuta un paquete instalado desde un programa', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ismacode-import-'))
  const project = await createProject('aplicacion', root)
  const packageDirectory = await createProject('saludos', root)
  await writeFile(
    path.join(packageDirectory, 'principal.ic'),
    'Dime Hola desde un paquete\n',
    'utf8',
  )
  await installLocalPackage('../saludos', project)
  await writeFile(
    path.join(project, 'principal.ic'),
    'Usa el paquete saludos\nDime Programa terminado\n',
    'utf8',
  )
  const result = spawnSync(
    process.execPath,
    [
      path.resolve('dist/src/cli.js'),
      'ejecutar',
      path.join(project, 'principal.ic'),
    ],
    {
      encoding: 'utf8',
    },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'Hola desde un paquete\nPrograma terminado\n')
})

test('la terminal ejecuta un archivo .ic y rechaza .isma', async () => {
  const cli = path.resolve('dist/src/cli.js')
  const example = path.resolve('examples/hola.ic')
  const result = spawnSync(process.execPath, [cli, 'ejecutar', example], {
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^hola/m)
  assert.match(result.stdout, /soy adulto/)

  const root = await mkdtemp(path.join(os.tmpdir(), 'ismacode-ext-'))
  const oldFile = path.join(root, 'antiguo.isma')
  await writeFile(oldFile, 'Dime hola\n', 'utf8')
  const rejected = spawnSync(process.execPath, [cli, 'ejecutar', oldFile], {
    encoding: 'utf8',
  })
  assert.notEqual(rejected.status, 0)
  assert.match(rejected.stderr, /\.ic/)
})

test('la comprobación detecta programas válidos sin ejecutarlos', () => {
  const cli = path.resolve('dist/src/cli.js')
  const example = path.resolve('examples/hola.ic')
  const result = spawnSync(process.execPath, [cli, 'comprobar', example], {
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(
    result.stdout,
    /Todo está bien\. 11 instrucciones listas para ejecutar\./,
  )
  assert.doesNotMatch(result.stdout, /^hola$/m)
})

test('la terminal exige permiso y confina los archivos al proyecto', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ismacode-files-'))
  const project = await createProject('archivos', root)
  await writeFile(
    path.join(project, 'datos.json'),
    '{"nombre":"Ismael"}\n',
    'utf8',
  )
  await writeFile(
    path.join(project, 'principal.ic'),
    [
      'Lee el archivo datos.json como datos usando JSON',
      'Dime el campo nombre de datos',
      'Escribe en el archivo copia.json el valor de datos usando JSON',
    ].join('\n'),
    'utf8',
  )
  const cli = path.resolve('dist/src/cli.js')
  const denied = spawnSync(
    process.execPath,
    [cli, 'ejecutar', path.join(project, 'principal.ic')],
    { encoding: 'utf8' },
  )
  assert.notEqual(denied.status, 0)
  assert.match(denied.stderr, /permiso para leer archivos/)

  const allowed = spawnSync(
    process.execPath,
    [
      cli,
      'ejecutar',
      path.join(project, 'principal.ic'),
      '--permitir-archivos',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.equal(allowed.stdout, 'Ismael\n')
  assert.deepEqual(
    JSON.parse(await readFile(path.join(project, 'copia.json'), 'utf8')),
    { nombre: 'Ismael' },
  )

  await writeFile(
    path.join(project, 'principal.ic'),
    'Lee el archivo ../secreto.txt como secreto\n',
    'utf8',
  )
  const escaped = spawnSync(
    process.execPath,
    [
      cli,
      'ejecutar',
      path.join(project, 'principal.ic'),
      '--permitir-archivos',
    ],
    { encoding: 'utf8' },
  )
  assert.notEqual(escaped.status, 0)
  assert.match(escaped.stderr, /sale de la carpeta del proyecto/)
})

test('la terminal separa la traza de la salida normal', () => {
  const cli = path.resolve('dist/src/cli.js')
  const example = path.resolve('examples/hola.ic')
  const result = spawnSync(
    process.execPath,
    [cli, 'ejecutar', example, '--trazar'],
    { encoding: 'utf8' },
  )

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^hola/m)
  assert.doesNotMatch(result.stdout, /\[traza\]/)
  assert.match(result.stderr, /\[traza\] línea 1 · empieza print/)
  assert.match(result.stderr, /memoria: mi nombre = Ismael/)
  assert.match(result.stderr, /condición verdadera/)
})

test('la terminal ejecuta y traza añadir y eliminar campos de objetos', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ismacode-objects-'))
  const file = path.join(root, 'objetos.ic')
  await writeFile(
    file,
    [
      'Guarda perfil como un objeto con nombre: Ismael y nivel: 1',
      'Añade el campo activo a perfil con el valor verdadero',
      'Actualiza el campo nivel de perfil a 2',
      'Elimina el campo activo de perfil',
      'Dime el campo nombre de perfil',
      'Dime el campo nivel de perfil',
    ].join('\n'),
    'utf8',
  )
  const cli = path.resolve('dist/src/cli.js')
  const result = spawnSync(
    process.execPath,
    [cli, 'ejecutar', file, '--trazar'],
    { encoding: 'utf8' },
  )

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'Ismael\n2\n')
  assert.doesNotMatch(result.stdout, /\[traza\]/)
  assert.match(result.stderr, /\[traza\] línea 2 · empieza add-field/)
  assert.match(result.stderr, /\[traza\] línea 4 · empieza remove-field/)
})

test('la consola interactiva conserva memoria entre líneas y cierra limpiamente al finalizar', () => {
  const cli = path.resolve('dist/src/cli.js')
  const session = [
    'Nota: sesión interactiva',
    'Guarda puntos como 10',
    'Suma 5 a puntos',
    'Dime puntos',
    'salir',
  ].join('\n')
  const result = spawnSync(process.execPath, [cli, 'consola'], {
    input: `${session}\n`,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /IsmaCode 1\.0\.0/)
  assert.match(result.stdout, /15/)

  const eofResult = spawnSync(process.execPath, [cli, 'consola'], {
    input: 'Dime cierre limpio\n',
    encoding: 'utf8',
  })
  assert.equal(eofResult.status, 0, eofResult.stderr)
  assert.match(eofResult.stdout, /cierre limpio/)
})

test('instalar varios paquetes conserva entradas previas en isma.lock y rechaza entradas sin .ic', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ismacode-multi-pkg-'))
  const project = await createProject('aplicacion', root)
  const first = await createProject('saludos', root)
  const second = await createProject('calculos', root)
  await installLocalPackage('../saludos', project)
  await installLocalPackage('../calculos', project)
  const lock = JSON.parse(
    await readFile(path.join(project, 'isma.lock'), 'utf8'),
  ) as {
    packages: Record<string, { version: string }>
  }
  assert.ok(lock.packages.saludos)
  assert.ok(lock.packages.calculos)

  const broken = await createProject('invalido', root)
  await writeFile(
    path.join(broken, 'isma.json'),
    JSON.stringify({
      name: 'invalido',
      version: '0.1.0',
      entry: 'principal.js',
      dependencies: {},
    }),
    'utf8',
  )
  await assert.rejects(
    () => installLocalPackage('../invalido', project),
    /\.ic/,
  )
})

test('la terminal ejecuta ejemplos naturales con pruebas y exporta a JavaScript', () => {
  const cli = path.resolve('dist/src/cli.js')
  const natural = path.resolve('examples/natural.ic')
  const runResult = spawnSync(process.execPath, [cli, 'ejecutar', natural], {
    encoding: 'utf8',
  })
  assert.equal(runResult.status, 0, runResult.stderr)
  assert.match(runResult.stdout, /Has sacado 95 sobre 100/)
  assert.match(runResult.stdout, /Pruebas: 1\/1 superadas/)

  const exportResult = spawnSync(process.execPath, [cli, 'exportar', natural], {
    encoding: 'utf8',
  })
  assert.equal(exportResult.status, 0, exportResult.stderr)
  assert.match(
    exportResult.stdout,
    /Generado automáticamente por IsmaCode 1\.0\.0/,
  )
  assert.match(exportResult.stdout, /const nota_maxima = 100;/)
})
