import assert from 'node:assert/strict'
import test from 'node:test'
import { startStudioServer } from '../src/ismacode/studio-server.js'

const slow = `Para fib con n:
 Si n es menor o igual que 1:
  Devuelve n
 Fin
 Guarda a como el resultado de fib con n menos 1
 Guarda b como el resultado de fib con n menos 2
 Devuelve a mas b
Fin
Guarda resultado como el resultado de fib con 25
Dime resultado`

test('WEB-03: la API del Estudio entrega trazas presentadas con cambios de memoria', async () => {
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  try {
    const response=await fetch(server.url+'/api/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({source:'Guarda puntos como 1\nSuma 2 a puntos\nDime puntos',trace:true})})
    assert.equal(response.status,200)
    const data=await response.json() as {tracePresentation:Array<{category:string;title:string;memoryChanges:Array<{name:string;valueAfter:unknown}>}>}
    assert.ok(data.tracePresentation.some(event=>event.category==='memory'&&event.title==='La memoria ha cambiado'))
    assert.ok(data.tracePresentation.some(event=>event.memoryChanges.some(change=>change.name==='puntos'&&change.valueAfter===3)))
  } finally {await server.close()}
})

test('WEB-03: /api/run y su presentación no devuelven trazas sin límite de bytes', async () => {
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  const name='x'.repeat(44_000)
  const source=`Tarea ${name}:\nFin\nRepite 100 veces:\n Haz ${name}\nFin`
  try {
    const response=await fetch(server.url+'/api/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({source,trace:true,includeExport:true})})
    const text=await response.text()
    assert.equal(response.status,200,text.slice(0,300))
    assert.ok(Buffer.byteLength(text,'utf8')<=1_000_000)
    const data=JSON.parse(text) as {traceTruncated?:boolean;responseTruncated?:boolean}
    assert.ok(data.traceTruncated || data.responseTruncated)
  } finally {await server.close()}
})

test('WEB-03: ejecutar código no bloquea el servidor ni su temporizador local', async () => {
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  try {
    let ticks=0, maxGap=0, last=performance.now()
    const timer=setInterval(()=>{const now=performance.now(); maxGap=Math.max(maxGap,now-last);last=now;ticks++},5)
    try {
      const response=await fetch(server.url+'/api/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({source:slow,trace:true})})
      assert.ok([200,422].includes(response.status))
      await new Promise(resolve=>setTimeout(resolve,10))
      assert.ok(ticks>=3,`solo ${ticks} ticks durante la ejecución`)
      assert.ok(maxGap < 250,`el bucle de eventos se bloqueó ${maxGap.toFixed(0)} ms`)
      const ping=await fetch(server.url+'/api/multiplayer')
      assert.equal(ping.status,200)
    } finally {clearInterval(timer)}
  } finally {await server.close()}
})

test('WEB-03: ejecución aislada respeta registro de cada instancia, traza y validación', async () => {
  const a=await startStudioServer({host:'127.0.0.1',port:0})
  const b=await startStudioServer({host:'127.0.0.1',port:0})
  const post=(url:string,route:string,body:unknown)=>fetch(url+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
  try {
    const publication=await post(a.url,'/api/registry',{name:'privado',version:'1.0.0',source:'Para saludo:\n Dime "exclusivo"\nFin'})
    assert.equal(publication.status,201,await publication.text())
    const request={source:'Usa el paquete privado\nHaz privado.saludo',trace:true}
    const one=await post(a.url,'/api/run',request), two=await post(b.url,'/api/run',request)
    const data=await one.json() as {output:string[];trace:unknown[]}
    assert.equal(one.status,200);assert.deepEqual(data.output,['exclusivo']);assert.ok(data.trace.length)
    assert.equal(two.status,422)
    assert.equal((await post(a.url,'/api/run',null)).status,400)
  } finally {await Promise.all([a.close(),b.close()])}
})

test('WEB-03: ejecución concurrente limitada y cierre termina trabajos activos', async () => {
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  const body=JSON.stringify({source:slow,trace:true})
  const requests=Array.from({length:8},()=>fetch(server.url+'/api/run',{method:'POST',headers:{'content-type':'application/json'},body}).then(r=>r.status).catch(()=>0))
  try {
    const statuses=await Promise.all(requests)
    assert.ok(statuses.includes(503),`no se rechazó exceso: ${statuses}`)
    assert.ok(statuses.some(status=>status===200 || status===422))
    assert.ok(statuses.every(status=>[200,422,503].includes(status)),String(statuses))
  } finally {await server.close()}
})

test('WEB-03: vista previa no permite publicar en el registro ni ejecutarlo', async () => {
  const server=await startStudioServer({host:'127.0.0.1',port:0,mode:'preview',initialSource:'Dime "hola"'})
  try {
    for (const route of ['/api/run','/api/registry']) {
      const response=await fetch(server.url+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'xx',version:'1.0.0',source:'Dime 1'})})
      assert.equal(response.status,403,route)
    }
    assert.equal((await fetch(server.url+'/api/multiplayer')).status,200)
  } finally {await server.close()}
})

test('WEB-03: cancelar solicitudes libera workers y permite ejecutar de nuevo', async () => {
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  const controllers=Array.from({length:4},()=>new AbortController())
  const pending=controllers.map(controller=>fetch(server.url+'/api/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({source:slow,trace:true}),signal:controller.signal}).catch(()=>null))
  try {
    await new Promise(resolve=>setTimeout(resolve,150))
    controllers.forEach(c=>c.abort())
    await Promise.all(pending)
    await new Promise(resolve=>setTimeout(resolve,150))
    const response=await fetch(server.url+'/api/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({source:'Dime "libre"'})})
    assert.equal(response.status,200)
    assert.deepEqual((await response.json() as {output:string[]}).output,['libre'])
  } finally {await server.close()}
})

test('WEB-03: worker funciona con Node iniciado mediante --input-type=module', async () => {
  const {spawnSync}=await import('node:child_process')
  const {pathToFileURL}=await import('node:url')
  const {resolve}=await import('node:path')
  const moduleUrl=pathToFileURL(resolve('dist/src/ismacode/studio-server.js')).href
  const script=`import {startStudioServer} from ${JSON.stringify(moduleUrl)};
    const s=await startStudioServer(); try {
      const r=await fetch(s.url+'/api/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({source:'Dime "ok"'})});
      const data=await r.json(); if(r.status!==200||data.output[0]!=='ok') throw Error(JSON.stringify(data));
    } finally {await s.close()}`
  for (const args of [['--input-type=module'],['--input-type','module']]) {
    const result=spawnSync(process.execPath,[...args,'-e',script],{encoding:'utf8',timeout:10000})
    assert.equal(result.status,0,result.stderr)
  }
})

test('SEC-R3-02: analizar publicaciones concurrentes no bloquea el hilo HTTP', async () => {
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  const source=Array.from({length:3300},(_,i)=>`v${i} es ${i}`).join('\n')
  let last=performance.now(), maxGap=0
  const timer=setInterval(()=>{const now=performance.now();maxGap=Math.max(maxGap,now-last);last=now},5)
  try {
    const requests=Array.from({length:8},(_,i)=>fetch(server.url+'/api/registry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:`publicacion-${i}`,version:'1.0.0',source:source+`\n# ${i}`})}))
    const results=await Promise.all(requests)
    await new Promise(resolve=>setTimeout(resolve,10))
    assert.ok(results.some(r=>r.status===201),results.map(r=>r.status).join(','))
    assert.ok(results.some(r=>r.status===503),`sin límite de validaciones: ${results.map(r=>r.status)}`)
    assert.ok(maxGap<250,`el hilo se bloqueó ${maxGap.toFixed(0)} ms`)
  } finally {clearInterval(timer);await server.close()}
})

test('WEB-02: el registro responde 400 a null y arrays sin filtrar errores internos', async () => {
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  try {
    for(const body of [null,[],42,'texto']) {
      const response=await fetch(server.url+'/api/registry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
      assert.equal(response.status,400,JSON.stringify(body))
      assert.doesNotMatch(await response.text(),/TypeError|stack|undefined/i)
    }
  } finally {await server.close()}
})

test('SEC-R3-02: publicaciones simultáneas de la misma versión solo confirman una', async () => {
  const server=await startStudioServer({host:'127.0.0.1',port:0})
  try {
    const make=(source:string)=>fetch(server.url+'/api/registry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'carrera',version:'1.0.0',source})})
    const results=await Promise.all([make('Dime "uno"'),make('Dime "dos"')])
    assert.deepEqual(results.map(r=>r.status).sort(),[201,400])
    const saved=await (await fetch(server.url+'/api/registry?nombre=carrera&version=1.0.0')).json() as {package:{source:string}}
    assert.ok(['Dime "uno"','Dime "dos"'].includes(saved.package.source))
  } finally {await server.close()}
})

test('WEB-03: vista previa inicial no bloquea el bucle de eventos', async () => {
  let ticks=0
  const timer=setInterval(()=>{ticks++},5)
  let server:Awaited<ReturnType<typeof startStudioServer>>|undefined
  try {
    server=await startStudioServer({mode:'preview',initialSource:'Crea una tabla datos\n'+slow})
    assert.ok(ticks>=2,`solo ${ticks} ticks durante la vista previa`)
    const response=await fetch(server.url)
    assert.equal(response.status,200)
    assert.match(await response.text(),/IsmaCode/i)
  } finally {clearInterval(timer);await server?.close()}
})

test('WEB-03: la vista previa se actualiza al editar el archivo vigilado',async()=>{
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises')
  const path=await import('node:path')
  const {tmpdir}=await import('node:os')
  const root=await mkdtemp(path.join(tmpdir(),'isma-preview-watch-'))
  const file=path.join(root,'main.ic')
  await writeFile(file,'Dime "antes"')
  const server=await startStudioServer({host:'127.0.0.1',port:0,mode:'preview',initialSource:'Dime "antes"',initialTitle:'main.ic',previewFile:file})
  const controller=new AbortController()
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined
  try{
    const initial=await fetch(server.url)
    const initialHtml=await initial.text()
    assert.equal(initial.status,200)
    assert.match(initialHtml,/antes/)
    assert.ok(initialHtml.includes("new EventSource('/api/preview/events')"))
    const events=await fetch(server.url+'/api/preview/events',{signal:controller.signal})
    assert.equal(events.status,200)
    reader=events.body!.getReader()
    let buffered=''
    const reload=new Promise<void>((resolve,reject)=>{
      const decoder=new TextDecoder()
      const timeout=setTimeout(()=>reject(new Error('La vista previa no notificó la edición')),5_000)
      const read=():void=>{reader!.read().then(({done,value})=>{
        if(done){clearTimeout(timeout);reject(new Error('Se cerró el canal SSE antes de recargar'));return}
        buffered+=decoder.decode(value,{stream:true})
        if(buffered.includes('event: reload')){clearTimeout(timeout);resolve();return}
        read()
      },error=>{clearTimeout(timeout);reject(error)})}
      read()
    })
    await writeFile(file,'Dime "después"')
    await reload
    assert.match(buffered,/data: actualizado/)
    const updated=await fetch(server.url)
    const updatedHtml=await updated.text()
    assert.equal(updated.status,200)
    assert.match(updatedHtml,/después/)
    assert.doesNotMatch(updatedHtml,/antes/)
  }finally{
    controller.abort()
    await reader?.cancel().catch(()=>{})
    await server.close()
    await rm(root,{recursive:true,force:true})
  }
})

test('WEB-02: multijugador rechaza cuerpos no objeto sin fallos internos', async()=>{
  const server=await startStudioServer()
  try {
    for(const body of [null,[],42,'texto',true]){
      const response=await fetch(server.url+'/api/multiplayer',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
      assert.equal(response.status,400,JSON.stringify(body))
      assert.doesNotMatch(await response.text(),/TypeError|stack|error interno/i)
    }
    assert.equal((await fetch(server.url)).status,200)
  } finally {await server.close()}
})

test('SEC-11: solo se aceptan colores hexadecimales CSS de longitud válida', async()=>{
  const server=await startStudioServer()
  try {
    let playerToken: string | undefined
    for(const [color,expected] of [['#abc','#abc'],['#abcd','#abcd'],['#aabbcc','#aabbcc'],['#aabbccdd','#aabbccdd'],['#abcde','#22c55e'],['#abcdef0','#22c55e']] as const){
      const response=await fetch(server.url+'/api/multiplayer',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({room:'colores',playerId:'p',color,...(playerToken ? {playerToken} : {})})})
      assert.equal(response.status,200)
      const responseBody=await response.json() as {playerToken:string}
      playerToken=responseBody.playerToken
      assert.match(playerToken,/^[a-f0-9]{64}$/)
      const room=await (await fetch(server.url+'/api/multiplayer?sala=colores')).json() as {players:Array<{color:string}>}
      assert.equal(room.players[0].color,expected,color)
    }
  } finally {await server.close()}
})

test('SEC-R3-02: publicación profundamente anidada falla sin filtrar error interno y Studio sigue respondiendo',async()=>{
  const server=await startStudioServer()
  try{
    const source='Si 1 es igual a 1 entonces '.repeat(1200)+'Dime "hola"'
    const result=await fetch(server.url+'/api/registry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'profundo',version:'1.0.0',source})})
    assert.ok([400,422,503].includes(result.status),String(result.status))
    assert.doesNotMatch(await result.text(),/maximum call stack|RangeError|\bat .*\.js:/i)
    assert.equal((await fetch(server.url+'/api/multiplayer')).status,200)
  }finally{await server.close()}
})
