import assert from 'node:assert/strict'
import test from 'node:test'
import { computeIntegrity, createRegistryStore } from '../src/ismacode/registry.js'
import { executeProgram, parseProgram } from '../src/ismacode/interpreter.js'
import { startStudioServer } from '../src/ismacode/studio-server.js'

test('PKG-R2-03: búsqueda del registro ignora tildes y mayúsculas, sin confundir eñe', () => {
  const registry=createRegistryStore()
  for (const query of ['validación','VALIDACION','Validación'])
    assert.ok(registry.list(query).some(pkg=>pkg.name==='validadores'),query)
  assert.ok(registry.list('juegos').some(pkg=>pkg.name==='juegos-base'))
  assert.deepEqual(registry.list('vañidacion'),[])
})

test('PKG-R2-03: rangos oficiales cubren decimales y valores grandes y rechazan negativos', () => {
  const registry=createRegistryStore()
  for (const [value, expected] of [[0,'Aprendiz'],[99.5,'Aprendiz'],[100,'Veterano'],[199.5,'Veterano'],[200,'Leyenda'],[10001,'Leyenda']] as const) {
    const program=parseProgram(registry.expand(`Usa el paquete juegos-base\nHaz juegos-base.mostrar_rango con ${value}`))
    assert.deepEqual(executeProgram(program,{engine:'interpreter'}).output,[`Rango: ${expected}`],String(value))
  }
  const invalid=parseProgram(registry.expand('Usa el paquete juegos-base\nHaz juegos-base.mostrar_rango con -5'))
  assert.throws(()=>executeProgram(invalid,{engine:'interpreter'}),/puntos|negativ/i)
})

test('PKG-04: los paquetes publicados aíslan tareas y cualifican sus llamadas internas', () => {
  const registry = createRegistryStore()
  const newline = String.fromCharCode(10)
  for (const [name, adjustment] of [['calculos-a', 1], ['calculos-b', 100]] as const) {
    const source = [
      'Para calculo rapido con x:  ',
      `  Devuelve x más ${adjustment}`,
      'Fin',
      'Para obtener con x: ',
      '  Devuelve el resultado de cálculo rápido con x',
      'Fin',
    ].join(newline)
    registry.publish({ name, version: '1.0.0', source })
  }

  const expanded = registry.expand([
    'Para helper con x:',
    '  Devuelve x por 1000',
    'Fin',
    'Usa el paquete calculos-a',
    'Usa el paquete calculos-b',
    'a es el resultado de calculos-a.obtener con 3',
    'b es el resultado de calculos-b.obtener con 3',
    'c es el resultado de helper con 3',
    'Dime "{a}, {b}, {c}"',
  ].join(newline))
  assert.ok(expanded.includes('Para calculos-a.calculo rapido con x'))
  assert.ok(expanded.includes('el resultado de calculos-a.calculo rapido con x'))
  assert.ok(expanded.includes('Para calculos-b.calculo rapido con x'))
  assert.deepEqual(executeProgram(parseProgram(expanded), { engine: 'interpreter' }).output, ['4, 103, 3000'])
})

test('PKG-R2-03: búsqueda HTTP de Studio también acepta tildes', async () => {
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  try {
    const response=await fetch(`${server.url}/api/registry?q=validaci%C3%B3n`)
    assert.equal(response.status,200)
    const text=await response.text()
    assert.match(text,/validadores/)
  } finally {await server.close()}
})

test('SEC-04: registro no permite sobrescribir paquetes oficiales por API ni HTTP', async () => {
  const registry=createRegistryStore()
  const original=registry.get('matematicas')!
  assert.throws(()=>registry.publish({name:'matematicas',version:'9.9.9',source:'Dime "intruso"'}),/oficial|protegido/i)
  assert.equal(registry.get('matematicas')?.integrity,original.integrity)
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  try {
    const response=await fetch(`${server.url}/api/registry`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'matematicas',version:'9.9.9',source:'Dime "intruso"'})})
    assert.equal(response.status,400)
    const data=await (await fetch(`${server.url}/api/registry?nombre=matematicas`)).json() as {package:{integrity:string}}
    assert.equal(data.package.integrity,original.integrity)
  } finally {await server.close()}
})

test('PKG-R2-03: corregir juegos-base conserva disponible la versión e integridad originales', () => {
  const registry=createRegistryStore()
  assert.equal(registry.get('juegos-base')?.version,'1.0.1')
  assert.equal(registry.get('juegos-base','1.0.0')?.integrity,'sha256-53c88d1ce1cb8de3a78cb684192344331d812012c112b46511ef098945ef4147')
  assert.notEqual(registry.get('juegos-base')?.integrity,registry.get('juegos-base','1.0.0')?.integrity)
})

test('PKG-R2-03: instalación real por HTTP conserva las dos versiones oficiales', async () => {
  const {mkdtemp,readFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const path=await import('node:path')
  const {createProject}=await import('../src/ismacode/project.js')
  const {installRemotePackage}=await import('../src/ismacode/packages.js')
  const dir=await mkdtemp(path.join(tmpdir(),'isma-registry-versions-'))
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  try {
    for (const version of ['1.0.0','1.0.1']) {
      const project=await createProject(`prueba-${version.replaceAll('.','-')}`,dir)
      const result=await installRemotePackage(`juegos-base@${version}`,project,{registryUrl:`${server.url}/api/registry`,allowInsecureLocalhost:true})
      assert.equal(result.version,version)
      assert.match(await readFile(path.join(project,'.isma','paquetes','juegos-base','principal.ic'),'utf8'),new RegExp(`juegos-base ${version.replaceAll('.','\\.')}`))
    }
  } finally {await server.close();await rm(dir,{recursive:true,force:true})}
})

test('SEC-04/PKG-03: versiones comunitarias son inmutables, recuperables y ordenadas por semver', async () => {
  const r=createRegistryStore()
  const one=r.publish({name:'historia',version:'1.0.0',source:'Dime "uno"'})
  const ten=r.publish({name:'historia',version:'1.10.0',source:'Dime "diez"'})
  r.publish({name:'historia',version:'1.2.0',source:'Dime "dos"'})
  assert.equal(r.get('historia','1.0.0')?.integrity,one.integrity)
  assert.equal(r.get('historia')?.integrity,ten.integrity)
  assert.throws(()=>r.publish({name:'historia',version:'1.0.0',source:'Dime "alterado"'}),/versión|publicad|existe/i)
  assert.equal(r.get('historia','1.0.0')?.source,'Dime "uno"')
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  try {
    for(const v of ['1.0.0','2.0.0']) {
      const res=await fetch(server.url+'/api/registry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'historia',version:v,source:`Dime "${v}"`})})
      assert.equal(res.status,201)
    }
    const old=await fetch(server.url+'/api/registry?nombre=historia&version=1.0.0')
    assert.equal(old.status,200)
    assert.match(JSON.stringify(await old.json()),/1\.0\.0/)
  } finally {await server.close()}
})

test('PKG-03: cuotas cuentan todas las versiones y no solo la última', () => {
  const r=createRegistryStore()
  const source='#'+ 'x'.repeat(49_998)
  let accepted=0
  for(let i=0;i<90;i++) {
    try {r.publish({name:'cuota-versiones',version:`1.0.${i}`,source});accepted++}
    catch(error) {assert.match(String(error),/límite seguro de almacenamiento/i);break}
  }
  assert.ok(accepted>=70 && accepted<90,`versiones aceptadas: ${accepted}`)
  assert.ok(r.get('cuota-versiones','1.0.0'))
})

test('PKG-03: nombres con dos puntos consecutivos no son traversal', () => {
  const r=createRegistryStore()
  assert.equal(r.publish({name:'puntos',version:'1.0.0',source:'Dime 1',entry:'src/v1..2.ic'}).entry,'src/v1..2.ic')
  for (const entry of ['../x.ic','src/../x.ic','/x.ic','src\\..\\x.ic'])
    assert.throws(()=>r.publish({name:'malo',version:'1.0.0',source:'Dime 1',entry}),/entrada/i,entry)
})

test('PKG-03: una entrada v1..2.ic puede publicarse e instalarse realmente', async () => {
  const {mkdtemp,readFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const path=await import('node:path')
  const {createProject}=await import('../src/ismacode/project.js')
  const {installRemotePackage}=await import('../src/ismacode/packages.js')
  const dir=await mkdtemp(path.join(tmpdir(),'isma-entry-dots-'))
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  try {
    const project=await createProject('app',dir)
    const res=await fetch(server.url+'/api/registry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'puntos',version:'1.0.0',entry:'src/v1..2.ic',source:'Dime "instalado"'})})
    assert.equal(res.status,201)
    await installRemotePackage('puntos',project,{registryUrl:server.url+'/api/registry',allowInsecureLocalhost:true})
    assert.match(await readFile(path.join(project,'.isma','paquetes','puntos','src','v1..2.ic'),'utf8'),/instalado/)
  } finally {await server.close();await rm(dir,{recursive:true,force:true})}
})

test('PKG-03: las dependencias publicadas quedan fijadas y ligadas a la integridad', () => {
  const registry=createRegistryStore()
  registry.publish({name:'helper',version:'1.2.3',source:'Dime "helper"'})
  const pkg=registry.publish({name:'paquete-raiz',version:'1.0.0',source:'Dime "raíz"',dependencies:{helper:'registry:1.2.3'}})
  assert.deepEqual(pkg.dependencies,{helper:'1.2.3'})
  assert.equal(pkg.integrity,computeIntegrity(pkg.source,{helper:'1.2.3'}))
  const expanded=registry.expand('Usa el paquete paquete-raiz')
  assert.match(expanded,/Dime "helper"/)
  assert.match(expanded,/Dime "raíz"/)
  assert.throws(()=>registry.publish({name:'version-ausente',version:'1.0.0',source:'Dime "x"',dependencies:{helper:'1.2.4'}}),/no encuentro|registro/i)
  const copy=registry.get('paquete-raiz')!
  copy.dependencies!.helper='9.9.9'
  assert.deepEqual(registry.get('paquete-raiz')!.dependencies,{helper:'1.2.3'})
  for (const [name,dependencies] of [
    ['latest','latest'],['rango','^1.0.0'],['local','local:../helper'],
  ] as const)
    assert.throws(()=>registry.publish({name:`dependencia-${name}`,version:'1.0.0',source:'Dime "x"',dependencies:{helper:dependencies}}),/dependencia|versión/i)
})

test('PKG-03: la expansión del registro deduplica dependencias fijadas y rechaza conflictos', () => {
  const registry=createRegistryStore()
  registry.publish({name:'shared',version:'1.0.0',source:'Dime "compartida"'})
  registry.publish({name:'shared',version:'2.0.0',source:'Dime "compartida v2"'})
  registry.publish({name:'left',version:'1.0.0',source:'Dime "izquierda"',dependencies:{shared:'1.0.0'}})
  registry.publish({name:'right',version:'1.0.0',source:'Dime "derecha"',dependencies:{shared:'1.0.0'}})
  const root=registry.publish({name:'raiz-dag',version:'1.0.0',source:'Dime "raíz"',dependencies:{left:'1.0.0',right:'1.0.0'}})
  const expanded=registry.expand(`Usa el paquete ${root.name}`)
  assert.equal((expanded.match(/Dime "compartida"/g)??[]).length,1)
  assert.ok(expanded.indexOf('Dime "compartida"')<expanded.indexOf('Dime "izquierda"'))
  registry.publish({name:'right-v2',version:'1.0.0',source:'Dime "derecha"',dependencies:{shared:'2.0.0'}})
  assert.throws(()=>registry.publish({name:'raiz-conflictiva',version:'1.0.0',source:'Dime "raíz"',dependencies:{left:'1.0.0','right-v2':'1.0.0'}}),/dos versiones/i)
})

test('PKG-03: instalar fija dependencias transitivas en disco y el lockfile', async () => {
  const {mkdtemp,readFile,writeFile,rm}=await import('node:fs/promises')
  const path=await import('node:path')
  const {createProject}=await import('../src/ismacode/project.js')
  const {installRemotePackage,publishRemotePackage}=await import('../src/ismacode/packages.js')
  const {loadProgramFile}=await import('../src/ismacode/modules.js')
  const {executeProgram,parseProgram}=await import('../src/ismacode/interpreter.js')
  const dir=await mkdtemp(path.join((await import('node:os')).tmpdir(),'isma-dependencies-'))
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  const options={registryUrl:`${server.url}/api/registry`,allowInsecureLocalhost:true}
  try {
    const base=await createProject('base',dir)
    await writeFile(path.join(base,'principal.ic'),'Para saludar con nombre:\n  Dime "Hola, {nombre}"\nFin\n')
    await publishRemotePackage(base,options)

    const app=await createProject('app',dir)
    await writeFile(path.join(app,'isma.json'),JSON.stringify({name:'app',version:'1.0.0',entry:'principal.ic',dependencies:{base:'registry:0.1.0'}},null,2))
    await writeFile(path.join(app,'principal.ic'),'Haz base.saludar con "Isma"\n')
    await publishRemotePackage(app,options)

    const consumer=await createProject('consumer',dir)
    await writeFile(path.join(consumer,'principal.ic'),'Usa el paquete app\n')
    const installed=await installRemotePackage('app',consumer,options)
    assert.equal(installed.version,'1.0.0')
    const manifest=JSON.parse(await readFile(path.join(consumer,'isma.json'),'utf8')) as {dependencies:Record<string,string>}
    assert.deepEqual(manifest.dependencies,{app:'registry:1.0.0'})
    const lock=JSON.parse(await readFile(path.join(consumer,'isma.lock'),'utf8')) as {packages:Record<string,{version:string;integrity:string}>}
    assert.deepEqual(Object.keys(lock.packages).sort(),['app','base'])
    assert.equal(lock.packages.base.version,'0.1.0')
    assert.equal((await readFile(path.join(consumer,'.isma','paquetes','app','isma.json'),'utf8')).includes('registry:0.1.0'),true)
    const expanded=await loadProgramFile(path.join(consumer,'principal.ic'))
    assert.match(expanded,/Para base\.saludar con nombre/)
    assert.deepEqual(executeProgram(parseProgram(expanded),{engine:'interpreter'}).output,['Hola, Isma'])

    await writeFile(path.join(app,'isma.json'),JSON.stringify({name:'app',version:'1.1.0',entry:'principal.ic',dependencies:{base:'registry:0.1.0'}},null,2))
    await publishRemotePackage(app,options)
    const pinned=await installRemotePackage('app',consumer,options)
    assert.equal(pinned.version,'1.0.0')
    const pinnedLock=JSON.parse(await readFile(path.join(consumer,'isma.lock'),'utf8')) as {packages:Record<string,{version:string}>}
    assert.equal(pinnedLock.packages.app.version,'1.0.0')
  } finally {await server.close();await rm(dir,{recursive:true,force:true})}
})

test('PKG-03: la expansión comprueba versiones aunque una dependencia ya esté incluida', async () => {
  const {mkdtemp,mkdir,readFile,writeFile,rm}=await import('node:fs/promises')
  const path=await import('node:path')
  const {tmpdir}=await import('node:os')
  const {createProject}=await import('../src/ismacode/project.js')
  const {loadProgramFile}=await import('../src/ismacode/modules.js')
  const root=await mkdtemp(path.join(tmpdir(),'isma-installed-dependency-versions-'))
  try {
    const project=await createProject('consumer',root)
    const packages=path.join(project,'.isma','paquetes')
    const define=async(name:string,version:string,source:string,dependencies:Record<string,string>={})=>{
      const directory=path.join(packages,name)
      await mkdir(directory,{recursive:true})
      await writeFile(path.join(directory,'isma.json'),JSON.stringify({name,version,entry:'main.ic',dependencies},null,2))
      await writeFile(path.join(directory,'main.ic'),source)
    }
    await define('base','1.0.0','Dime "compartida"')
    await define('primera','1.0.0','Usa el paquete base',{base:'registry:1.0.0'})
    await define('segunda','1.0.0','Usa el paquete base',{base:'registry:2.0.0'})
    const main=path.join(project,'principal.ic')
    await writeFile(main,'Usa el paquete primera')
    assert.equal((await loadProgramFile(main)).trim(),'Dime "compartida"')
    await writeFile(main,'Usa el paquete primera\nUsa el paquete segunda')
    await assert.rejects(()=>loadProgramFile(main),/dos versiones.*base|base.*dos versiones/i)
    await define('segunda','1.0.0','Usa el paquete base',{base:'registry:1.0.0'})
    assert.equal((await loadProgramFile(main)).trim(),'Dime "compartida"')
    await writeFile(path.join(packages,'primera','isma.json'),JSON.stringify({name:'primera',version:'1.0.0',entry:'main.ic',dependencies:{base:'registry:2.0.0'}},null,2))
    await assert.rejects(()=>loadProgramFile(path.join(project,'principal.ic')),/requiere 2\.0\.0.*instalada 1\.0\.0/i)
    assert.match(await readFile(main,'utf8'),/segunda/)
  } finally {await rm(root,{recursive:true,force:true})}
})

test('PKG-01/02/03: el rollback de una dependencia revierte todo el árbol', async () => {
  const {mkdtemp,readFile,readdir,rm}=await import('node:fs/promises')
  const path=await import('node:path')
  const {tmpdir}=await import('node:os')
  const {spawnSync}=await import('node:child_process')
  const {createProject}=await import('../src/ismacode/project.js')
  const root=await mkdtemp(path.join(tmpdir(),'isma-dependency-rollback-'))
  const project=await createProject('app',root)
  const manifest=path.join(project,'isma.json'),lock=path.join(project,'isma.lock')
  const beforeManifest=await readFile(manifest,'utf8')
  const helperSource='Dime "helper"',appSource='Dime "app"'
  const packages={
    helper:{name:'helper',version:'1.0.0',entry:'main.ic',source:helperSource,dependencies:{},integrity:computeIntegrity(helperSource)},
    app:{name:'app',version:'1.0.0',entry:'main.ic',source:appSource,dependencies:{helper:'1.0.0'},integrity:computeIntegrity(appSource,{helper:'1.0.0'})},
  }
  try {
    const packagesUrl=new URL('../src/ismacode/packages.js',import.meta.url).href
    const script=`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
      const lock=${JSON.stringify(lock)},project=${JSON.stringify(project)},url=${JSON.stringify(packagesUrl)},packages=${JSON.stringify(packages)};
      const original=fs.promises.rename;let failed=false;fs.promises.rename=async function(from,to){if(!failed&&String(to)===lock&&String(from).endsWith('.tmp')){failed=true;throw Error('fallo controlado')}return original.call(this,from,to)};syncBuiltinESMExports();
      const {installRemotePackage}=await import(url);const fetchImpl=async request=>{const name=new URL(String(request)).searchParams.get('nombre');const pkg=packages[name];return new Response(JSON.stringify({package:pkg??null}),{status:pkg?200:404})};
      try{await installRemotePackage('app',project,{registryUrl:'https://example.org/api/registry',fetchImpl});process.exitCode=2}catch(error){if(!failed||!String(error).includes('fallo controlado'))process.exitCode=3}`
    const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:10000})
    assert.equal(result.status,0,result.stderr)
    assert.equal(await readFile(manifest,'utf8'),beforeManifest)
    await assert.rejects(()=>readFile(lock))
    await assert.rejects(()=>readFile(path.join(project,'.isma','paquetes','app','isma.json')))
    await assert.rejects(()=>readFile(path.join(project,'.isma','paquetes','helper','isma.json')))
    assert.deepEqual(await readdir(path.join(project,'.isma','paquetes')),[])
  } finally {await rm(root,{recursive:true,force:true})}
})

test('PKG-03: la integridad también protege metadatos de dependencias remotas', async () => {
  const {mkdtemp,readFile,rm}=await import('node:fs/promises')
  const path=await import('node:path')
  const {tmpdir}=await import('node:os')
  const {createProject}=await import('../src/ismacode/project.js')
  const {installRemotePackage}=await import('../src/ismacode/packages.js')
  const dir=await mkdtemp(path.join(tmpdir(),'isma-dependency-integrity-'))
  const project=await createProject('app',dir)
  const source='Dime "raíz"'
  let calls=0
  const fetchImpl:typeof fetch=async()=>{
    calls++
    return new Response(JSON.stringify({package:{name:'raiz',version:'1.0.0',entry:'main.ic',source,dependencies:{helper:'1.0.0'},integrity:computeIntegrity(source)}}))
  }
  try {
    await assert.rejects(()=>installRemotePackage('raiz',project,{registryUrl:'https://example.org/api/registry',fetchImpl}),/integridad/i)
    assert.equal(calls,1)
    await assert.rejects(()=>readFile(path.join(project,'.isma','paquetes','raiz','isma.json')))
    assert.deepEqual(JSON.parse(await readFile(path.join(project,'isma.json'),'utf8')).dependencies,{})
    await assert.rejects(()=>readFile(path.join(project,'isma.lock')))
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('PKG-03: se rechazan ciclos y versiones incompatibles antes de escribir', async () => {
  const {mkdtemp,readFile,rm}=await import('node:fs/promises')
  const path=await import('node:path')
  const {tmpdir}=await import('node:os')
  const {createProject}=await import('../src/ismacode/project.js')
  const {installRemotePackage}=await import('../src/ismacode/packages.js')
  const dir=await mkdtemp(path.join(tmpdir(),'isma-dependency-conflicts-'))
  const project=await createProject('app',dir)
  const makePackage=(name:string,version:string,dependencies:Record<string,string>={})=>{
    const source=`Dime "${name}"`
    return {name,version,entry:'main.ic',source,dependencies,integrity:computeIntegrity(source,dependencies)}
  }
  const packages=new Map<string,unknown>([
    ['raiz',makePackage('raiz','1.0.0',{izquierda:'1.0.0',derecha:'1.0.0'})],
    ['izquierda',makePackage('izquierda','1.0.0',{base:'1.0.0'})],
    ['derecha',makePackage('derecha','1.0.0',{base:'2.0.0'})],
    ['base@1.0.0',makePackage('base','1.0.0')],
    ['base@2.0.0',makePackage('base','2.0.0')],
    ['ciclo',makePackage('ciclo','1.0.0',{nudo:'1.0.0'})],
    ['nudo',makePackage('nudo','1.0.0',{ciclo:'1.0.0'})],
  ])
  const fetchImpl:typeof fetch=async url=>{
    const query=new URL(String(url)).searchParams
    const name=query.get('nombre')??''
    const version=query.get('version')
    const pkg=(version?packages.get(`${name}@${version}`):undefined)??packages.get(name)
    return new Response(JSON.stringify({package:pkg??null}),{status:pkg?200:404})
  }
  try {
    await assert.rejects(()=>installRemotePackage('raiz',project,{registryUrl:'https://example.org/api/registry',fetchImpl}),/dos versiones/i)
    await assert.rejects(()=>installRemotePackage('ciclo',project,{registryUrl:'https://example.org/api/registry',fetchImpl}),/ciclo/i)
    await assert.rejects(()=>readFile(path.join(project,'isma.lock')))
    await assert.rejects(()=>readFile(path.join(project,'.isma','paquetes','raiz','isma.json')))
    assert.deepEqual(JSON.parse(await readFile(path.join(project,'isma.json'),'utf8')).dependencies,{})
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('PKG-03: una dependencia transitiva respeta versiones directas del proyecto', async () => {
  const {mkdtemp,readFile,writeFile,rm}=await import('node:fs/promises')
  const path=await import('node:path')
  const {tmpdir}=await import('node:os')
  const {createProject}=await import('../src/ismacode/project.js')
  const {installRemotePackage}=await import('../src/ismacode/packages.js')
  const root=await mkdtemp(path.join(tmpdir(),'isma-project-dependency-conflict-'))
  try {
    const project=await createProject('consumer',root)
    const manifestPath=path.join(project,'isma.json')
    const manifest=JSON.parse(await readFile(manifestPath,'utf8')) as {dependencies:Record<string,string>}
    manifest.dependencies.core='registry:2.0.0'
    const originalManifest=JSON.stringify(manifest,null,2)+'\n'
    await writeFile(manifestPath,originalManifest)
    const source='Dime "app"'
    const pkg={name:'app',version:'1.0.0',entry:'main.ic',source,dependencies:{core:'1.0.0'},integrity:computeIntegrity(source,{core:'1.0.0'})}
    const requests:string[]=[]
    const fetchImpl:typeof fetch=async url=>{
      requests.push(new URL(String(url)).searchParams.get('nombre')??'')
      return new Response(JSON.stringify({package:pkg}))
    }
    await assert.rejects(()=>installRemotePackage('app',project,{registryUrl:'https://example.org/api/registry',fetchImpl}),/dependencia directa/i)
    assert.deepEqual(requests,['app'])
    assert.equal(await readFile(manifestPath,'utf8'),originalManifest)
    await assert.rejects(()=>readFile(path.join(project,'isma.lock')))
  } finally {await rm(root,{recursive:true,force:true})}
})

test('SEC-R3-02: validación asíncrona congela entrada y comprueba conflictos al confirmar', async () => {
  let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  const registry=createRegistryStore({validatePublication:async source=>{
    await gate
    parseProgram(source)
  }})
  const input={name:'paquete',version:'1.0.0',source:'Dime "original"',tags:['original']}
  const pending=registry.publishAsync(input)
  input.source='Esto no es código válido';input.name='alterado';input.tags[0]='alterado'
  release()
  const saved=await pending
  assert.equal(saved.name,'paquete');assert.equal(saved.source,'Dime "original"');assert.deepEqual(saved.tags,['original'])
  assert.equal(registry.get('alterado'),undefined)
  const standard=createRegistryStore()
  await assert.rejects(()=>standard.publishAsync({name:'x',version:'1.0.0',source:'Sentencia imposible'}))
})

test('PKG-02: frozen-lockfile verifica todo el grafo y no modifica manifiesto ni lock', async () => {
  const {mkdtemp,readFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const path=await import('node:path')
  const {createProject}=await import('../src/ismacode/project.js')
  const {installRemotePackage}=await import('../src/ismacode/packages.js')
  const root=await mkdtemp(path.join(tmpdir(),'isma-frozen-lock-'))
  const packages:Record<string,{name:string;version:string;entry:string;source:string;dependencies:Record<string,string>;integrity?:string}>={
    app:{name:'app',version:'1.0.0',entry:'src/main.ic',source:'Dime "app"',dependencies:{core:'1.0.0'}},
    core:{name:'core',version:'1.0.0',entry:'main.ic',source:'Dime "core"',dependencies:{}},
  }
  for(const pkg of Object.values(packages)) pkg.integrity=computeIntegrity(pkg.source,pkg.dependencies)
  let tamperCore=false
  const fetchImpl:typeof fetch=async url=>{
    const name=new URL(String(url)).searchParams.get('nombre')??''
    const pkg=structuredClone(packages[name as keyof typeof packages])
    if(!pkg)return new Response(JSON.stringify({error:'No encontrado'}),{status:404})
    if(name==='core'&&tamperCore)pkg.source='Dime "alterado"'
    return new Response(JSON.stringify({package:pkg}),{status:200})
  }
  try{
    const project=await createProject('consumer',root)
    const options={registryUrl:'https://example.org/api/registry',fetchImpl}
    await installRemotePackage('app',project,options)
    const manifestPath=path.join(project,'isma.json'),lockPath=path.join(project,'isma.lock')
    const manifestBefore=await readFile(manifestPath,'utf8'),lockBefore=await readFile(lockPath,'utf8')
    await rm(path.join(project,'.isma','paquetes'),{recursive:true,force:true})
    await installRemotePackage('app',project,{...options,frozenLockfile:true})
    assert.equal(await readFile(manifestPath,'utf8'),manifestBefore)
    assert.equal(await readFile(lockPath,'utf8'),lockBefore)
    assert.equal(await readFile(path.join(project,'.isma','paquetes','app','src','main.ic'),'utf8'),'Dime "app"')

    await rm(path.join(project,'.isma','paquetes'),{recursive:true,force:true})
    tamperCore=true
    await assert.rejects(()=>installRemotePackage('app',project,{...options,frozenLockfile:true}),/isma\.lock|integridad|fijadas/i)
    assert.equal(await readFile(manifestPath,'utf8'),manifestBefore)
    assert.equal(await readFile(lockPath,'utf8'),lockBefore)
    await assert.rejects(()=>readFile(path.join(project,'.isma','paquetes','app','isma.json')))

    const emptyProject=await createProject('sin-lock',root)
    await assert.rejects(()=>installRemotePackage('app',emptyProject,{...options,frozenLockfile:true}),/isma\.lock|integridad|fijadas/i)
    await assert.rejects(()=>readFile(path.join(emptyProject,'isma.lock')))
    assert.deepEqual(JSON.parse(await readFile(path.join(emptyProject,'isma.json'),'utf8')).dependencies,{})
  }finally{await rm(root,{recursive:true,force:true})}
})

test('PKG-02: desinstalar elimina solo dependencias transitivas que quedan huérfanas',async()=>{
  const {mkdtemp,readFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const path=await import('node:path')
  const {createProject}=await import('../src/ismacode/project.js')
  const {installRemotePackage,uninstallPackage}=await import('../src/ismacode/packages.js')
  const root=await mkdtemp(path.join(tmpdir(),'isma-uninstall-'))
  const packages:Record<string,{name:string;version:string;entry:string;source:string;dependencies:Record<string,string>;integrity?:string}>={
    app:{name:'app',version:'1.0.0',entry:'src/main.ic',source:'Dime "app"',dependencies:{core:'1.0.0'}},
    other:{name:'other',version:'1.0.0',entry:'main.ic',source:'Dime "other"',dependencies:{core:'1.0.0'}},
    core:{name:'core',version:'1.0.0',entry:'main.ic',source:'Dime "core"',dependencies:{}},
  }
  for(const pkg of Object.values(packages))pkg.integrity=computeIntegrity(pkg.source,pkg.dependencies)
  const fetchImpl:typeof fetch=async url=>{
    const name=new URL(String(url)).searchParams.get('nombre')??''
    const pkg=packages[name as keyof typeof packages]
    return new Response(JSON.stringify(pkg?{package:pkg}:{error:'No encontrado'}),{status:pkg?200:404})
  }
  try{
    const project=await createProject('consumer',root)
    const options={registryUrl:'https://example.org/api/registry',fetchImpl}
    await installRemotePackage('app',project,options)
    await installRemotePackage('other',project,options)
    const removedApp=await uninstallPackage('app',project)
    assert.deepEqual(removedApp,{name:'app',removed:['app']})
    const packagesDir=path.join(project,'.isma','paquetes')
    await assert.rejects(()=>readFile(path.join(packagesDir,'app','isma.json')))
    assert.match(await readFile(path.join(packagesDir,'core','isma.json'),'utf8'),/core/)
    let manifest=JSON.parse(await readFile(path.join(project,'isma.json'),'utf8')) as {dependencies:Record<string,string>}
    let lock=JSON.parse(await readFile(path.join(project,'isma.lock'),'utf8')) as {packages:Record<string,unknown>}
    assert.deepEqual(manifest.dependencies,{other:'registry:1.0.0'})
    assert.deepEqual(Object.keys(lock.packages).sort(),['core','other'])

    const removedOther=await uninstallPackage('other',project)
    assert.deepEqual(removedOther,{name:'other',removed:['core','other']})
    manifest=JSON.parse(await readFile(path.join(project,'isma.json'),'utf8')) as {dependencies:Record<string,string>}
    lock=JSON.parse(await readFile(path.join(project,'isma.lock'),'utf8')) as {packages:Record<string,unknown>}
    assert.deepEqual(manifest.dependencies,{})
    assert.deepEqual(lock.packages,{})
    await assert.rejects(()=>readFile(path.join(packagesDir,'core','isma.json')))
    await assert.rejects(()=>uninstallPackage('app',project),/no está declarado/i)
  }finally{await rm(root,{recursive:true,force:true})}
})
