import assert from 'node:assert/strict'
import test from 'node:test'
import { buildStandaloneDesktopHtml } from '../src/ismacode/desktop.js'
import { expandRegistryPackages } from '../src/ismacode/registry.js'
import { parseProgram } from '../src/ismacode/interpreter.js'

test('PKG-R3-01: rechaza importaciones indentadas sin expandirlas fuera de su bloque', () => {
  assert.throws(() => expandRegistryPackages('Si 1 es igual a 1:\n  Usa el paquete validadores\nFin'), /nivel principal|indent/i)
  assert.match(expandRegistryPackages('Usa el paquete validadores'), /Para validadores\.verificar_nota/)
})

test('PAR-R2-14: el juego entiende conjugaciones de perseguir y «toque a» un objetivo', async () => {
  const { parseGameBlock, parseGameHeader } = await import('../src/ismacode/builders.js')
  const header = parseGameHeader('Crea un juego llamado "Rebota y persigue" de 400 por 300 con fondo bosque')
  assert.ok(header)
  assert.equal(header.title, 'Rebota y persigue')
  for (const phrase of ['persigue al jugador', 'persiguen al jugador', 'persiga al jugador', 'persigan al jugador', 'sigan al jugador']) {
    const game = parseGameBlock(header, [
      { source: `Pon un enemigo "Jefe final" que ${phrase}`, number: 2 },
      { source: 'Cuando el jugador toque a "Jefe final" suma 25 puntos', number: 3 },
    ], 1)
    assert.equal(game.entities[0].behavior, 'chase', phrase)
    assert.deepEqual(game.rules, [{ targetName: 'Jefe final', effect: 'add-score', amount: 25 }], phrase)
  }
  for (const phrase of ['Pon al jugador llamado “Nave principal” en 30, 40', 'Pon un jugador llamado “Nave principal” en 30, 40']) {
    const named = parseGameBlock(header, [
      { source: phrase, number: 2 },
      { source: 'Pon 3 objetivos llamados “Estrella dorada” que caigan desde arriba', number: 3 },
      { source: 'Cuando el jugador toque a “Estrella dorada” suma 10 puntos', number: 4 },
    ], 1)
    assert.equal(named.player.name, 'Nave principal', phrase)
    assert.equal(named.player.x, 30, phrase)
    assert.equal(named.player.y, 40, phrase)
    assert.equal(named.entities[0].name, 'Estrella dorada')
    assert.equal(named.entities[0].count, 3)
    assert.deepEqual(named.rules, [{ targetName: 'Estrella dorada', effect: 'add-score', amount: 10 }])
  }
  assert.deepEqual(parseGameBlock(header, [
    { source: 'Cuando el jugador toque a "Estrella" suma 0 puntos', number: 2 },
  ], 1).rules, [{ targetName: 'Estrella', effect: 'add-score', amount: 0 }])
  const parsed = parseProgram('Crea un juego llamado "Nave"\n  Pon un jugador llamado "Exploradora" en 30, 40\nFin')
  const game = parsed.instructions.find(instruction => instruction.kind === 'game-create')
  assert.ok(game && game.kind === 'game-create')
  assert.equal(game.spec.player.name, 'Exploradora')
  assert.deepEqual([game.spec.player.x, game.spec.player.y], [30, 40])
})

test('DSK-06: el modo de escritorio sale del AST y solo sigue tareas alcanzables', async () => {
  const { detectDesktopMode } = await import('../src/ismacode/desktop.js')
  const unused = parseProgram('Para crear_web:\n  Crea una página web llamada "No usada"\n    Pon un texto "x"\n  Fin\nFin\nDime "consola"')
  assert.equal(detectDesktopMode(unused), 'console')
  const used = parseProgram('Para crear_web:\n  Crea una página web llamada "Usada"\n    Pon un texto "x"\n  Fin\nFin\nHaz crear_web')
  assert.equal(detectDesktopMode(used), 'ui')
  const conditional = parseProgram('Si falso:\n  Crea un juego llamado "Posible"\n  Fin\nFin')
  assert.equal(detectDesktopMode(conditional), 'ui')
})

test('DSK-01/02/03: HTML contempla entradas, listas, tildes y gráficos de líneas', () => {
  const html = buildStandaloneDesktopHtml({title:'prueba',source:'',output:[],exportedJs:''})
  assert.match(html, /el\.kind === 'input'/)
  assert.match(html, /el\.kind === 'list'/)
  assert.match(html, /el\.badge/)
  assert.match(html, /\.normalize\('NFD'\)/)
  assert.match(html, /chart\.chartType === 'lineas'/)
  assert.match(html, /createElementNS/)
})

test('DSK-04/05 y DSK-R3-02: formas, movimiento y tiempo de juego explícitos', () => {
  const html = buildStandaloneDesktopHtml({title:'prueba',source:'',output:[],exportedJs:''})
  for (const shape of ['roca','moneda','corazon','fantasma']) assert.ok(html.includes("shape === '" + shape + "'"), shape)
  assert.match(html, /ent\.behavior === 'random'/)
  assert.match(html, /preventDefault\(\)/)
  assert.match(html, /r\.amount \?\?/)
  assert.match(html, /game\.controls === 'raton'/)
  assert.match(html, /score >= game\.winScore/)
  assert.match(html, /delta/)
  assert.match(html, /game\.background === 'claro' \? '#0f172a' : '#f8fafc'/)
  assert.match(html, /window\.addEventListener\('pagehide', function\(\) \{ clearInterval\(syncTimer\); \}, \{ once: true \}\)/)
})

test('DSK-07: aplicación compilada sirve la página y el servicio multijugador seguro', async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { spawn } = await import('node:child_process')
  const { compileDesktopBundle } = await import('../src/ismacode/desktop.js')
  const dir = await mkdtemp(join(tmpdir(), 'isma-app-test-'))
  let child: ReturnType<typeof spawn> | undefined
  try {
    const src = join(dir, 'web.ic')
    await writeFile(src, 'Crea una página web llamada "Demo" con tema oscuro y color cyan\n  Pon un título "Hola"\nFin\n')
    const built = await compileDesktopBundle(src, { outDir: join(dir, 'build') })
    const entrySource = await readFile(built.entryPath, 'utf8')
    assert.match(entrySource, /rundll32\.exe/)
    assert.doesNotMatch(entrySource, /['"]cmd['"]|\/c['"]|start.*msedge/i)
    child = spawn(process.execPath, [built.entryPath, '--sin-ventana'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const url = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('No arrancó la aplicación')), 5000)
      child!.stdout!.on('data', data => { const match = String(data).match(/http:\/\/[^\s]+/); if (match) { clearTimeout(timeout); resolve(match[0]) } })
      child!.on('error', reject)
      child!.on('exit', code => { clearTimeout(timeout); reject(new Error('La aplicación terminó: ' + code)) })
    })
    const page = await fetch(url)
    assert.equal(page.status, 200)
    const policy = page.headers.get('content-security-policy') ?? ''
    const nonce = policy.match(/script-src 'nonce-([a-f0-9]+)'/)
    assert.ok(nonce)
    const pageHtml = await page.text()
    const csrf = pageHtml.match(/<meta name="isma-csrf-token" content="([a-f0-9]{64})"\s*\/>/)
    assert.ok(csrf)
    assert.match(pageHtml, new RegExp('<script nonce="' + nonce[1] + '">'))
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
    const { get } = await import('node:http')
    const authority = new URL(url)
    const hostileHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      const request = get(url, { headers: { host: `attacker.example:${authority.port}` }, agent: false }, response => { response.resume(); resolve(response.statusCode) })
      request.on('error', reject)
    })
    assert.equal(hostileHostStatus, 403)
    assert.equal((await fetch(url + '/nada')).status, 404)
    const api = url + '/api/multiplayer'
    assert.equal((await fetch(api, { method: 'POST' })).status, 415)
    const body = { room: 'sala-uno', playerId: 'jugador-1', name: 'Nave', x: 30, y: 40, score: 5, lives: 3, color: '#22c55e', shape: 'nave' }
    const csrfHeaders = { 'content-type': 'application/json', origin: new URL(url).origin, 'x-isma-csrf': csrf![1] }
    const missingCsrf = await fetch(api, { method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(url).origin }, body: JSON.stringify(body) })
    assert.equal(missingCsrf.status, 403)
    const hostileOrigin = await fetch(api, { method: 'POST', headers: { ...csrfHeaders, origin: 'https://attacker.example' }, body: JSON.stringify(body) })
    assert.equal(hostileOrigin.status, 403)
    const sync = await fetch(api, { method: 'POST', headers: csrfHeaders, body: JSON.stringify(body) })
    assert.equal(sync.status, 200)
    const synced = await sync.json() as { room: string; playerToken: string; players: Array<{ id: string; name: string; x: number; score: number }> }
    assert.equal(synced.room, 'sala-uno')
    assert.match(synced.playerToken, /^[a-f0-9]{64}$/)
    assert.deepEqual(synced.players.map(player => [player.id, player.name, player.x, player.score]), [['jugador-1', 'Nave', 30, 5]])
    assert.equal(Object.hasOwn(synced.players[0], 'playerToken'), false)
    const fractionalCapacity = await fetch(api, { method: 'POST', headers: csrfHeaders, body: JSON.stringify({ room: 'sala-capacidad', playerId: 'p', maxPlayers: 2.9 }) })
    assert.equal(fractionalCapacity.status, 400)
    for (const [index, color] of ['#abcde', '#abcdefg'].entries()) {
      const invalidAppearance = await fetch(api, { method: 'POST', headers: csrfHeaders, body: JSON.stringify({
        ...body, room: `sala-apariencia-${index}`, playerId: 'p', color, shape: 'INVALID_SHAPE',
      }) })
      assert.equal(invalidAppearance.status, 200)
      const appearanceBody = await invalidAppearance.json() as { players: Array<{ color: string; shape: string }> }
      assert.deepEqual([appearanceBody.players[0].color, appearanceBody.players[0].shape], ['#22c55e', 'nave'])
    }
    const hijackWithoutToken = await fetch(api, { method: 'POST', headers: csrfHeaders, body: JSON.stringify({ ...body, name: 'Intruso' }) })
    assert.equal(hijackWithoutToken.status, 403)
    assert.equal((await hijackWithoutToken.json() as { code: string }).code, 'PLAYER_SESSION_INVALID')
    const hijackWithWrongToken = await fetch(api, { method: 'POST', headers: csrfHeaders, body: JSON.stringify({ ...body, playerToken: 'f'.repeat(64), name: 'Intruso' }) })
    assert.equal(hijackWithWrongToken.status, 403)
    assert.equal((await hijackWithWrongToken.json() as { code: string }).code, 'PLAYER_SESSION_INVALID')
    const ownedUpdate = await fetch(api, { method: 'POST', headers: csrfHeaders, body: JSON.stringify({ ...body, playerToken: synced.playerToken, score: 6 }) })
    assert.equal(ownedUpdate.status, 200)
    const second = { ...body, playerId: 'jugador-2', name: 'Asteroide', score: 9 }
    const syncSecond = await fetch(api, { method: 'POST', headers: csrfHeaders, body: JSON.stringify(second) })
    assert.equal(syncSecond.status, 200)
    const syncSecondBody = await syncSecond.json() as { playerToken: string; players: Array<{ id: string; score: number }> }
    assert.match(syncSecondBody.playerToken, /^[a-f0-9]{64}$/)
    const players = syncSecondBody.players
    assert.deepEqual(players.map(player => [player.id, player.score]), [['jugador-1', 6], ['jugador-2', 9]])
    const listed = await fetch(api + '?sala=sala-uno')
    assert.equal(listed.status, 200)
    assert.equal(((await listed.json()) as { players: unknown[] }).players.length, 2)
    assert.equal((await fetch(api, { method: 'OPTIONS' })).status, 204)
    const invalid = await fetch(api, { method: 'POST', headers: csrfHeaders, body: JSON.stringify({ room: 'sala-uno', playerId: '../otro' }) })
    assert.equal(invalid.status, 400)
    const unauthenticatedLeave = await fetch(api, { method: 'POST', headers: csrfHeaders, body: JSON.stringify({ ...body, action: 'leave' }) })
    assert.equal(unauthenticatedLeave.status, 403)
    const leave = await fetch(api, { method: 'POST', headers: csrfHeaders, body: JSON.stringify({ ...body, playerToken: synced.playerToken, action: 'leave' }) })
    assert.equal(leave.status, 200)
    const remaining = (await (await fetch(api + '?room=sala-uno')).json()) as { players: Array<{ id: string }> }
    assert.deepEqual(remaining.players.map(player => player.id), ['jugador-2'])
    // ya hay tres salas: sala-uno y las dos apariencias inválidas.
    for (let index = 0; index < 197; index++) {
      const created = await fetch(api, { method: 'POST', headers: csrfHeaders, body: JSON.stringify({ room: `bundle-room-${index}`, playerId: 'p' }) })
      assert.equal(created.status, 200, `room ${index}`)
    }
    const fullRoom = await fetch(api, { method: 'POST', headers: csrfHeaders, body: JSON.stringify({ room: 'bundle-room-extra', playerId: 'p' }) })
    assert.equal(fullRoom.status, 503)
    assert.equal(fullRoom.headers.get('retry-after'), '12')
    const stillPresent = (await (await fetch(api + '?room=sala-uno')).json()) as { players: Array<{ id: string }> }
    assert.deepEqual(stillPresent.players.map(player => player.id), ['jugador-2'])
    assert.equal((await fetch(url + '/nada')).status, 404)
    assert.equal((await fetch(url, { method: 'POST' })).status, 405)
  } finally {
    child?.kill()
    await rm(dir, { recursive: true, force: true })
  }
})

test('DSK-06: nombres de archivo con tildes y guiones bajos producen paquetes seguros', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { compileDesktopBundle } = await import('../src/ismacode/desktop.js')
  const dir = await mkdtemp(join(tmpdir(), 'isma-nombre-'))
  try {
    const src = join(dir, 'cálculo_útil.ic')
    await writeFile(src, 'Dime "Hola"\n')
    const built = await compileDesktopBundle(src, { outDir: join(dir, 'salida') })
    assert.equal(built.appName, 'calculo-util')
    await assert.rejects(() => compileDesktopBundle(src, {outDir:join(dir,'x'), appName:'../fuera'}))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('DSK-06: compilar no ejecuta el programa y aplaza la ejecución al iniciar', async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { spawnSync } = await import('node:child_process')
  const { compileDesktopBundle } = await import('../src/ismacode/desktop.js')
  const dir = await mkdtemp(join(tmpdir(), 'isma-no-compile-exec-'))
  try {
    const source = join(dir, 'sin-efectos.ic')
    await writeFile(source, [
      'Crea una página web llamada "Prueba"',
      '  Pon un texto "Programa compilado"',
      'Fin',
      'Lee el archivo "secreto.txt" como contenido',
    ].join('\n'))
    const built = await compileDesktopBundle(source, { outDir: join(dir, 'build') })
    assert.equal(built.mode, 'ui')
    assert.ok(built.files.some(file => file.endsWith('isma-runtime/runtime.js')))
    const placeholder = await readFile(built.htmlPath, 'utf8')
    assert.match(placeholder, /Inicia sin-efectos para ejecutar el programa/)
    assert.doesNotMatch(placeholder, /Programa compilado/)

    const result = spawnSync(process.execPath, [built.entryPath, '--sin-ventana'], { encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /línea 4/i)
    assert.match(result.stderr, /permiso para leer archivos/i)
    assert.doesNotMatch(result.stderr, /\n\s+at /)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('DSK-R3-03: puerto ocupado termina con error legible sin stack trace', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { spawn } = await import('node:child_process')
  const { createServer } = await import('node:net')
  const { compileDesktopBundle } = await import('../src/ismacode/desktop.js')
  const dir = await mkdtemp(join(tmpdir(), 'isma-app-port-'))
  const listener = createServer()
  try {
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve))
    const address = listener.address()
    assert.ok(address && typeof address === 'object')
    const src = join(dir, 'web.ic')
    await writeFile(src, 'Crea una página web llamada "Demo" con tema oscuro y color cyan\n  Pon un título "Hola"\nFin\n')
    const built = await compileDesktopBundle(src, {outDir:join(dir,'build')})
    const result = await new Promise<{code:number | null; stderr:string}>((resolve, reject) => {
      const child = spawn(process.execPath, [built.entryPath, '--sin-ventana', '--puerto', String(address.port)])
      let stderr = ''
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      child.on('error', reject)
      child.on('close', code => resolve({code,stderr}))
    })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /No se pudo iniciar la aplicación/)
    assert.doesNotMatch(result.stderr, /\n\s+at /)
  } finally {
    await new Promise<void>(resolve => listener.close(() => resolve()))
    await rm(dir, {recursive:true,force:true})
  }
})

test('CLI-R2-01/DSK-R3-01: el comando SEA de CLI funciona desde la carpeta padre', async () => {
  const {mkdtemp,writeFile,readFile,rm,access}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join,resolve}=await import('node:path')
  const {spawnSync}=await import('node:child_process')
  const dir=await mkdtemp(join(tmpdir(),'isma-sea-'))
  const outDir=join(dir,'build with spaces')
  try {
    const src=join(dir,'hola.ic'); await writeFile(src,'Dime "hola SEA"\n')
    const cli=resolve('dist/src/cli.js')
    const compiled=spawnSync(process.execPath,[cli,'compilar',src,'--salida',outDir],{cwd:dir,encoding:'utf8',timeout:10000})
    assert.equal(compiled.status,0,compiled.stderr)
    const configPath=join(outDir,'sea-config.json')
    const config=JSON.parse(await readFile(configPath,'utf8')) as Record<string,unknown>
    assert.equal(config.main,join(outDir,'app.cjs'))
    assert.equal(config.output,join(outDir,'hola.blob'))
    assert.equal(config.disableExperimentalSEAWarning,undefined)
    const printedCommand=compiled.stdout.match(/^Binario nativo SEA: (.+)$/m)?.[1]
    assert.equal(printedCommand,`node --experimental-sea-config '${configPath}'`)
    const result=spawnSync(process.execPath,['--experimental-sea-config',configPath],{cwd:dir,encoding:'utf8',timeout:10000})
    assert.equal(result.status,0,result.stderr)
    assert.doesNotMatch(result.stderr,/Unknown configure field/)
    await access(join(outDir,'hola.blob'))
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('DSK-07: aplicación compilada sirve múltiples artefactos sin descartar los primeros', async () => {
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {spawn}=await import('node:child_process')
  const {compileDesktopBundle}=await import('../src/ismacode/desktop.js')
  const dir=await mkdtemp(join(tmpdir(),'isma-multi-artifacts-'))
  let child:ReturnType<typeof spawn>|undefined
  try {
    const file=join(dir,'multi.ic')
    await writeFile(file,'Crea una página web llamada "Primera":\n Pon un texto "Contenido previo"\nFin\nCrea un gráfico de barras llamado "Segundo" con datos Azul: 1, Rojo: 2\n')
    const app=await compileDesktopBundle(file,{outDir:join(dir,'build')})
    child=spawn(process.execPath,[app.entryPath,'--sin-ventana'],{stdio:['ignore','pipe','pipe']})
    const url=await new Promise<string>((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(Error('no arrancó')),5000)
      child!.stdout!.on('data',data=>{const match=String(data).match(/http:\/\/\S+/);if(match){clearTimeout(timeout);resolve(match[0])}})
      child!.on('error',reject);child!.on('exit',code=>{clearTimeout(timeout);reject(Error(`salida ${code}`))})
    })
    const html=await (await fetch(url)).text()
    assert.match(html,/Contenido previo/);assert.match(html,/Segundo/)
    assert.match(html,/"artifacts":\[/)
  } finally {child?.kill();await rm(dir,{recursive:true,force:true})}
})

test('DSK-R2-01: aplicación compilada rechaza puertos inválidos sin arrancar', async () => {
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {spawnSync}=await import('node:child_process')
  const {compileDesktopBundle}=await import('../src/ismacode/desktop.js')
  const dir=await mkdtemp(join(tmpdir(),'isma-invalid-port-'))
  try {
    const src=join(dir,'web.ic');await writeFile(src,'Crea una página web llamada "Demo":\n Pon un texto "hola"\nFin')
    const built=await compileDesktopBundle(src,{outDir:join(dir,'build')})
    for (const args of [['--puerto'],['--puerto',' '],['--puerto','abc'],['--puerto','-1'],['--puerto','65536'],['--puerto','1.2']]) {
      const result=spawnSync(process.execPath,[built.entryPath,'--sin-ventana',...args],{encoding:'utf8',timeout:3000})
      assert.equal(result.status,1,JSON.stringify(args));assert.match(result.stderr,/puerto/i)
    }
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('DSK-R3-03: servidor de escritorio genera URL IPv6 válida',async t=>{
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os');const {join}=await import('node:path')
  const {spawn}=await import('node:child_process');const {createServer}=await import('node:net')
  const {compileDesktopBundle}=await import('../src/ismacode/desktop.js')
  const probe=createServer()
  try{await new Promise<void>((resolve,reject)=>{probe.once('error',reject);probe.listen(0,'::1',resolve)})}
  catch(error){if(['EADDRNOTAVAIL','EAFNOSUPPORT'].includes((error as NodeJS.ErrnoException).code ?? '')){t.skip('IPv6 no disponible');return}throw error}
  finally{if(probe.listening)await new Promise<void>(resolve=>probe.close(()=>resolve()))}
  const dir=await mkdtemp(join(tmpdir(),'isma-desktop-ipv6-'));let child:ReturnType<typeof spawn>|undefined
  try{
    const source=join(dir,'app.ic');await writeFile(source,'Crea una página web llamada "Hola"\n Pon un texto "ok"\nFin')
    const built=await compileDesktopBundle(source,{outDir:join(dir,'build')})
    child=spawn(process.execPath,[built.entryPath,'--sin-ventana','--host','::1','--puerto','0'])
    const url=await new Promise<string>((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Sin URL IPv6')),5000)
      child!.stdout!.on('data',data=>{const match=String(data).match(/http:\/\/\[::1\]:\d+/);if(match){clearTimeout(timer);resolve(match[0])}})
      child!.on('error',reject);child!.on('exit',code=>{clearTimeout(timer);reject(Error('Salida '+code))})
    })
    assert.equal((await fetch(url)).status,200)
  }finally{child?.kill();await rm(dir,{recursive:true,force:true})}
})

test('DSK-R3-03: bundle de consola incluye vista HTML estática sin incrustar fuente ni JS exportado',async()=>{
  const {mkdtemp,writeFile,readFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os');const {join}=await import('node:path');const {spawnSync}=await import('node:child_process')
  const {compileDesktopBundle}=await import('../src/ismacode/desktop.js')
  const dir=await mkdtemp(join(tmpdir(),'isma-console-html-'))
  try{
    const src=join(dir,'consola.ic');await writeFile(src,'Dime "SALIDA CONSOLE"')
    const built=await compileDesktopBundle(src,{outDir:join(dir,'build')});assert.equal(built.mode,'console')
    const html=await readFile(built.htmlPath,'utf8');assert.doesNotMatch(html,/SALIDA CONSOLE/);assert.match(html,/Ejecuta consola para ver la salida/)
    const result=spawnSync(process.execPath,[built.entryPath],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/SALIDA CONSOLE/)
    const isolated=buildStandaloneDesktopHtml({title:'t',source:'SECRETO_FUENTE',exportedJs:'SECRETO_JS',output:['vista']})
    assert.doesNotMatch(isolated,/SECRETO_FUENTE|SECRETO_JS/)
  }finally{await rm(dir,{recursive:true,force:true})}
})

test('PAR-R2-14: listas de interfaz no separan comas ni conjunciones citadas', async () => {
  const { parseWebElementLine } = await import('../src/ismacode/builders.js')
  const list = parseWebElementLine('Pon una lista con "pan, queso", "sal y pimienta" y agua', 1)
  assert.deepEqual(list, {kind:'list',items:['pan, queso','sal y pimienta','agua']})
  const component = parseWebElementLine('Usa el componente tarjeta con "hola, mundo", "té y café"', 1)
  assert.deepEqual(component, {kind:'component-use',name:'tarjeta',arguments:['hola, mundo','té y café']})
})

test('PAR-R2-14: el DSL de juego conserva cantidades, nombres citados, propiedades y todas las acciones', async () => {
  const { parseGameBlock, parseGameHeader } = await import('../src/ismacode/builders.js')
  const header = parseGameHeader('Crea un juego llamado "Nave"')
  assert.ok(header)

  const counted = parseGameBlock(header, [{ source: 'Pon 3 enemigos', number: 2 }], 1)
  assert.equal(counted.entities[0].count, 3)
  assert.equal(counted.entities[0].name, 'Meteorito')

  const configured = parseGameBlock(header, [
    { source: 'Pon al jugador tamaño 30 color rojo forma corazón velocidad 5 en 32, 45', number: 2 },
    { source: 'Pon un enemigo tamaño 19 color azul forma fantasma velocidad 4', number: 3 },
    { source: 'Pon un enemigo llamado "color rojo" color azul forma roca', number: 4 },
    { source: 'Pon un objetivo llamado "007"', number: 5 },
    { source: 'Cuando el jugador toque "007" suma 5 puntos y quita 1 vida', number: 6 },
    { source: 'Cuando el jugador toque "007" añade 2 vidas', number: 7 },
    { source: 'Cuando el jugador toque "007" diga "¡puntos y vidas, bien!"', number: 8 },
  ], 1)
  assert.deepEqual(
    [configured.player.name, configured.player.color, configured.player.shape, configured.player.speed, configured.player.size, configured.player.x, configured.player.y],
    ['Jugador', '#ef4444', 'corazon', 5, 30, 32, 45],
  )
  assert.deepEqual(
    configured.entities.map(entity => [entity.name, entity.role, entity.color, entity.shape, entity.size, entity.count]),
    [
      ['Meteorito', 'obstacle', '#3b82f6', 'fantasma', 19, 2],
      ['color rojo', 'obstacle', '#3b82f6', 'roca', 18, 2],
      ['007', 'target', '#f59e0b', 'estrella', 18, 2],
    ],
  )
  assert.equal(typeof configured.entities[2].name, 'string')
  assert.deepEqual(configured.rules, [
    { targetName: '007', effect: 'add-score', amount: 5 },
    { targetName: '007', effect: 'sub-life', amount: 1 },
    { targetName: '007', effect: 'add-life', amount: 2 },
    { targetName: '007', effect: 'message', message: '¡puntos y vidas, bien!' },
  ])
  assert.throws(() => parseGameBlock(header, [
    { source: 'Cuando el jugador toque "007" suma 5 puntos y hace magia', number: 2 },
  ], 1), /no entiendo qué pasa al tocar/i)
})
