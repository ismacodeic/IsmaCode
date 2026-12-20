import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, linkSync, symlinkSync, rmSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createProjectFileSystem } from '../src/ismacode/files.js'

test('SEC-R2-07 y SEC-R3-03: protege secretos, enlaces duros y controles', () => {
  const parent = mkdtempSync(path.join(os.tmpdir(), 'isma-files-security-'))
  const root = path.join(parent, 'project')
  mkdirSync(root)
  try {
    mkdirSync(path.join(root, '.git'))
    writeFileSync(path.join(root, '.git', 'config'), 'secret')
    writeFileSync(path.join(root, '.env.local'), 'secret')
    writeFileSync(path.join(root, 'normal.txt'), 'safe')
    writeFileSync(path.join(root, 'bad\nname'), 'sensitive')
    symlinkSync(path.join(root, '.env.local'), path.join(root, 'env-alias'))
    writeFileSync(path.join(parent, 'outside'), 'external')
    linkSync(path.join(parent, 'outside'), path.join(root, 'hardlink'))
    symlinkSync(path.join(root, '.git'), path.join(root, 'alias'), 'dir')
    const files = createProjectFileSystem(root)
    for (const name of ['.env.local', '.git/config', 'alias/config', 'env-alias', 'hardlink', 'bad\nname']) {
      assert.throws(() => files.readText(name), `read ${name}`)
      assert.throws(() => files.writeText(name, 'changed'), `write ${name}`)
    }
    for (const code of [...Array.from({ length: 0x20 }, (_, index) => index), 0x7f]) {
      const name = `control-${String.fromCharCode(code)}-name`
      assert.throws(() => files.readText(name), `read ASCII control U+${code.toString(16).padStart(2, '0')}`)
      assert.throws(() => files.writeText(name, 'changed'), `write ASCII control U+${code.toString(16).padStart(2, '0')}`)
    }
    assert.equal(readFileSync(path.join(parent, 'outside'), 'utf8'), 'external')
    assert.equal(files.readText('normal.txt'), 'safe')
    files.writeText('normal.txt', 'changed')
    assert.equal(files.readText('normal.txt'), 'changed')
  } finally { rmSync(parent, { recursive: true, force: true }) }
})

test('SEC-R3-03: escritura comprueba nlink en el descriptor tras lstat', async () => {
  if (process.platform !== 'linux') return
  const { spawnSync } = await import('node:child_process')
  const parent = mkdtempSync(path.join(os.tmpdir(), 'isma-write-hardlink-race-'))
  const root = path.join(parent, 'project')
  const victim = path.join(root, 'victim')
  const external = path.join(parent, 'external-link')
  mkdirSync(root)
  writeFileSync(victim, 'público')
  try {
    const moduleUrl = new URL('../src/ismacode/files.js', import.meta.url).href
    const script = `
      import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      const victim = ${JSON.stringify(victim)}, external = ${JSON.stringify(external)};
      const original = fs.openSync; let linked = false;
      fs.openSync = function(file, ...args) {
        if (!linked && String(file).includes('/proc/self/fd/') && String(file).endsWith('/victim')) {
          fs.linkSync(victim, external); linked = true;
        }
        return original.call(this, file, ...args);
      };
      syncBuiltinESMExports();
      const { createProjectFileSystem } = await import(${JSON.stringify(moduleUrl)});
      try { createProjectFileSystem(${JSON.stringify(root)}).writeText('victim', 'cambio'); process.exitCode = 1; }
      catch (error) {
        if (!linked || !/duro|hard/i.test(String(error))) process.exitCode = 2;
        if (fs.readFileSync(victim, 'utf8') !== 'público' || fs.readFileSync(external, 'utf8') !== 'público') process.exitCode = 3;
      }
    `
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 })
    assert.equal(run.status, 0, run.stderr)
  } finally { rmSync(parent, { recursive: true, force: true }) }
})

test('SEC-R3-01: PREFIX no inyecta shebang y no confunde entornos', async () => {
  const { isTermuxEnvironment, getTermuxPrefix, resolveShellShebang } = await import('../src/ismacode/termux.js')
  const fallback = '/data/data/com.termux/files/usr'
  assert.equal(isTermuxEnvironment({ PREFIX: '/tmp/test-com.termux' }, 'linux'), false)
  assert.equal(getTermuxPrefix({ PREFIX: '/usr/local' }), fallback)
  assert.equal(resolveShellShebang({ isTermux: true, env: { TERMUX_VERSION: '1', PREFIX: '/tmp/x\necho INJECTED' } }), `#!${fallback}/bin/bash`)
  assert.equal(getTermuxPrefix({ TERMUX_VERSION: '1', PREFIX: '/custom/termux' }), '/custom/termux')
})

test('SEC-R3-06: JSON limita cadenas, claves y tamaño acumulado', async () => {
  const { convertJsonValue } = await import('../src/ismacode/shared.js')
  assert.throws(() => convertJsonValue({ a: 'x'.repeat(500_001) }, 1), /límite/)
  assert.throws(() => convertJsonValue(Object.fromEntries(Array.from({ length: 10_001 }, (_, i) => [`k${i}`, i])), 1), /límite/)
  assert.throws(() => convertJsonValue(Array(30).fill('ñ'.repeat(200_000)), 1), /límite/)
  assert.deepEqual({ ...convertJsonValue({ a: 'hola' }, 1) as object }, { a: 'hola' })
})

test('SEC-R3-04: los instaladores preservan rutas literales con shell metacaracteres', async () => {
  const { cpSync } = await import('node:fs')
  const { spawnSync } = await import('node:child_process')
  const parent = mkdtempSync(path.join(os.tmpdir(), 'isma-install-test-'))
  const root = path.join(parent, "project-$USER-$(touch PWN)-it's")
  const prefix = path.join(parent, 'prefix')
  mkdirSync(path.join(root, 'scripts'), { recursive: true })
  mkdirSync(path.join(root, 'dist', 'src'), { recursive: true })
  mkdirSync(path.join(root, 'src'), { recursive: true })
  mkdirSync(path.join(prefix, 'bin'), { recursive: true })
  symlinkSync('/bin/sh', path.join(prefix, 'bin/sh'))
  try {
    cpSync(path.join(process.cwd(), 'scripts/install-local.mjs'), path.join(root, 'scripts/install-local.mjs'))
    cpSync(path.join(process.cwd(), 'scripts/npm-windows.mjs'), path.join(root, 'scripts/npm-windows.mjs'))
    cpSync(path.join(process.cwd(), 'scripts/install-termux.sh'), path.join(root, 'scripts/install-termux.sh'))
    writeFileSync(path.join(root, 'dist/src/cli.js'), 'console.log(JSON.stringify(process.argv.slice(2)))\n')
    const env = { ...process.env, TERMUX_VERSION: '1', PREFIX: prefix, USER: 'EXPANDED' }
    for (const [command, args] of [[process.execPath, [path.join(root, 'scripts/install-local.mjs')]], ['bash', [path.join(root, 'scripts/install-termux.sh')]]] as const) {
      const install = spawnSync(command, [...args], { cwd: parent, env, encoding: 'utf8' })
      assert.equal(install.status, 0, install.stderr)
      const run = spawnSync('sh', [path.join(prefix, 'bin/isma'), 'arg with spaces'], { cwd: parent, env, encoding: 'utf8' })
      assert.equal(run.status, 0, run.stderr)
      assert.deepEqual(JSON.parse(run.stdout), ['arg with spaces'])
      assert.throws(() => readFileSync(path.join(parent, 'PWN')))
    }
  } finally { rmSync(parent, { recursive: true, force: true }) }
})

test('SEC-R3-04: npm recibe la ruta del proyecto como argumento no-option literal', async () => {
  const { chmodSync, cpSync } = await import('node:fs')
  const { spawnSync } = await import('node:child_process')
  const parent=mkdtempSync(path.join(os.tmpdir(),'isma-npm-args-'))
  const root=path.join(parent,"project-$USER-$(touch PWN)-it's")
  const bin=path.join(parent,'bin'), log=path.join(parent,'args.json')
  mkdirSync(path.join(root,'scripts'),{recursive:true})
  mkdirSync(path.join(root,'dist','src'),{recursive:true})
  mkdirSync(path.join(root,'src'),{recursive:true})
  mkdirSync(bin)
  try {
    cpSync(path.join(process.cwd(),'scripts/install-local.mjs'),path.join(root,'scripts/install-local.mjs'))
    cpSync(path.join(process.cwd(),'scripts/npm-windows.mjs'),path.join(root,'scripts/npm-windows.mjs'))
    writeFileSync(path.join(root,'dist','src','cli.js'),'')
    const fakeNpm=path.join(bin,'npm')
    writeFileSync(fakeNpm,'#!/usr/bin/env node\nrequire(\'node:fs\').writeFileSync(process.env.ISMA_NPM_LOG,JSON.stringify(process.argv.slice(2)))\n')
    chmodSync(fakeNpm,0o755)
    const env:NodeJS.ProcessEnv={...process.env,PATH:`${bin}${path.delimiter}${process.env.PATH??''}`,ISMA_NPM_LOG:log}
    delete env.TERMUX_VERSION
    delete env.PREFIX
    const result=spawnSync(process.execPath,[path.join(root,'scripts','install-local.mjs')],{env,encoding:'utf8',timeout:5000})
    assert.equal(result.status,0,result.stderr)
    assert.deepEqual(JSON.parse(readFileSync(log,'utf8')),['install','--global','--',root])
    assert.throws(()=>readFileSync(path.join(parent,'PWN')))
  } finally { rmSync(parent,{recursive:true,force:true}) }
})

test('SEC-R3-05: registros de Studio se aíslan y las etiquetas se clonan', async () => {
  const { getRegistryPackage, listRegistryPackages, publishToRegistry } = await import('../src/ismacode/registry.js')
  const returned = publishToRegistry({ name: 'aislamiento-test', version: '1.0.0', source: 'Dime "aislado"', tags: ['original'] })
  returned.tags.push('contaminado')
  const copy = getRegistryPackage('aislamiento-test')!
  assert.deepEqual(copy.tags, ['original'])
  copy.tags.push('mutado')
  listRegistryPackages().find((p) => p.name === 'aislamiento-test')!.tags.push('mutado')
  assert.deepEqual(getRegistryPackage('aislamiento-test')!.tags, ['original'])
  const { startStudioServer } = await import('../src/ismacode/studio-server.js')
  const a = await startStudioServer({ host: '127.0.0.1', port: 0 })
  const b = await startStudioServer({ host: '127.0.0.1', port: 0 })
  try {
    const published = await fetch(`${a.url}/api/registry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'privado-test', version: '1.0.0', source: 'Dime "privado"' }) })
    assert.equal(published.status, 201)
    assert.equal((await fetch(`${a.url}/api/registry?nombre=privado-test`)).status, 200)
    assert.equal((await fetch(`${b.url}/api/registry?nombre=privado-test`)).status, 404)
    const run = async (url: string) => fetch(`${url}/api/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'Usa el paquete privado-test' }) })
    assert.equal((await run(a.url)).status, 200)
    assert.notEqual((await run(b.url)).status, 200)
  } finally { await Promise.all([a.close(), b.close()]) }
})

test('SEC-R3-08: registro valida entrada y versión y conserva etiquetas HTTP', async () => {
  const { publishToRegistry } = await import('../src/ismacode/registry.js')
  const base = { name: 'validacion-test', version: '1.0.0', source: 'Dime "ok"' }
  for (const entry of ['a\0.ic', 'C:\\evil.ic', '../evil.ic', 'a\n.ic'])
    assert.throws(() => publishToRegistry({ ...base, entry }))
  assert.throws(() => publishToRegistry({ ...base, version: '01.02.003' }))
  assert.deepEqual(publishToRegistry({ ...base, tags: [] }).tags, ['comunidad'])
  assert.deepEqual(publishToRegistry({ ...base, version: '1.0.1', tags: ['a', 'A', ' a ', 'b'] }).tags, ['a', 'b'])
  const { startStudioServer } = await import('../src/ismacode/studio-server.js')
  const server = await startStudioServer({ host: '127.0.0.1', port: 0 })
  try {
    const response = await fetch(`${server.url}/api/registry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...base, tags: ['UNO', 'uno', 'dos'] }) })
    assert.equal(response.status, 201)
    assert.deepEqual(((await response.json()) as { package: { tags: string[] } }).package.tags, ['uno', 'dos'])
  } finally { await server.close() }
})

test('SEC-R3-03: descriptor rechaza sustitución por enlace tras realpath', async () => {
  const { spawnSync } = await import('node:child_process')
  const parent = mkdtempSync(path.join(os.tmpdir(), 'isma-read-race-'))
  const root = path.join(parent, 'project')
  mkdirSync(root)
  try {
    writeFileSync(path.join(root, 'victim'), 'public')
    writeFileSync(path.join(parent, 'outside'), 'secret')
    const moduleUrl = new URL('../src/ismacode/files.js', import.meta.url).href
    const script = `
      import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      const root = ${JSON.stringify(root)}, victim = ${JSON.stringify(path.join(root, 'victim'))}, outside = ${JSON.stringify(path.join(parent, 'outside'))};
      const real = fs.realpathSync; let replaced = false;
      fs.realpathSync = function(p, ...args) { const result = real(p, ...args); if (p === victim && !replaced) { replaced = true; fs.unlinkSync(victim); fs.symlinkSync(outside, victim); } return result };
      syncBuiltinESMExports();
      const { createProjectFileSystem } = await import(${JSON.stringify(moduleUrl)});
      try { createProjectFileSystem(root).readText('victim'); process.exitCode = 1; } catch { if (!replaced) process.exitCode = 2; }
    `
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 })
    assert.equal(run.status, 0, run.stderr)
  } finally { rmSync(parent, { recursive: true, force: true }) }
})

test('SEC-R3-03: lectura limitada también si el archivo crece tras abrirlo', async () => {
  const { spawnSync } = await import('node:child_process')
  const root = mkdtempSync(path.join(os.tmpdir(), 'isma-read-growth-'))
  try {
    const file = path.join(root, 'datos')
    writeFileSync(file, 'a'.repeat(999_999))
    const moduleUrl = new URL('../src/ismacode/files.js', import.meta.url).href
    const script = `
      import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      const original = fs.fstatSync; let grew = false;
      fs.fstatSync = function(fd, ...args) { const stat = original(fd, ...args); if (!grew) { grew = true; fs.appendFileSync(${JSON.stringify(file)}, '1234'); } return stat };
      syncBuiltinESMExports();
      const { createProjectFileSystem } = await import(${JSON.stringify(moduleUrl)});
      try { createProjectFileSystem(${JSON.stringify(root)}).readText('datos'); process.exitCode = 1; } catch(e) { if (!grew || !/límite/.test(e.message)) process.exitCode = 2; }
    `
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 })
    assert.equal(run.status, 0, run.stderr)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('SEC-R3-03: lectura rechaza el cambio de un directorio padre por un enlace externo', async () => {
  if (process.platform !== 'linux') return
  const { spawnSync } = await import('node:child_process')
  const parent = mkdtempSync(path.join(os.tmpdir(), 'isma-parent-read-race-'))
  const root = path.join(parent, 'project'), sub = path.join(root, 'sub'), moved = path.join(root, 'sub-original')
  const outside = path.join(parent, 'outside')
  mkdirSync(sub, { recursive: true }); mkdirSync(outside)
  writeFileSync(path.join(sub, 'dato'), 'público'); writeFileSync(path.join(outside, 'dato'), 'secreto')
  try {
    const moduleUrl = new URL('../src/ismacode/files.js', import.meta.url).href
    const victim = path.join(sub, 'dato')
    const script = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
      const victim=${JSON.stringify(victim)},sub=${JSON.stringify(sub)},moved=${JSON.stringify(moved)},outside=${JSON.stringify(outside)};
      const original=fs.realpathSync;let swapped=false;fs.realpathSync=function(p,...args){const result=original(p,...args);if(p===victim&&!swapped){fs.renameSync(sub,moved);fs.symlinkSync(outside,sub,'dir');swapped=true}return result};syncBuiltinESMExports();
      const {createProjectFileSystem}=await import(${JSON.stringify(moduleUrl)});
      try{const value=createProjectFileSystem(${JSON.stringify(root)}).readText('sub/dato');if(value==='secreto')process.exitCode=1;else process.exitCode=2}catch{if(!swapped)process.exitCode=3}`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 0, result.stderr)
  } finally { rmSync(parent, { recursive: true, force: true }) }
})

test('SEC-R3-03: escritura queda anclada al directorio abierto aunque su ruta cambie', async () => {
  if (process.platform !== 'linux') return
  const { spawnSync } = await import('node:child_process')
  const parent = mkdtempSync(path.join(os.tmpdir(), 'isma-parent-write-race-'))
  const root = path.join(parent, 'project'), sub = path.join(root, 'sub'), moved = path.join(root, 'sub-original')
  const outside = path.join(parent, 'outside')
  mkdirSync(sub, { recursive: true }); mkdirSync(outside)
  writeFileSync(path.join(sub, 'dato'), 'original'); writeFileSync(path.join(outside, 'dato'), 'secreto')
  try {
    const moduleUrl = new URL('../src/ismacode/files.js', import.meta.url).href
    const script = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
      const sub=${JSON.stringify(sub)},moved=${JSON.stringify(moved)},outside=${JSON.stringify(outside)};
      const original=fs.renameSync;let swapped=false;fs.renameSync=function(from,to){if(!swapped&&String(from).includes('/proc/self/fd/')&&String(from).includes('.isma-')){original(sub,moved);fs.symlinkSync(outside,sub,'dir');swapped=true}return original(from,to)};syncBuiltinESMExports();
      const {createProjectFileSystem}=await import(${JSON.stringify(moduleUrl)});createProjectFileSystem(${JSON.stringify(root)}).writeText('sub/dato','cambio');
      if(!swapped||fs.readFileSync(${JSON.stringify(path.join(outside,'dato'))},'utf8')!=='secreto'||fs.readFileSync(${JSON.stringify(path.join(moved,'dato'))},'utf8')!=='cambio')process.exitCode=1;`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 0, result.stderr)
  } finally { rmSync(parent, { recursive: true, force: true }) }
})

test('SEC-05: publicar no envía entradas fuera del proyecto, enlaces ni archivos excesivos', async () => {
  const {publishRemotePackage}=await import('../src/ismacode/packages.js')
  const {mkdir,writeFile,symlink,link,rm,mkdtemp}=await import('node:fs/promises')
  const parent=await mkdtemp(path.join(os.tmpdir(),'isma-publish-safe-'))
  const root=path.join(parent,'proyecto')
  await mkdir(root)
  let calls=0
  const fetchImpl:typeof fetch=async (_url,options)=>{
    calls++
    const data=JSON.parse(String(options?.body)) as {source:string}
    return new Response(JSON.stringify({package:{name:'proyecto',version:'1.0.0',source:data.source}}),{status:201,headers:{'content-type':'application/json'}})
  }
  const saveManifest=(entry:string)=>writeFile(path.join(root,'isma.json'),JSON.stringify({name:'proyecto',version:'1.0.0',entry,dependencies:{}}))
  try {
    await writeFile(path.join(parent,'secreto.ic'),'Dime "secreto"')
    await symlink(path.join(parent,'secreto.ic'),path.join(root,'enlace.ic'))
    await link(path.join(parent,'secreto.ic'),path.join(root,'duro.ic'))
    await symlink(parent,path.join(root,'carpeta'),'dir')
    await mkdir(path.join(root,'.git'));await writeFile(path.join(root,'.git','secreto.ic'),'Dime "secreto"')
    await mkdir(path.join(root,'node_modules','paquete'),{recursive:true});await writeFile(path.join(root,'node_modules','paquete','secreto.ic'),'Dime "secreto"')
    await writeFile(path.join(root,'.env.local.ic'),'Dime "secreto"')
    await writeFile(path.join(root,'grande.ic'),'#'+'x'.repeat(50_001))
    for (const entry of ['../secreto.ic','enlace.ic','duro.ic','carpeta/secreto.ic','.git/secreto.ic','node_modules/paquete/secreto.ic','.env.local.ic','grande.ic']) {
      await saveManifest(entry)
      await assert.rejects(()=>publishRemotePackage(root,{registryUrl:'https://example.org/api/registry',fetchImpl}),entry)
      assert.equal(calls,0,entry)
    }
    await writeFile(path.join(root,'principal.ic'),'Dime "seguro"')
    await saveManifest('principal.ic')
    await publishRemotePackage(root,{registryUrl:'https://example.org/api/registry',fetchImpl})
    assert.equal(calls,1)
  } finally {await rm(parent,{recursive:true,force:true})}
})

test('SEC-05: publicar rechaza sustitución de entrada entre lstat y open', async () => {
  const {spawnSync}=await import('node:child_process')
  const {pathToFileURL}=await import('node:url')
  const dir=mkdtempSync(path.join(os.tmpdir(),'isma-publish-race-'))
  const root=path.join(dir,'project');mkdirSync(root)
  try {
    writeFileSync(path.join(root,'isma.json'),JSON.stringify({name:'project',version:'1.0.0',entry:'main.ic',dependencies:{}}))
    writeFileSync(path.join(root,'main.ic'),'Dime "seguro"')
    writeFileSync(path.join(dir,'externo.ic'),'Dime "secreto"')
    const url=pathToFileURL(path.resolve('dist/src/ismacode/packages.js')).href
    const script=`import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const victim=${JSON.stringify(path.join(root,'main.ic'))}, outside=${JSON.stringify(path.join(dir,'externo.ic'))};
      const original=fs.promises.open;fs.promises.open=async function(file,...args){if(file===victim) fs.renameSync(outside,victim); return original.call(this,file,...args)};syncBuiltinESMExports();
      const {publishRemotePackage}=await import(${JSON.stringify(url)});let sent=false;
      try {await publishRemotePackage(${JSON.stringify(root)},{registryUrl:'https://example.org',fetchImpl:async()=>{sent=true;throw Error('envío')}});process.exit(2)}
      catch(error){if(sent||!String(error).includes('seguro'))process.exit(3)}`
    const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:10000})
    assert.equal(result.status,0,result.stderr)
  } finally {rmSync(dir,{recursive:true,force:true})}
})

test('SEC-05: publicar no envía contenido externo si cambia una carpeta padre tras realpath',async()=>{
  if(process.platform!=='linux')return
  const {spawnSync}=await import('node:child_process')
  const root=mkdtempSync(path.join(os.tmpdir(),'isma-publish-parent-race-'))
  const project=path.join(root,'project'),sub=path.join(project,'sub'),moved=path.join(project,'sub-original'),outside=path.join(root,'outside')
  mkdirSync(sub,{recursive:true});mkdirSync(outside)
  try{
    const victim=path.join(sub,'main.ic'),secret=path.join(outside,'main.ic')
    writeFileSync(path.join(project,'isma.json'),JSON.stringify({name:'proyecto',version:'1.0.0',entry:'sub/main.ic',dependencies:{}}))
    writeFileSync(victim,'Dime "público"');writeFileSync(secret,'Dime "SECRETO"')
    const moduleUrl=new URL('../src/ismacode/packages.js',import.meta.url).href
    const script=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
      const victim=${JSON.stringify(victim)},sub=${JSON.stringify(sub)},moved=${JSON.stringify(moved)},outside=${JSON.stringify(outside)},secret=${JSON.stringify(secret)};let replaced=false,sent=false;
      const original=fs.promises.realpath;fs.promises.realpath=async function(p,...args){const result=await original.call(this,p,...args);if(p===victim&&!replaced){fs.renameSync(sub,moved);fs.symlinkSync(outside,sub,'dir');replaced=true}return result};syncBuiltinESMExports();
      const {publishRemotePackage}=await import(${JSON.stringify(moduleUrl)});
      try{await publishRemotePackage(${JSON.stringify(project)},{registryUrl:'https://example.org',fetchImpl:async()=>{sent=true;throw Error('envío')}});process.exitCode=1}
      catch(error){if(sent||!replaced||!String(error).includes('seguro')||await fs.promises.readFile(secret,'utf8')!=='Dime "SECRETO"')process.exitCode=2}`
    const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:5000})
    assert.equal(result.status,0,result.stderr)
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('PKG-05: respuestas JSON inválidas o null del registro producen errores legibles', async () => {
  const {searchRemotePackages,publishRemotePackage}=await import('../src/ismacode/packages.js')
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-response-'))
  try {
    await writeFile(path.join(root,'isma.json'),JSON.stringify({name:'proyecto',version:'1.0.0',entry:'main.ic',dependencies:{}}))
    await writeFile(path.join(root,'main.ic'),'Dime "ok"')
    for(const value of ['<html>error</html>','null','[]','42']) {
      const fetchImpl:typeof fetch=async()=>new Response(value,{status:200,headers:{'content-type':'application/json'}})
      for(const action of [()=>searchRemotePackages('',{registryUrl:'https://example.org',fetchImpl}),()=>publishRemotePackage(root,{registryUrl:'https://example.org',fetchImpl})])
        await assert.rejects(action,error=>error instanceof Error && error.name==='IsmaError' && !/TypeError|Cannot read/i.test(error.message),value)
    }
  } finally {await rm(root,{recursive:true,force:true})}
})

test('PKG-02: las consultas y descargas del registro tienen plazo, incluso durante el cuerpo', async () => {
  const {createServer}=await import('node:http')
  const {searchRemotePackages,installRemotePackage}=await import('../src/ismacode/packages.js')
  const {createProject}=await import('../src/ismacode/project.js')
  const {mkdtemp,rm}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-timeout-'))
  const project=await createProject('app',root)
  let stream=false
  const server=createServer((_req,res)=>{if(stream){res.writeHead(200,{'content-type':'application/json'});res.write('{"package":')}})
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const address=server.address();assert.ok(address&&typeof address==='object')
  const opts={registryUrl:`http://127.0.0.1:${address.port}/api/registry`,allowInsecureLocalhost:true,timeoutMs:75}
  try {
    await assert.rejects(()=>searchRemotePackages('',opts),/registro|tiempo/i)
    stream=true
    await assert.rejects(()=>installRemotePackage('ejemplo',project,opts),error=>error instanceof Error&&error.name==='IsmaError'&&/registro|tiempo/i.test(error.message))
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true})}
})

test('PKG-02: descarga remota limita el cuerpo aunque el registro no declare Content-Length', async () => {
  const {mkdtemp,readFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const path=await import('node:path')
  const {createProject}=await import('../src/ismacode/project.js')
  const {installRemotePackage}=await import('../src/ismacode/packages.js')
  const root=await mkdtemp(path.join(tmpdir(),'isma-response-limit-'))
  try {
    const project=await createProject('app',root)
    const fetchImpl:typeof fetch=async()=>{
      const body=new ReadableStream<Uint8Array>({start(controller){
        controller.enqueue(new Uint8Array(200_000))
        controller.enqueue(new Uint8Array(56_001))
        controller.close()
      }})
      const response=new Response(body,{status:200,headers:{'content-type':'application/json'}})
      assert.equal(response.headers.get('content-length'),null)
      return response
    }
    await assert.rejects(
      ()=>installRemotePackage('grande',project,{registryUrl:'https://example.org/api/registry',fetchImpl}),
      error=>error instanceof Error&&error.name==='IsmaError'&&/supera el límite seguro de bytes/i.test(error.message),
    )
    assert.deepEqual(JSON.parse(await readFile(path.join(project,'isma.json'),'utf8')).dependencies,{})
    await assert.rejects(()=>readFile(path.join(project,'.isma','paquetes','grande','isma.json')))
  } finally {await rm(root,{recursive:true,force:true})}
})

test('SEC-R2-08: isma.lock y resultados no guardan parámetros ni fragmentos privados del registro', async () => {
  const {installRemotePackage}=await import('../src/ismacode/packages.js')
  const {computeIntegrity}=await import('../src/ismacode/registry.js')
  const {createProject}=await import('../src/ismacode/project.js')
  const {mkdtemp,readFile,rm}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-registry-private-'))
  const seen:string[]=[]
  const source='Dime "ok"'
  const fetchImpl:typeof fetch=async url=>{seen.push(String(url));return new Response(JSON.stringify({package:{name:'prueba',version:'1.0.0',entry:'main.ic',source,integrity:computeIntegrity(source)}}),{status:200})}
  try {
    const first=await createProject('uno',root)
    const result=await installRemotePackage('prueba',first,{registryUrl:'https://example.org/api?token=secreto-uno#fragmento-secreto',fetchImpl})
    const lock=await readFile(path.join(first,'isma.lock'),'utf8')
    assert.match(seen[0],/token=secreto-uno/)
    assert.doesNotMatch(lock,/secreto|fragmento/);assert.doesNotMatch(result.registry,/secreto|fragmento/)
    const second=await createProject('dos',root)
    const direct=await installRemotePackage('https://example.org/api?nombre=prueba&access_key=secreto-dos#fragmento-secreto',second,{fetchImpl})
    assert.doesNotMatch(await readFile(path.join(second,'isma.lock'),'utf8'),/secreto|fragmento/)
    assert.doesNotMatch(direct.registry,/secreto|fragmento/)
  } finally {await rm(root,{recursive:true,force:true})}
})

test('SEC-R2-08: errores de URL no imprimen credenciales ni parámetros privados', async () => {
  const {searchRemotePackages}=await import('../src/ismacode/packages.js')
  for(const registryUrl of ['https://usuario:supersecreto@','no-es-url?token=supersecreto']) {
    await assert.rejects(()=>searchRemotePackages('',{registryUrl}),error=>error instanceof Error && !error.message.includes('supersecreto'))
  }
  const fetchImpl:typeof fetch=async url=>{throw Error(`falló ${String(url)}`)}
  await assert.rejects(()=>searchRemotePackages('',{registryUrl:'https://example.org/api?token=supersecreto',fetchImpl}),error=>error instanceof Error&&!error.message.includes('supersecreto'))
})

test('PKG-01: actualización atómica conserva los permisos de manifiesto y lock', async () => {
  if(process.platform==='win32')return
  const {mkdtemp,writeFile,chmod,stat,rm}=await import('node:fs/promises')
  const {createProject}=await import('../src/ismacode/project.js')
  const {installLocalPackage}=await import('../src/ismacode/packages.js')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-pack-mode-'))
  try {
    const project=await createProject('app',root);await createProject('modulo',root)
    const manifest=path.join(project,'isma.json'),lock=path.join(project,'isma.lock')
    await writeFile(lock,JSON.stringify({version:1,packages:{}}))
    await chmod(manifest,0o600);await chmod(lock,0o600)
    await installLocalPackage('../modulo',project)
    assert.equal((await stat(manifest)).mode & 0o777,0o600)
    assert.equal((await stat(lock)).mode & 0o777,0o600)
  } finally {await rm(root,{recursive:true,force:true})}
})

test('PKG-01/PKG-02: instalación local y remota revierten juntas carpeta, manifiesto y lock si falla el commit',async()=>{
  const {spawnSync}=await import('node:child_process')
  const {createProject}=await import('../src/ismacode/project.js')
  const {installLocalPackage}=await import('../src/ismacode/packages.js')
  const {mkdtemp,readFile,writeFile,readdir,rm}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-install-rollback-'))
  try{
    const project=await createProject('app',root),source=await createProject('utilidad',root)
    await installLocalPackage('../utilidad',project)
    const manifestPath=path.join(project,'isma.json'),lockPath=path.join(project,'isma.lock')
    const beforeManifest=await readFile(manifestPath,'utf8'),beforeLock=await readFile(lockPath,'utf8')
    const installed=path.join(project,'.isma','paquetes','utilidad','principal.ic')
    const beforeSource=await readFile(installed,'utf8')
    await writeFile(path.join(source,'principal.ic'),'Dime "cambio local"')
    const moduleUrl=new URL('../src/ismacode/packages.js',import.meta.url).href
    const remoteSource='Dime "cambio remoto"'
    const script=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
      const original=fs.promises.rename,lock=${JSON.stringify(lockPath)};let failures=2;
      fs.promises.rename=async function(from,to){if(to===lock&&String(from).endsWith('.tmp')&&failures>0){failures--;throw Error('fallo controlado')}return original.call(this,from,to)};syncBuiltinESMExports();
      const {installLocalPackage,installRemotePackage}=await import(${JSON.stringify(moduleUrl)});
      let sourceFailed=false;try{await installLocalPackage('../utilidad',${JSON.stringify(project)})}catch(e){sourceFailed=String(e).includes('fallo controlado')}
      const sourceAfter=await fs.promises.readFile(${JSON.stringify(installed)},'utf8');
      const remote=${JSON.stringify(remoteSource)},integrity='sha256-'+(await import('node:crypto')).createHash('sha256').update(remote,'utf8').digest('hex');
      const fetchImpl=async()=>new Response(JSON.stringify({package:{name:'remoto',version:'1.0.0',entry:'main.ic',source:remote,integrity}}));
      let remoteFailed=false;try{await installRemotePackage('remoto@1.0.0',${JSON.stringify(project)},{registryUrl:'https://example.org/api',fetchImpl})}catch(e){remoteFailed=String(e).includes('fallo controlado')}
      if(!sourceFailed||!remoteFailed||failures!==0||sourceAfter!==${JSON.stringify(beforeSource)})process.exitCode=1;`
    const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:10000})
    assert.equal(result.status,0,result.stderr)
    assert.equal(await readFile(manifestPath,'utf8'),beforeManifest)
    assert.equal(await readFile(lockPath,'utf8'),beforeLock)
    assert.equal(await readFile(installed,'utf8'),beforeSource)
    await assert.rejects(()=>readFile(path.join(project,'.isma','paquetes','remoto','main.ic')))
    assert.deepEqual((await readdir(path.join(project,'.isma','paquetes'))).sort(),['utilidad'])
    assert.deepEqual((await readdir(project)).filter(name=>name.includes('.isma-')).sort(),[])
  }finally{await rm(root,{recursive:true,force:true})}
})

test('PKG-01/PKG-02: instalaciones simultáneas conservan todas las dependencias del proyecto',async()=>{
  const {createProject}=await import('../src/ismacode/project.js')
  const {installLocalPackage}=await import('../src/ismacode/packages.js')
  const {mkdtemp,readFile,rm}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-install-concurrent-'))
  try{
    const project=await createProject('app',root)
    await createProject('uno',root);await createProject('dos',root)
    await Promise.all([installLocalPackage('../uno',project),installLocalPackage('../dos',project)])
    const manifest=JSON.parse(await readFile(path.join(project,'isma.json'),'utf8')) as {dependencies:Record<string,string>}
    const lock=JSON.parse(await readFile(path.join(project,'isma.lock'),'utf8')) as {packages:Record<string,unknown>}
    assert.deepEqual(Object.keys(manifest.dependencies).sort(),['dos','uno'])
    assert.deepEqual(Object.keys(lock.packages).sort(),['dos','uno'])
  }finally{await rm(root,{recursive:true,force:true})}
})

test('PKG-01: la copia local excluye credenciales y limita los archivos costosos',async()=>{
  const {createProject}=await import('../src/ismacode/project.js')
  const {installLocalPackage}=await import('../src/ismacode/packages.js')
  const {mkdtemp,mkdir,writeFile,truncate,readFile,rm}=await import('node:fs/promises')
  const root=await mkdtemp(path.join(os.tmpdir(),'isma-local-package-limits-'))
  try{
    const project=await createProject('app',root),source=await createProject('utilidad',root)
    await writeFile(path.join(source,'.env.local'),'secreto')
    await writeFile(path.join(source,'.npmrc'),'//registry.example/:_authToken=secreto')
    await mkdir(path.join(source,'datos'))
    await writeFile(path.join(source,'datos','normal.txt'),'datos')
    await installLocalPackage('../utilidad',project)
    const destination=path.join(project,'.isma','paquetes','utilidad')
    await assert.rejects(()=>readFile(path.join(destination,'.env.local')))
    await assert.rejects(()=>readFile(path.join(destination,'.npmrc')))
    assert.equal(await readFile(path.join(destination,'datos','normal.txt'),'utf8'),'datos')
    await writeFile(path.join(source,'grande.bin'),'')
    await truncate(path.join(source,'grande.bin'),16_000_001)
    await assert.rejects(()=>installLocalPackage('../utilidad',project),/límite seguro/i)
    assert.equal(await readFile(path.join(destination,'principal.ic'),'utf8'),'Dime Hola desde IsmaCode\n')
  }finally{await rm(root,{recursive:true,force:true})}
})

test('CLI-R3-01: rutas de escritura en directorios ausentes dan un error Isma legible', async()=>{
  const {IsmaError}=await import('../src/ismacode/errors.js')
  const root=mkdtempSync(path.join(os.tmpdir(),'isma-file-missing-'))
  try{
    const files=createProjectFileSystem(root)
    assert.throws(()=>files.writeText('noexiste/a.txt','hola'),(error:unknown)=>error instanceof IsmaError && /carpeta|directorio/i.test(error.message))
    assert.throws(()=>files.writeText('../fuera.txt','hola'),/carpeta|ruta/i)
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('SEC-06: entrada de paquete rechaza el symlink del manifiesto que apunta fuera del proyecto',async()=>{
  const {loadProgramFile}=await import('../src/ismacode/modules.js')
  const root=mkdtempSync(path.join(os.tmpdir(),'isma-module-symlink-'))
  try{
    const project=path.join(root,'proyecto'),pkg=path.join(project,'.isma','paquetes','demo')
    mkdirSync(pkg,{recursive:true})
    writeFileSync(path.join(project,'isma.json'),'{}')
    writeFileSync(path.join(pkg,'isma.json'),JSON.stringify({name:'demo',version:'1.0.0',entry:'link.ic'}))
    writeFileSync(path.join(root,'secreto.ic'),'Dime "FUERA"')
    symlinkSync(path.relative(pkg,path.join(root,'secreto.ic')),path.join(pkg,'link.ic'))
    writeFileSync(path.join(project,'main.ic'),'Usa el paquete demo')
    await assert.rejects(()=>loadProgramFile(path.join(project,'main.ic')),/enlace|carpeta|seguro/i)
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('SEC-06: entrada de paquete no sigue un enlace sustituido tras realpath',async()=>{
  if(process.platform==='win32')return
  const {spawnSync}=await import('node:child_process')
  const root=mkdtempSync(path.join(os.tmpdir(),'isma-module-race-'))
  try{
    const pkg=path.join(root,'.isma','paquetes','demo');mkdirSync(pkg,{recursive:true})
    const entry=path.join(pkg,'main.ic'),outside=path.join(root,'privado.ic'),main=path.join(root,'main.ic')
    writeFileSync(path.join(root,'isma.json'),'{}');writeFileSync(path.join(pkg,'isma.json'),JSON.stringify({name:'demo',version:'1.0.0',entry:'main.ic'}))
    writeFileSync(entry,'Dime "correcto"');writeFileSync(outside,'Dime "FUERA"');writeFileSync(main,'Usa el paquete demo')
    const moduleUrl=new URL('../src/ismacode/modules.js',import.meta.url).href
    const script=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const original=fs.promises.realpath;let replaced=false;fs.promises.realpath=async function(p,...args){const r=await original(p,...args);if(p===${JSON.stringify(entry)}&&!replaced){replaced=true;fs.unlinkSync(p);fs.symlinkSync(${JSON.stringify(outside)},p)}return r};syncBuiltinESMExports();const {loadProgramFile}=await import(${JSON.stringify(moduleUrl)});try{const out=await loadProgramFile(${JSON.stringify(main)});console.error('contenido inesperado:',out);process.exitCode=1}catch{if(!replaced)process.exitCode=2}`
    const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:5000})
    assert.equal(result.status,0,result.stderr)
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('SEC-06: importar rechaza el cambio de una carpeta de paquete por enlace externo',async()=>{
  if(process.platform!=='linux')return
  const {spawnSync}=await import('node:child_process')
  const root=mkdtempSync(path.join(os.tmpdir(),'isma-module-parent-race-'))
  try{
    const project=path.join(root,'project'),pkg=path.join(project,'.isma','paquetes','demo'),moved=path.join(project,'.isma','paquetes','demo-original')
    const outside=path.join(root,'outside'),entry=path.join(pkg,'main.ic'),main=path.join(project,'main.ic')
    mkdirSync(pkg,{recursive:true});mkdirSync(outside)
    writeFileSync(path.join(project,'isma.json'),'{}');writeFileSync(path.join(pkg,'isma.json'),JSON.stringify({name:'demo',version:'1.0.0',entry:'main.ic'}))
    writeFileSync(entry,'Dime "correcto"');writeFileSync(path.join(outside,'main.ic'),'Dime "SECRETO"');writeFileSync(main,'Usa el paquete demo')
    const moduleUrl=new URL('../src/ismacode/modules.js',import.meta.url).href
    const script=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
      const pkg=${JSON.stringify(pkg)},moved=${JSON.stringify(moved)},outside=${JSON.stringify(outside)},entry=${JSON.stringify(entry)};let replaced=false;
      const original=fs.promises.realpath;fs.promises.realpath=async function(p,...args){const result=await original.call(this,p,...args);if(p===entry&&!replaced){fs.renameSync(pkg,moved);fs.symlinkSync(outside,pkg,'dir');replaced=true}return result};syncBuiltinESMExports();
      const {loadProgramFile}=await import(${JSON.stringify(moduleUrl)});
      try{const output=await loadProgramFile(${JSON.stringify(main)});if(output.includes('SECRETO'))process.exitCode=1;else process.exitCode=2}catch{if(!replaced||await fs.promises.readFile(${JSON.stringify(path.join(outside,'main.ic'))},'utf8')!=='Dime "SECRETO"')process.exitCode=3}`
    const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:5000})
    assert.equal(result.status,0,result.stderr)
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('SEC-06: importación no lee una entrada enlazada por hardlink a archivo externo',async()=>{
  const {loadProgramFile}=await import('../src/ismacode/modules.js')
  const {link,rm}=await import('node:fs/promises')
  const root=mkdtempSync(path.join(os.tmpdir(),'isma-module-hardlink-'))
  try{
    const project=path.join(root,'proyecto'),pkg=path.join(project,'.isma','paquetes','demo');mkdirSync(pkg,{recursive:true})
    writeFileSync(path.join(project,'isma.json'),'{}');writeFileSync(path.join(pkg,'isma.json'),JSON.stringify({name:'demo',version:'1.0.0',entry:'main.ic'}))
    writeFileSync(path.join(root,'fuera.ic'),'Dime "privado"');await link(path.join(root,'fuera.ic'),path.join(pkg,'main.ic'))
    writeFileSync(path.join(project,'main.ic'),'Usa el paquete demo')
    await assert.rejects(()=>loadProgramFile(path.join(project,'main.ic')),/enlace|segur|permitid/i)
  }finally{await rm(root,{recursive:true,force:true})}
})

test('PKG-01: copia local rechaza archivos enlazados a rutas fuera del paquete',async()=>{
  const {createProject}=await import('../src/ismacode/project.js');const {installLocalPackage}=await import('../src/ismacode/packages.js')
  const {link,readFile,rm}=await import('node:fs/promises')
  const root=mkdtempSync(path.join(os.tmpdir(),'isma-package-hardlink-'))
  try{
    const project=await createProject('app',root),source=await createProject('utilidad',root)
    const external=path.join(root,'fuera.ic');writeFileSync(external,'Dime "privado"');await link(external,path.join(source,'externo.ic'))
    await assert.rejects(()=>installLocalPackage('../utilidad',project),/enlace/i)
    await assert.rejects(()=>readFile(path.join(project,'.isma','paquetes','utilidad','externo.ic')))
  }finally{await rm(root,{recursive:true,force:true})}
})

test('SEC-06: importar archivo FIFO no bloquea al abrirlo',async()=>{
  if(process.platform==='win32')return
  const {spawnSync}=await import('node:child_process')
  const root=mkdtempSync(path.join(os.tmpdir(),'isma-pipe-'))
  try{
    const source=path.join(root,'entrada.ic')
    const mk=spawnSync('mkfifo',[source],{encoding:'utf8'});assert.equal(mk.status,0,mk.stderr)
    const url=new URL('../src/ismacode/modules.js',import.meta.url).href
    const script=`import {loadProgramFile} from ${JSON.stringify(url)};try{await loadProgramFile(${JSON.stringify(source)});process.exitCode=1}catch{}`
    const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:1500})
    assert.equal(result.error,undefined,result.error?.message)
    assert.equal(result.status,0,result.stderr)
  }finally{rmSync(root,{recursive:true,force:true})}
})
