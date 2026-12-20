import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

test('SEC-R2-07: --permitir-archivos no lee ni sobrescribe secretos del proyecto',async()=>{
  const {mkdtemp,writeFile,readFile,mkdir,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join,resolve}=await import('node:path')
  const root=await mkdtemp(join(tmpdir(),'isma-secret-cli-'))
  const envFile=join(root,'.env.local')
  const gitConfig=join(root,'.git','config')
  const source=join(root,'principal.ic')
  const marker='SECRETO_NO_DEBE_SALIR_71C9'
  try{
    await mkdir(join(root,'.git'))
    await writeFile(envFile,marker)
    await writeFile(gitConfig,marker)
    const cli=resolve('dist/src/cli.js')
    for(const target of ['.env.local','.git/config']){
      await writeFile(source,`Lee el archivo "${target}" como secreto\nDime secreto\n`)
      const read=spawnSync(process.execPath,[cli,'ejecutar',source,'--permitir-archivos'],{encoding:'utf8',timeout:10_000})
      assert.notEqual(read.status,0,target)
      assert.match(read.stderr,/sensibles/i,target)
      assert.doesNotMatch(read.stdout+read.stderr,new RegExp(marker),target)
      await writeFile(source,`Guarda dato como "cambio"\nEscribe en el archivo "${target}" el valor de dato\n`)
      const write=spawnSync(process.execPath,[cli,'ejecutar',source,'--permitir-archivos'],{encoding:'utf8',timeout:10_000})
      assert.notEqual(write.status,0,target)
      assert.match(write.stderr,/sensibles/i,target)
      assert.equal(await readFile(target==='.env.local'?envFile:gitConfig,'utf8'),marker,target)
    }
  }finally{await rm(root,{recursive:true,force:true})}
})

test('SEC-R2-07: las rutas sensibles requieren el opt-in explícito y permiten lectura/escritura',async()=>{
  const {mkdtemp,writeFile,readFile,mkdir,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join,resolve,basename}=await import('node:path')
  const root=await mkdtemp(join(tmpdir(),'isma-sensitive-optin-'))
  const outsideName=`${basename(root)}-outside.txt`
  const outsidePath=join(root,'..',outsideName)
  const envFile=join(root,'.env.local')
  const gitConfig=join(root,'.git','config')
  const source=join(root,'principal.ic')
  const marker='SECRETO_OPTIN_EXPLICITO_A42E'
  try{
    await mkdir(join(root,'.git'))
    await writeFile(envFile,marker)
    await writeFile(gitConfig,marker)
    const cli=resolve('dist/src/cli.js')
    for(const target of ['.env.local','.git/config']){
      await writeFile(source,`Lee el archivo "${target}" como secreto\nDime secreto\n`)
      const read=spawnSync(process.execPath,[cli,'ejecutar',source,'--permitir-archivos-sensibles'],{encoding:'utf8',timeout:10_000})
      assert.equal(read.status,0,read.stderr)
      assert.equal(read.stdout,`${marker}\n`,target)
      await writeFile(source,`Guarda dato como "cambio"\nEscribe en el archivo "${target}" el valor de dato\n`)
      const write=spawnSync(process.execPath,[cli,'ejecutar',source,'--permitir-archivos-sensibles'],{encoding:'utf8',timeout:10_000})
      assert.equal(write.status,0,write.stderr)
      assert.equal(await readFile(target==='.env.local'?envFile:gitConfig,'utf8'),'cambio',target)
    }
    await writeFile(outsidePath,'fuera del proyecto')
    await writeFile(source,`Lee el archivo "../${outsideName}" como secreto\n`)
    const escape=spawnSync(process.execPath,[cli,'ejecutar',source,'--permitir-archivos-sensibles'],{encoding:'utf8',timeout:10_000})
    assert.notEqual(escape.status,0)
    assert.match(escape.stderr,/sale de la carpeta del proyecto/i)
    assert.doesNotMatch(escape.stdout+escape.stderr,/fuera del proyecto/)
  }finally{
    await rm(outsidePath,{force:true})
    await rm(root,{recursive:true,force:true})
  }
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
  await createProject('saludos', root)
  await createProject('calculos', root)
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

test('CLI PKG-02: desinstalar retira el paquete y frozen-lockfile se rechaza para rutas locales', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-cli-uninstall-'))
  try {
    const project=await createProject('aplicacion',root)
    await createProject('saludos',root)
    await installLocalPackage('../saludos',project)
    const cli=path.resolve('dist/src/cli.js')
    const removed=spawnSync(process.execPath,[cli,'desinstalar','saludos'],{cwd:project,encoding:'utf8'})
    assert.equal(removed.status,0,removed.stderr)
    assert.match(removed.stdout,/Paquete saludos desinstalado/)
    await assert.rejects(()=>readFile(path.join(project,'.isma','paquetes','saludos','isma.json')))
    const frozen=spawnSync(process.execPath,[cli,'instalar','../saludos','--frozen-lockfile'],{cwd:project,encoding:'utf8'})
    assert.equal(frozen.status,1)
    assert.match(frozen.stderr,/frozen-lockfile/i)
  } finally {await rm(root,{recursive:true,force:true})}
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
    /generado automáticamente por IsmaCode 1\.0\.0/,
  )
  assert.match(exportResult.stdout, /__ismaConstants\.add\("nota_maxima"\)/)
  const exported = spawnSync(process.execPath, ['-'], { input: exportResult.stdout, encoding: 'utf8' })
  assert.equal(exported.status, 0, exported.stderr)
  assert.match(exported.stdout, /Has sacado 95 sobre 100/)
  assert.match(exported.stdout, /\[OK\] Prueba/)
})

test('CLI-R3-01: crear proyecto en ruta inexistente presenta error del lenguaje', async () => {
  const { createProject } = await import('../src/ismacode/project.js')
  const { IsmaError } = await import('../src/ismacode/errors.js')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'isma-parent-'))
  try { await assert.rejects(() => createProject('demo', join(dir, 'no-existe')), IsmaError) }
  finally { await rm(dir, { recursive: true, force: true }) }
})

test('CLI-03/04: comprobar cuenta tareas y rechaza puerto vacío', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join, resolve } = await import('node:path')
  const { spawnSync } = await import('node:child_process')
  const dir = await mkdtemp(join(tmpdir(), 'isma-cli-check-'))
  try {
    const file = join(dir, 'tarea.ic')
    await writeFile(file, 'Para saluda:\n  Dime "hola"\n  Devuelve 1\nFin\nHaz saluda\n')
    const cli = resolve('dist/src/cli.js')
    const check = spawnSync(process.execPath, [cli, 'comprobar', file], {encoding:'utf8'})
    assert.equal(check.status, 0, check.stderr)
    assert.match(check.stdout, /3 instrucciones/)
    const port = spawnSync(process.execPath, [cli, 'estudio', '--puerto', ' ', '--sin-navegador'], {encoding:'utf8', timeout:1000})
    assert.notEqual(port.status, 0)
    assert.match(port.stderr, /puerto/i)
  } finally { await rm(dir,{recursive:true,force:true}) }
})

test('CLI-03: --abrir reutiliza el resultado que ya leyó archivos autorizados', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join, resolve } = await import('node:path')
  const { spawn } = await import('node:child_process')
  const dir = await mkdtemp(join(tmpdir(), 'isma-cli-preview-'))
  let child: ReturnType<typeof spawn> | undefined
  try {
    const src = join(dir, 'app.ic')
    await writeFile(join(dir, 'datos.txt'), 'valor-unico-719')
    await writeFile(src, 'Lee el archivo datos.txt como contenido\nDime contenido\n')
    child = spawn(process.execPath, [resolve('dist/src/cli.js'), 'ejecutar', src, '--permitir-archivos', '--abrir', '--sin-navegador'], {stdio:['ignore','pipe','pipe']})
    const url = await new Promise<string>((resolveUrl, reject) => {
      let output = ''
      const timeout = setTimeout(() => reject(new Error('Tiempo agotado')), 5000)
      child!.stdout!.on('data', chunk => { output += String(chunk); const match = output.match(/http:\/\/[^\s]+/); if (match) { clearTimeout(timeout); resolveUrl(match[0]) } })
      child!.on('error', reject)
      child!.on('exit', code => { clearTimeout(timeout); reject(new Error('Terminó con ' + code)) })
    })
    const page = await (await fetch(url)).text()
    assert.match(page, /valor-unico-719/)
    assert.doesNotMatch(page, /necesita permiso para leer archivos/)
  } finally { child?.kill(); await rm(dir,{recursive:true,force:true}) }
})

test('CLI-02: pasos, tiempo y motor se pueden configurar y validan', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join, resolve } = await import('node:path')
  const { spawnSync } = await import('node:child_process')
  const dir = await mkdtemp(join(tmpdir(), 'isma-cli-limites-'))
  try {
    const src = join(dir, 'bucle.ic')
    await writeFile(src, 'Repite 20 veces:\n  Dime "x"\nFin\n')
    const cli = resolve('dist/src/cli.js')
    const run = (flags:string[]) => spawnSync(process.execPath, [cli, 'ejecutar',src,...flags], {encoding:'utf8',timeout:5000})
    assert.notEqual(run(['--pasos','5','--motor','interprete']).status, 0)
    assert.equal(run(['--pasos','100','--tiempo-ms','5000','--motor','interprete']).status, 0)
    assert.equal(run(['--motor','jit']).status, 0)
    assert.notEqual(run(['--pasos','0']).status, 0)
    assert.notEqual(run(['--motor','inexistente']).status, 0)
  } finally { await rm(dir,{recursive:true,force:true}) }
})

test('CLI-R2-01: paquetes oficiales se pueden usar sin proyecto y desconocidos no se inventan', async () => {
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const root=await mkdtemp(join(tmpdir(),'isma-builtin-'))
  try {
    const file=join(root,'programa.ic')
    await writeFile(file,'Usa el paquete juegos-base\nHaz juegos-base.mostrar_rango con 100\n')
    const result=spawnSync(process.execPath,[path.resolve('dist/src/cli.js'),'ejecutar',file],{cwd:root,encoding:'utf8'})
    assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/Veterano/)
    await writeFile(file,'Usa el paquete desconocido\n')
    const missing=spawnSync(process.execPath,[path.resolve('dist/src/cli.js'),'ejecutar',file],{cwd:root,encoding:'utf8'})
    assert.notEqual(missing.status,0);assert.match(missing.stderr,/paquete|proyecto/i)
  } finally {await rm(root,{recursive:true,force:true})}
})

test('PKG-R2-02: lock corrupto se rechaza antes de modificar la instalación local', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-corrupt-lock-'))
  const project=await createProject('app',root)
  await createProject('ejemplo',root)
  const lock=path.join(project,'isma.lock'), manifest=path.join(project,'isma.json')
  const before=await readFile(manifest,'utf8')
  await writeFile(lock,'{no es JSON')
  await assert.rejects(()=>installLocalPackage('../ejemplo',project),/isma\.lock/i)
  assert.equal(await readFile(lock,'utf8'),'{no es JSON')
  assert.equal(await readFile(manifest,'utf8'),before)
  await assert.rejects(()=>readFile(path.join(project,'.isma','paquetes','ejemplo','principal.ic')))
})

test('PKG-R2-02: carpeta local existente tiene prioridad sobre nombre remoto', async () => {
  const {installPackage}=await import('../src/ismacode/packages.js')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-named-local-'))
  const project=await createProject('app',root)
  await createProject('ejemplo',project)
  let called=false
  const fetchImpl:typeof fetch=async()=>{called=true;throw Error('inesperado')}
  const result=await installPackage('ejemplo',project,{fetchImpl,registryUrl:'https://example.org'})
  assert.equal(result.mode,'local');assert.equal(called,false)
})

test('PKG-01/PKG-R2-01: copia local filtra basura relativa y funciona bajo node_modules', async () => {
  const {mkdir}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-copy-relative-'))
  const nested=path.join(root,'node_modules');await mkdir(nested)
  const project=await createProject('app',nested), source=await createProject('utilidad',nested)
  await mkdir(path.join(source,'.git'));await writeFile(path.join(source,'.git','config'),'secreto')
  await mkdir(path.join(source,'node_modules'));await writeFile(path.join(source,'node_modules','basura'),'basura')
  await mkdir(path.join(source,'.isma'));await writeFile(path.join(source,'.isma','privado'),'privado')
  await mkdir(path.join(source,'extra'));await writeFile(path.join(source,'extra','dato.txt'),'seguro')
  await installLocalPackage('../utilidad',project)
  const dest=path.join(project,'.isma','paquetes','utilidad')
  assert.equal(await readFile(path.join(dest,'principal.ic'),'utf8'),'Dime Hola desde IsmaCode\n')
  assert.equal(await readFile(path.join(dest,'extra','dato.txt'),'utf8'),'seguro')
  await assert.rejects(()=>readFile(path.join(dest,'.git','config')))
  await assert.rejects(()=>readFile(path.join(dest,'.isma','privado')))
  await assert.rejects(()=>readFile(path.join(dest,'node_modules','basura')))
})

test('PKG-01: rechaza autoinstalación por enlace simbólico', async () => {
  const {symlink}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-copy-self-'))
  const project=await createProject('app',root)
  await symlink(project,path.join(root,'alias'),'dir')
  await assert.rejects(()=>installLocalPackage('../alias',project),/sí mismo/i)
})

test('PKG-01: installLocalPackage de . sobre el propio proyecto falla antes de copiar', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'isma-copy-dot-self-'))
  const project = await createProject('app', root)
  await assert.rejects(
    () => installLocalPackage('.', project),
    /Un proyecto no puede instalarse a sí mismo/i,
  )
})

test('PKG-01: instalación local no sigue enlaces en fuente ni destino', async () => {
  const {mkdir,symlink}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-copy-symlink-'))
  const project=await createProject('app',root), source=await createProject('utilidad',root)
  const outside=path.join(root,'outside');await writeFile(outside,'no tocar')
  const destination=path.join(project,'.isma','paquetes','utilidad')
  await mkdir(destination,{recursive:true});await symlink(outside,path.join(destination,'principal.ic'))
  await assert.rejects(()=>installLocalPackage('../utilidad',project),/enlace|archivo|ruta/i)
  assert.equal(await readFile(outside,'utf8'),'no tocar')
  const {unlink}=await import('node:fs/promises');await unlink(path.join(destination,'principal.ic'))
  await symlink(outside,path.join(source,'extra.ic'))
  await assert.rejects(()=>installLocalPackage('../utilidad',project),/enlace/i)
})

test('PAR-R2-09: CLI escribe y lee un archivo real con espacios en el nombre', async () => {
  const {rm}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-path-space-'))
  try {
    const project=await createProject('app',root),source=path.join(project,'principal.ic')
    await writeFile(source,'Guarda dato como "hola"\nEscribe en el archivo "mi archivo como nuevo.txt" el valor de dato\nLee el archivo "mi archivo como nuevo.txt" como resultado\nDime resultado')
    const result=spawnSync(process.execPath,[path.resolve('dist/src/cli.js'),'ejecutar',source,'--permitir-archivos'],{encoding:'utf8',timeout:10000})
    assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/hola/)
    assert.equal(await readFile(path.join(project,'mi archivo como nuevo.txt'),'utf8'),'hola')
  } finally {await rm(root,{recursive:true,force:true})}
})

test('CLI-04: argumentos tras -- llegan literalmente al programa en ambos motores', async () => {
  const {rm}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-argv-'))
  try {
    const file=path.join(root,'args.ic')
    await writeFile(file,'Guarda salida como en JSON argumentos\nDime salida')
    for(const engine of ['jit','interprete']) {
      const result=spawnSync(process.execPath,[path.resolve('dist/src/cli.js'),'ejecutar',file,'--motor',engine,'--','con espacios','--no-es-opción','áño',''],{encoding:'utf8',timeout:5000})
      assert.equal(result.status,0,result.stderr)
      assert.deepEqual(JSON.parse(result.stdout.trim()),['con espacios','--no-es-opción','áño',''])
    }
    const empty=spawnSync(process.execPath,[path.resolve('dist/src/cli.js'),'ejecutar',file,'--'],{encoding:'utf8',timeout:5000})
    assert.equal(empty.status,0,empty.stderr);assert.deepEqual(JSON.parse(empty.stdout.trim()),[])
  } finally {await rm(root,{recursive:true,force:true})}
})

test('CLI-04: argumentos posicionales sobrantes no se ignoran y -- es solo para ejecutar', () => {
  const cli=path.resolve('dist/src/cli.js'),example=path.resolve('examples/hola.ic')
  for(const args of [['ejecutar',example,'sobrante'],['comprobar',example,'--','algo'],['version','sobrante']]) {
    const result=spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:5000})
    assert.equal(result.status,1,JSON.stringify(args));assert.match(result.stderr,/argument|ejecutar/i)
  }
})

test('CLI-04: instalación local desde subcarpeta resuelve ruta desde el directorio actual y proyecto padre', async () => {
  const {mkdir,rm}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-cli-subproject-'))
  try {
    const project=await createProject('app',root),nested=path.join(project,'src','anidado')
    await mkdir(nested,{recursive:true});await createProject('paquete-local',nested)
    const cli=path.resolve('dist/src/cli.js')
    const result=spawnSync(process.execPath,[cli,'instalar','./paquete-local'],{cwd:nested,encoding:'utf8',timeout:10000})
    assert.equal(result.status,0,result.stderr)
    assert.equal(await readFile(path.join(project,'.isma','paquetes','paquete-local','principal.ic'),'utf8'),'Dime Hola desde IsmaCode\n')
    const manifest=JSON.parse(await readFile(path.join(project,'isma.json'),'utf8')) as {dependencies:Record<string,string>}
    assert.match(manifest.dependencies['paquete-local'],/^local:/)
  } finally {await rm(root,{recursive:true,force:true})}
})

test('CLI-04: publicar desde subcarpeta usa el proyecto padre y el registro real', async () => {
  const {mkdir,rm}=await import('node:fs/promises')
  const {spawn}=await import('node:child_process')
  const {startStudioServer}=await import('../src/ismacode/studio-server.js')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-cli-publish-subdir-'))
  const server=await startStudioServer()
  try {
    const project=await createProject('paquete-publicable',root), nested=path.join(project,'carpeta')
    await mkdir(nested)
    await writeFile(path.join(project,'principal.ic'),'Para saludar:\n Dime "hola"\nFin')
    const result=await new Promise<{status:number|null;stderr:string;stdout:string}>((resolve,reject)=>{
      const p=spawn(process.execPath,[path.resolve('dist/src/cli.js'),'publicar','--registro',`${server.url}/api/registry`,'--permitir-registro-http'],{cwd:nested})
      let stdout='',stderr='';p.stdout.on('data',chunk=>stdout+=String(chunk));p.stderr.on('data',chunk=>stderr+=String(chunk));p.on('error',reject);p.on('close',status=>resolve({status,stderr,stdout}))
    })
    assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/paquete-publicable/)
    const response=await fetch(`${server.url}/api/registry?nombre=paquete-publicable`)
    assert.equal(response.status,200)
  } finally {await server.close();await rm(root,{recursive:true,force:true})}
})

test('PKG-01: fallo de validación del paquete no altera una instalación previa', async () => {
  const {symlink,rm,readdir}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-install-validate-'))
  try {
    const project=await createProject('app',root),source=await createProject('utilidad',root)
    await writeFile(path.join(source,'principal.ic'),'Dime "versión anterior"')
    await installLocalPackage('../utilidad',project)
    const dest=path.join(project,'.isma','paquetes','utilidad')
    const manifest=await readFile(path.join(project,'isma.json'),'utf8')
    const lock=await readFile(path.join(project,'isma.lock'),'utf8')
    await writeFile(path.join(source,'principal.ic'),'Dime "no debe copiarse"')
    await symlink(path.join(root,'fuera'),path.join(source,'zzz-symlink'))
    await assert.rejects(()=>installLocalPackage('../utilidad',project),/enlace/i)
    assert.equal(await readFile(path.join(dest,'principal.ic'),'utf8'),'Dime "versión anterior"')
    assert.equal(await readFile(path.join(project,'isma.json'),'utf8'),manifest)
    assert.equal(await readFile(path.join(project,'isma.lock'),'utf8'),lock)
    assert.deepEqual((await readdir(path.join(project,'.isma','paquetes'))).sort(),['utilidad'])
  } finally {await rm(root,{recursive:true,force:true})}
})

test('PKG-01: entrada local debe existir, permanecer dentro del paquete y no ser un enlace', async () => {
  const {symlink,rm}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-local-entry-'))
  try {
    const project=await createProject('app',root),source=await createProject('utilidad',root)
    await writeFile(path.join(root,'outside.ic'),'Dime "fuera"')
    const raw=JSON.parse(await readFile(path.join(source,'isma.json'),'utf8')) as Record<string,unknown>
    for (const entry of ['../outside.ic','inexistente.ic','/etc/fake.ic','link.ic']) {
      if (entry === 'link.ic') await symlink(path.join(root,'outside.ic'),path.join(source,'link.ic'))
      await writeFile(path.join(source,'isma.json'),JSON.stringify({...raw,entry}))
      await assert.rejects(()=>installLocalPackage('../utilidad',project),/entrada|ruta|enlace/i,entry)
      await assert.rejects(()=>readFile(path.join(project,'.isma','paquetes','utilidad','isma.json')))
    }
  } finally {await rm(root,{recursive:true,force:true})}
})

test('PKG-01: manifiesto rechaza dependencias con forma inválida antes de copiar', async()=>{
  const {rm}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-manifest-deps-'))
  try {
    const project=await createProject('app',root);await createProject('utilidad',root)
    const file=path.join(project,'isma.json')
    const manifest=JSON.parse(await readFile(file,'utf8')) as Record<string,unknown>
    for(const dependencies of [null,[],42,'texto',{utilidad:12}]){
      await writeFile(file,JSON.stringify({...manifest,dependencies}))
      await assert.rejects(()=>installLocalPackage('../utilidad',project),/dependencias|dependenc/i)
      await assert.rejects(()=>readFile(path.join(project,'.isma','paquetes','utilidad','isma.json')))
    }
  } finally {await rm(root,{recursive:true,force:true})}
})

test('PKG-01: lock local usa ruta relativa portátil al proyecto', async()=>{
  const {rm}=await import('node:fs/promises');const root=await mkdtemp(path.join(os.tmpdir(),'isma-lock-relative-'))
  try {
    const project=await createProject('app',root);await createProject('utilidad',root)
    await installLocalPackage('../utilidad',project)
    const lock=JSON.parse(await readFile(path.join(project,'isma.lock'),'utf8')) as {packages:{utilidad:{source:string}}}
    assert.equal(lock.packages.utilidad.source,'../utilidad')
    assert.equal(path.isAbsolute(lock.packages.utilidad.source),false)
  } finally {await rm(root,{recursive:true,force:true})}
})

test('PKG-01: reinstalar retira archivos obsoletos sin alterar el paquete fuente', async()=>{
  const {rm}=await import('node:fs/promises');const root=await mkdtemp(path.join(os.tmpdir(),'isma-reinstall-'))
  try{
    const project=await createProject('app',root),source=await createProject('utilidad',root)
    await writeFile(path.join(source,'viejo.ic'),'Dime "viejo"')
    await installLocalPackage('../utilidad',project)
    await rm(path.join(source,'viejo.ic'))
    await writeFile(path.join(source,'nuevo.ic'),'Dime "nuevo"')
    await installLocalPackage('../utilidad',project)
    const dest=path.join(project,'.isma','paquetes','utilidad')
    await assert.rejects(()=>readFile(path.join(dest,'viejo.ic')))
    assert.match(await readFile(path.join(dest,'nuevo.ic'),'utf8'),/nuevo/)
    assert.match(await readFile(path.join(source,'nuevo.ic'),'utf8'),/nuevo/)
  }finally{await rm(root,{recursive:true,force:true})}
})

test('CLI-03: --abrir no repite efectos de lectura y escritura del programa',async()=>{
  const {mkdtemp,writeFile,readFile,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join,resolve}=await import('node:path');const {spawn}=await import('node:child_process')
  const dir=await mkdtemp(join(tmpdir(),'isma-preview-effect-'));let child:ReturnType<typeof spawn>|undefined
  try{
    const source=join(dir,'app.ic');await writeFile(join(dir,'numero.json'),'0')
    await writeFile(source,'Lee el archivo "numero.json" como n usando JSON\nSuma 1 a n\nEscribe en el archivo "numero.json" el valor de n usando JSON\nDime n')
    child=spawn(process.execPath,[resolve('dist/src/cli.js'),'ejecutar',source,'--permitir-archivos','--abrir','--sin-navegador'],{stdio:['ignore','pipe','pipe']})
    const url=await new Promise<string>((done,fail)=>{
      let output='',err='';const timeout=setTimeout(()=>fail(Error('Sin servidor: '+err)),5000)
      child!.stderr!.on('data',d=>{err+=String(d)});child!.stdout!.on('data',d=>{output+=String(d);const m=output.match(/http:\/\/[^\s]+/);if(m){clearTimeout(timeout);done(m[0])}})
      child!.on('exit',code=>{clearTimeout(timeout);fail(Error('Salida '+code+' '+err))})
    })
    assert.equal((await fetch(url)).status,200)
    assert.equal(JSON.parse(await readFile(join(dir,'numero.json'),'utf8')),1)
  }finally{child?.kill();await rm(dir,{recursive:true,force:true})}
})

test('PKG-05: nombres de proyecto aceptados y rechazados siguen la regla documentada',async()=>{
  const {validateProjectName}=await import('../src/ismacode/project.js')
  assert.equal(validateProjectName(' Mi App 2 '),'mi-app-2')
  for(const name of ['cálculo','españa','proyecto_1','../fuera'])assert.throws(()=>validateProjectName(name),/nombre/i)
})

test('CLI-R2-01: ayuda por comando y opciones ajenas no se ignoran',()=>{
  const cli=path.resolve('dist/src/cli.js')
  const run=(args:string[])=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:5000})
  const help=run(['ejecutar','--help'])
  assert.equal(help.status,0,help.stderr)
  assert.match(help.stdout,/isma ejecutar/i)
  assert.match(help.stdout,/--permitir-archivos-sensibles/)
  for(const args of [['version','--permitir-archivos'],['comprobar','examples/hola.ic','--motor','jit'],['ejecutar','-x']]){
    const result=run(args)
    assert.notEqual(result.status,0,args.join(' '))
    assert.match(result.stderr,/opci[oó]n/i)
  }
})
