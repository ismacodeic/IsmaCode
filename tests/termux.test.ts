import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { compileDesktopBundle } from '../src/ismacode/desktop.js'
import { startStudioServer } from '../src/ismacode/studio-server.js'
import {
  detectRuntimeEnvironment,
  diagnoseEnvironment,
  getBrowserOpenCandidates,
  getLocalNetworkUrls,
  openUrlInBrowser,
  isTermuxEnvironment,
  resolveShellShebang,
} from '../src/ismacode/termux.js'

test('detecta correctamente entornos Termux y genera candidatos de apertura Android', () => {
  const fakeTermuxEnv = {
    TERMUX_VERSION: '0.118.1',
    PREFIX: '/data/data/com.termux/files/usr',
    PATH: '/data/data/com.termux/files/usr/bin',
  }
  assert.equal(isTermuxEnvironment(fakeTermuxEnv, 'android'), true)
  assert.equal(isTermuxEnvironment({}, 'linux'), false)

  const envInfo = detectRuntimeEnvironment(fakeTermuxEnv, 'android')
  assert.equal(envInfo.isTermux, true)
  assert.equal(envInfo.prefix, '/data/data/com.termux/files/usr')
  assert.equal(envInfo.binDir, '/data/data/com.termux/files/usr/bin')

  const candidates = getBrowserOpenCandidates('http://127.0.0.1:3000', {
    isTermux: true,
  })
  assert.equal(candidates[0][0], 'termux-open-url')
  assert.equal(candidates[1][0], 'termux-open')
  assert.equal(candidates[2][0], 'am')

  assert.equal(
    resolveShellShebang({ isTermux: true, env: fakeTermuxEnv }),
    '#!/data/data/com.termux/files/usr/bin/bash',
  )
  assert.equal(resolveShellShebang({ isTermux: false }), '#!/usr/bin/env bash')

  const diagnosis = diagnoseEnvironment(fakeTermuxEnv, 'android')
  assert.ok(
    diagnosis.checks.some((c) => c.name === 'Prefijo Termux ($PREFIX)' && c.ok),
  )
  assert.ok(diagnosis.recommendations.some((r) => r.includes('isma estudio')))
})

test('CLI-06: Termux intenta el siguiente abridor cuando el primero termina con error',async()=>{
  const {mkdtemp,chmod,rm}=await import('node:fs/promises')
  const dir=await mkdtemp(path.join(os.tmpdir(),'isma-browser-fallback-'))
  try {
    const first=path.join(dir,'termux-open-url'),second=path.join(dir,'termux-open'),marker=path.join(dir,'opened')
    await writeFile(first,'#!/bin/sh\nexit 9\n');await chmod(first,0o755)
    await writeFile(second,'#!/bin/sh\nprintf fallback > "$ISMA_OPEN_MARKER"\n');await chmod(second,0o755)
    const result=await openUrlInBrowser('http://127.0.0.1:3000',{isTermux:true,env:{...process.env,PATH:dir,ISMA_OPEN_MARKER:marker},startupTimeoutMs:100})
    assert.deepEqual(result,{opened:true,command:'termux-open'})
    assert.equal(await readFile(marker,'utf8'),'fallback')
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('compila un juego 2D con objetivo termux incluyendo lanzador Termux, termux-open-url y controles táctiles', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ismacode-termux-build-'))
  const gameFile = path.join(root, 'nave.ic')
  const outDir = path.join(root, 'paquete-termux')

  await writeFile(
    gameFile,
    [
      'Crea un juego llamado "Nave Termux" de 500 por 320 con fondo noche',
      '  Pon al jugador "Piloto" en 250, 260 con forma nave, color cyan y velocidad 6',
      '  Pon 2 objetivos "Estrella" que caigan desde arriba',
      '  Controla al jugador con las flechas en 4 direcciones',
      'Fin',
    ].join('\n'),
    'utf8',
  )

  const built = await compileDesktopBundle(gameFile, {
    outDir,
    target: 'termux',
  })
  assert.equal(built.target, 'termux')
  assert.equal(built.mode, 'ui')
  assert.ok(built.termuxLauncherPath.endsWith('termux-nave.sh'))

  const termuxLauncher = await readFile(built.termuxLauncherPath, 'utf8')
  assert.match(
    termuxLauncher,
    /^#!\/data\/data\/com\.termux\/files\/usr\/bin\/bash/,
  )

  const entrySource = await readFile(built.entryPath, 'utf8')
  assert.match(entrySource, /termux-open-url/)
  assert.match(entrySource, /android\.intent\.action\.VIEW/)

  const html = await readFile(built.htmlPath, 'utf8')
  assert.match(html, /touch-pad/)
  assert.match(html, /pointerdown/)
})

test('el servidor local de IsmaCode Estudio funciona sin Next.js (run, registro y multijugador)', async () => {
  const studio = await startStudioServer({ host: '127.0.0.1', port: 0 })
  try {
    const homeRes = await fetch(studio.url)
    assert.equal(homeRes.status, 200)
    const homeHtml = await homeRes.text()
    assert.match(homeHtml, /IsmaCode Estudio/)

    const runRes = await fetch(`${studio.url}/api/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'Dime "Hola Termux"',
        includeExport: true,
      }),
    })
    assert.equal(runRes.status, 200)
    const runData = (await runRes.json()) as {
      output: string[]
      exportedJs: string
    }
    assert.deepEqual(runData.output, ['Hola Termux'])
    assert.match(runData.exportedJs, /Hola Termux/)

    const regRes = await fetch(`${studio.url}/api/registry?q=matematicas`)
    assert.equal(regRes.status, 200)
    const regData = (await regRes.json()) as {
      packages: Array<{ name: string }>
    }
    assert.ok(regData.packages.some((p) => p.name === 'matematicas'))

    const mpPost = await fetch(`${studio.url}/api/multiplayer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        room: 'termux-sala',
        playerId: 'p1',
        name: 'Isma',
        x: 120,
        y: 200,
        score: 30,
      }),
    })
    assert.equal(mpPost.status, 200)
    const mpGet = await fetch(`${studio.url}/api/multiplayer?sala=termux-sala`)
    assert.equal(mpGet.status, 200)
    const mpData = (await mpGet.json()) as {
      players: Array<{ id: string; name: string }>
    }
    assert.equal(mpData.players.length, 1)
    assert.equal(mpData.players[0].name, 'Isma')
  } finally {
    await studio.close()
  }
})

test('la CLI soporta isma entorno y isma compilar --objetivo termux', async () => {
  const cli = path.resolve('dist/src/cli.js')
  const envResult = spawnSync(process.execPath, [cli, 'entorno'], {
    encoding: 'utf8',
  })
  assert.equal(envResult.status, 0, envResult.stderr)
  assert.match(envResult.stdout, /Diagnóstico de entorno/)

  const root = await mkdtemp(path.join(os.tmpdir(), 'ismacode-cli-termux-'))
  const file = path.join(root, 'hola.ic')
  const outDir = path.join(root, 'salida')
  await writeFile(file, 'Dime "Listo en Termux"\n', 'utf8')

  const compileResult = spawnSync(
    process.execPath,
    [cli, 'compilar', file, '--objetivo', 'termux', '--salida', outDir],
    { encoding: 'utf8' },
  )
  assert.equal(compileResult.status, 0, compileResult.stderr)
  assert.match(compileResult.stdout, /Objetivo: termux/)
  assert.match(compileResult.stdout, /Lanzador Termux:/)

  const versionResult = spawnSync(process.execPath, [cli, 'version'], {
    encoding: 'utf8',
  })
  assert.equal(versionResult.status, 0, versionResult.stderr)
  assert.equal(versionResult.stdout.trim(), 'IsmaCode 1.0.0')
})

test('detecta direcciones IPv4 locales para compartir isma estudio en Wi-Fi desde Termux', () => {
  const urls = getLocalNetworkUrls(3000, {
    lo: [
      {
        address: '127.0.0.1',
        netmask: '255.0.0.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: true,
        cidr: '127.0.0.1/8',
      },
    ],
    wlan0: [
      {
        address: '192.168.1.42',
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: 'aa:bb:cc:dd:ee:ff',
        internal: false,
        cidr: '192.168.1.42/24',
      },
    ],
  })
  assert.deepEqual(urls, ['http://192.168.1.42:3000'])
})

test('WEB-R3-01: Studio ofrece pestañas accesibles y limpia la vista previa obsoleta', async () => {
  const { buildStudioHtml } = await import('../src/ismacode/studio-server.js')
  const html = buildStudioHtml()
  assert.match(html, /role="tablist"/)
  assert.match(html, /role="tabpanel"/)
  assert.match(html, /aria-selected="true"/)
  assert.match(html, /aria-live="polite"/)
  assert.match(html, /previewEl\.srcdoc = ''/)
  assert.match(html, /AbortController/)
})

test('WEB-R3-02: HEAD y OPTIONS responden sin habilitar CORS ni exponer el editor en preview vacío', async () => {
  const preview = await startStudioServer({ mode: 'preview' })
  try { const html = await (await fetch(preview.url)).text(); assert.match(html, /Sin código/); assert.doesNotMatch(html, /id="source"/) }
  finally { await preview.close() }
  const studio = await startStudioServer({ host: '127.0.0.1', port: 0 })
  try {
    const head = await fetch(studio.url, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(await head.text(), '')
    const options = await fetch(studio.url + '/api/run', { method: 'OPTIONS' })
    assert.equal(options.status, 204)
    assert.match(options.headers.get('allow') ?? '', /POST/)
    assert.equal(options.headers.get('access-control-allow-origin'), null)
    assert.equal((await fetch(studio.url + '/no-existe', { method: 'OPTIONS' })).status, 404)
  } finally { await studio.close() }
})

test('WEB-R3-02: salas con tildes no colisionan y se rechazan IDs alterados', async () => {
  const studio = await startStudioServer()
  const post = (room:string, playerId:string) => fetch(studio.url + '/api/multiplayer', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({room,playerId})})
  try {
    assert.equal((await post('café','uno')).status, 200)
    assert.equal((await post('caf','dos')).status, 200)
    const cafe = await (await fetch(studio.url + '/api/multiplayer?sala=' + encodeURIComponent('café'))).json() as {players:Array<{id:string}>}
    assert.deepEqual(cafe.players.map(p => p.id), ['uno'])
    assert.equal((await post('café', 'u no')).status, 400)
    assert.equal((await post('café', 'x'.repeat(41))).status, 400)
    assert.equal((await fetch(studio.url + '/api/multiplayer?sala=%21')).status, 400)
  } finally { await studio.close() }
})

test('CLI-R2-01: ejecutables no incluyen directorios y proyectos evitan dispositivos Windows', async () => {
  const {mkdtempSync,mkdirSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {commandExists}=await import('../src/ismacode/termux.js')
  const {validateProjectName}=await import('../src/ismacode/project.js')
  const root=mkdtempSync(join(tmpdir(),'isma-command-'))
  try {
    mkdirSync(join(root,'falso'))
    assert.equal(commandExists(join(root,'falso')),false)
    assert.equal(commandExists('falso',{PATH:root}),false)
    for(const name of ['CON','nul','prn','AUX','COM1','com9','LPT1','lpt9']) assert.throws(()=>validateProjectName(name),name)
    assert.equal(validateProjectName('com10'),'com10')
  } finally {rmSync(root,{recursive:true,force:true})}
})

test('CLI-R3-01: termux-fix-shebang recibe el PATH y el entorno proporcionados', async()=>{
  const {mkdtempSync,writeFileSync,chmodSync,readFileSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {fixTermuxShebang}=await import('../src/ismacode/termux.js')
  const root=mkdtempSync(join(tmpdir(),'isma-shebang-env-'))
  try{
    const marker=join(root,'marker'),command=join(root,'termux-fix-shebang')
    writeFileSync(command,'#!/bin/sh\nprintf "%s" "$ISMA_TEST_VALUE" > "$ISMA_TEST_MARKER"\n')
    chmodSync(command,0o755)
    assert.equal(fixTermuxShebang('app.sh',{PATH:root,TERMUX_VERSION:'1',ISMA_TEST_VALUE:'correcto',ISMA_TEST_MARKER:marker}),true)
    assert.equal(readFileSync(marker,'utf8'),'correcto')
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('CLI-05: Termux con pnpm pero sin dependencias prepara compilador antes de compilar',async()=>{
  if(process.platform==='win32')return
  const {mkdtempSync,mkdirSync,writeFileSync,chmodSync,rmSync,readFileSync,cpSync,symlinkSync}=await import('node:fs')
  const {spawnSync}=await import('node:child_process');const {join}=await import('node:path');const {tmpdir}=await import('node:os')
  const root=mkdtempSync(join(tmpdir(),'isma-termux-clean-'))
  try {
    const project=join(root,'proyecto'),bin=join(root,'bin'),prefix=join(root,'prefix')
    mkdirSync(join(project,'scripts'),{recursive:true});mkdirSync(join(project,'src'),{recursive:true});mkdirSync(bin);mkdirSync(join(prefix,'bin'),{recursive:true});symlinkSync('/bin/sh',join(prefix,'bin/sh'))
    cpSync('scripts/install-termux.sh',join(project,'scripts/install-termux.sh'))
    const fake=(name:string,body:string)=>{const file=join(bin,name);writeFileSync(file,'#!/bin/sh\n'+body+'\n');chmodSync(file,0o755)}
    fake('pnpm','echo NO_DEBE_USARSE >&2; exit 17')
    const npmArgs=join(root,'npm-args')
    fake('npm',`printf '%s' "$*" > '${npmArgs}'; printf 'instalado' > '${root}/instalado'; mkdir -p '${project}/dist/src'; printf 'console.log("test")\\n' > '${project}/dist/src/cli.js'`)
    fake('npx','exit 0')
    const result=spawnSync('bash',[join(project,'scripts/install-termux.sh')],{encoding:'utf8',env:{...process.env,PATH:bin+':'+process.env.PATH,TERMUX_VERSION:'1',PREFIX:prefix},timeout:10000})
    assert.equal(result.status,0,result.stdout+'\n'+result.stderr)
    assert.equal(readFileSync(join(root,'instalado'),'utf8'),'instalado')
    assert.equal(readFileSync(npmArgs,'utf8'),'install --no-save --no-audit --no-fund typescript @types/node')
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('SEC-R3-04: install-local recompila cuando src es más reciente que dist',async()=>{
  if(process.platform==='win32')return
  const {mkdtempSync,mkdirSync,cpSync,writeFileSync,chmodSync,utimesSync,readFileSync,rmSync}=await import('node:fs')
  const {join}=await import('node:path');const {tmpdir}=await import('node:os');const {spawnSync}=await import('node:child_process')
  const root=mkdtempSync(join(tmpdir(),'isma-install-refresh-'))
  try{
    const project=join(root,'project'),scripts=join(project,'scripts'),bin=join(root,'bin')
    mkdirSync(scripts,{recursive:true});mkdirSync(join(project,'src'),{recursive:true});mkdirSync(join(project,'dist','src'),{recursive:true});mkdirSync(bin)
    cpSync('scripts/install-local.mjs',join(scripts,'install-local.mjs'));cpSync('scripts/npm-windows.mjs',join(scripts,'npm-windows.mjs'))
    const cli=join(project,'dist','src','cli.js'),source=join(project,'src','cli.ts'),log=join(root,'commands.log')
    writeFileSync(cli,'// old build');writeFileSync(source,'// newer source')
    const old=new Date(Date.now()-60_000),now=new Date()
    utimesSync(cli,old,old);utimesSync(source,now,now)
    const fake=(name:string,body:string)=>{const file=join(bin,name);writeFileSync(file,'#!/bin/sh\n'+body+'\n');chmodSync(file,0o755)}
    fake('npx',`printf 'npx %s\\n' "$*" >> "$ISMA_LOG"; touch "$ISMA_DIST"`)
    fake('npm',`printf 'npm %s\\n' "$*" >> "$ISMA_LOG"`)
    const result=spawnSync(process.execPath,[join(scripts,'install-local.mjs')],{encoding:'utf8',env:{...process.env,PATH:bin+':'+process.env.PATH,ISMA_LOG:log,ISMA_DIST:cli},timeout:10000})
    assert.equal(result.status,0,result.stdout+'\n'+result.stderr)
    assert.deepEqual(readFileSync(log,'utf8').trim().split('\n'),['npx tsc -p tsconfig.isma.json',`npm install --global -- ${project}`])
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('CLI-05: comando Windows para npm usa node y argv sin invocar cmd ni shell',async()=>{
  const {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync}=await import('node:fs')
  const {join}=await import('node:path');const {tmpdir}=await import('node:os');const {spawnSync}=await import('node:child_process')
  const root=mkdtempSync(join(tmpdir(),'isma-npm-windows-'))
  try{
    const npm=join(root,'node_modules','npm','bin');mkdirSync(npm,{recursive:true})
    const fakeCli=join(npm,'npm-cli.js');writeFileSync(fakeCli,'console.log(JSON.stringify(process.argv.slice(2)))')
    const entry=new URL('../../scripts/npm-windows.mjs',import.meta.url).href
    const attack='archivo & echo inyectado $(touch PWN)'
    const script=`import {findWindowsNpmCli,npmWindowsInvocation} from ${JSON.stringify(entry)};const file=findWindowsNpmCli(${JSON.stringify(join(root,'node.exe'))},{});const plan=npmWindowsInvocation(file,['install','--global',${JSON.stringify(attack)}]);console.log(JSON.stringify(plan))`
    const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',cwd:root})
    assert.equal(result.status,0,result.stderr)
    const plan=JSON.parse(result.stdout) as {command:string;args:string[];options:{shell:boolean}}
    assert.equal(plan.command,process.execPath);assert.equal(plan.args[0],fakeCli);assert.equal(plan.options.shell,false)
    const run=spawnSync(plan.command,plan.args,{encoding:'utf8',cwd:root,shell:plan.options.shell})
    assert.equal(run.status,0,run.stderr);assert.deepEqual(JSON.parse(run.stdout),['install','--global',attack]);assert.equal(existsSync(join(root,'PWN')),false)
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('CLI-05: instalador simula Windows y usa npm-cli para build e instalación sin shell',async()=>{
  const {mkdtempSync,mkdirSync,cpSync,writeFileSync,readFileSync,rmSync}=await import('node:fs')
  const {join}=await import('node:path');const {tmpdir}=await import('node:os');const {spawnSync}=await import('node:child_process')
  const root=mkdtempSync(join(tmpdir(),'isma-windows-install-'))
  try{
    const scripts=join(root,'scripts');mkdirSync(scripts,{recursive:true});mkdirSync(join(root,'src'))
    cpSync('scripts/install-local.mjs',join(scripts,'install-local.mjs'));cpSync('scripts/npm-windows.mjs',join(scripts,'npm-windows.mjs'))
    const log=join(root,'ejecuciones.jsonl'),cli=join(root,'npm-cli.js'),preload=join(root,'preload.mjs')
    writeFileSync(cli,`require('node:fs').appendFileSync(${JSON.stringify(log)},JSON.stringify(process.argv.slice(2))+'\\n')`)
    writeFileSync(preload,"import 'node:path'; Object.defineProperty(process,'platform',{value:'win32'});\n")
    const result=spawnSync(process.execPath,['--import',preload,join(scripts,'install-local.mjs')],{encoding:'utf8',env:{...process.env,npm_execpath:cli},timeout:10000})
    assert.equal(result.status,0,result.stderr)
    const commands=readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line))
    assert.deepEqual(commands,[['exec','--','tsc','-p','tsconfig.isma.json'],['install','--global','--',root]])
  }finally{rmSync(root,{recursive:true,force:true})}
})
