import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import {startStudioServer} from '../src/ismacode/studio-server.js'

class ElementStub {
  value=''; textContent=''; innerHTML=''; className=''; srcdoc=''; disabled=false; dataset:Record<string,string>={}
  postMessages:unknown[]=[]
  contentWindow={postMessage:(message:unknown)=>{this.postMessages.push(message)}}
  children:ElementStub[]=[]
  listeners:Record<string,()=>unknown>={}
  classList={add:(_name:string)=>{},remove:(_name:string)=>{},toggle:(_name:string,_force?:boolean)=>{}}
  addEventListener(event:string,callback:()=>unknown){this.listeners[event]=callback}
  setAttribute(_key:string,_value:string){}
  append(...nodes:ElementStub[]){this.children.push(...nodes)}
  appendChild(node:ElementStub){this.children.push(node)}
  click(){}
}
async function studioDom(){
  const server=await startStudioServer()
  try {
    const html=await (await fetch(server.url)).text()
    const match=html.match(/<script(?: nonce="[^"]+")?>([\s\S]*?)<\/script>/)
    assert.ok(match)
    const nodes=new Map<string,ElementStub>()
    const get=(id:string)=>{let el=nodes.get(id);if(!el){el=new ElementStub();nodes.set(id,el)}return el}
    const document={getElementById:get,querySelectorAll:()=>[],createElement:()=>new ElementStub()}
    const windowListeners:Record<string,(event:unknown)=>void>={}
    const window={addEventListener:(name:string,callback:(event:unknown)=>void)=>{windowListeners[name]=callback}}
    const delayed:Array<{fn:()=>void;ms:number}>=[];const cancelled:number[]=[];const revoked:string[]=[]
    let request:(_url:string,_options?:unknown)=>Promise<unknown>=async()=>({ok:false,status:503,json:async()=>({})})
    const sandbox={document,window,AbortController,Blob,URL:{createObjectURL:()=> 'blob:example',revokeObjectURL:(url:string)=>revoked.push(url)},
      fetch:(url:string,options?:unknown)=>request(url,options),
      setTimeout:(fn:()=>void,ms:number)=>{delayed.push({fn,ms});return delayed.length},clearTimeout:(id:number)=>cancelled.push(id),encodeURIComponent}
    vm.runInNewContext(match[1],sandbox,{timeout:1000})
    return {html,get,delayed,cancelled,revoked,windowListeners,setFetch:(fn:typeof request)=>{request=fn}}
  } finally {await server.close()}
}

test('WEB-03/SEC-11: Studio relaya solo mensajes de su iframe y añade CSRF al POST local', async()=>{
  const ui=await studioDom()
  const frame=ui.get('preview')
  const token=/\"csrfToken\":\"([a-f0-9]+)\"/.exec(ui.html)?.[1]
  assert.ok(token)
  const calls:Array<{url:string;options:{method:string;headers:Record<string,string>;body:string}}>=[]
  const players=[{id:'j-otro',name:'Otra',x:20,y:30,score:5}]
  ui.setFetch(async(url,options)=>{
    calls.push({url,options:options as typeof calls[number]['options']})
    return {ok:true,status:200,json:async()=>({room:'sala',players})}
  })
  const request={type:'isma-multiplayer-request',requestId:'j-prueba-1',payload:{action:'sync',room:'sala',playerId:'j-prueba',name:'Ana'}}
  ui.windowListeners.message({source:frame.contentWindow,data:request})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls.length,1)
  assert.equal(calls[0].url,'/api/multiplayer')
  assert.equal(calls[0].options.method,'POST')
  assert.equal(calls[0].options.headers['X-Isma-CSRF'],token)
  assert.equal(JSON.parse(calls[0].options.body).room,'sala')
  assert.equal(JSON.stringify(frame.postMessages[0]),JSON.stringify({
    type:'isma-multiplayer-response',requestId:'j-prueba-1',response:{room:'sala',players},
  }))
  ui.windowListeners.message({source:{},data:request})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls.length,1)
})

test('WEB-03: la traza muestra instrucciones comprensibles y cambios de memoria', async()=>{
  const ui=await studioDom()
  ui.setFetch(async()=>({ok:true,json:async()=>({output:['3'],trace:[{}],traceTruncated:true,tracePresentation:[{
    category:'memory',title:'La memoria ha cambiado',detail:'1 valor cambió al completar la instrucción.',line:2,callDepth:1,
    memoryChanges:[{name:'puntos',existsBefore:true,valueBefore:1,existsAfter:true,valueAfter:3}],
  }]})}))
  ui.get('btn-trace').listeners.click()
  await new Promise(resolve=>setImmediate(resolve))
  assert.match(ui.get('trace-output').textContent,/La memoria ha cambiado/)
  assert.match(ui.get('trace-output').textContent,/1 valor cambió/)
  assert.match(ui.get('trace-output').textContent,/puntos: 1 → 3/)
  assert.match(ui.get('trace-output').textContent,/traza se ha recortado/)
})

test('WEB-04: viewport permite zoom y registro muestra errores HTTP y de red', async()=>{
  const ui=await studioDom()
  assert.doesNotMatch(ui.html,/maximum-scale\s*=/i)
  await ui.get('btn-search').listeners.click()
  assert.match(ui.get('pkg-list').textContent,/error|registro|disponible/i)
  ui.setFetch(async()=>{throw Error('sin red')})
  await ui.get('btn-search').listeners.click()
  assert.match(ui.get('pkg-list').textContent,/error|registro|conectar/i)
})

test('WEB-04: descarga informa ausencia y revoca el enlace después de un plazo', async()=>{
  const ui=await studioDom()
  ui.get('btn-download').listeners.click()
  assert.match(ui.get('output').textContent,/ejecut|descarg|disponible/i)
  ui.setFetch(async()=>({ok:true,json:async()=>({output:['ok'],desktopHtml:'<html>ok</html>',artifacts:[]})}))
  ui.get('btn-run').listeners.click();await new Promise(resolve=>setImmediate(resolve))
  ui.get('btn-download').listeners.click()
  assert.deepEqual(ui.revoked,[])
  assert.equal(ui.delayed.length,1);assert.ok(ui.delayed[0].ms>=1000)
  ui.delayed[0].fn();assert.deepEqual(ui.revoked,['blob:example'])
})

test('WEB-R3-01: botones quedan deshabilitados solo durante la ejecución vigente', async()=>{
  const ui=await studioDom()
  let resolveFetch:((result:unknown)=>void)|undefined
  ui.setFetch(()=>new Promise(resolve=>{resolveFetch=resolve}))
  ui.get('btn-run').listeners.click()
  assert.equal(ui.get('btn-run').disabled,true);assert.equal(ui.get('btn-trace').disabled,true)
  assert.ok(resolveFetch);resolveFetch({ok:true,json:async()=>({output:['listo'],artifacts:[]})})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(ui.get('btn-run').disabled,false);assert.equal(ui.get('btn-trace').disabled,false)
  assert.equal(ui.get('output').textContent,'listo')
})

test('WEB-04: búsquedas tardías no pisan resultados más recientes', async()=>{
  const ui=await studioDom()
  const pending:Array<(response:unknown)=>void>=[]
  ui.setFetch(()=>new Promise(resolve=>pending.push(resolve)))
  const first=ui.get('btn-search').listeners.click() as Promise<void>
  ui.get('pkg-search').value='nueva'
  const second=ui.get('btn-search').listeners.click() as Promise<void>
  pending[1]({ok:true,json:async()=>({packages:[]})});await second
  assert.match(ui.get('pkg-list').textContent,/no se encontraron/i)
  pending[0]({ok:false,status:500});await first
  assert.match(ui.get('pkg-list').textContent,/no se encontraron/i)
})

test('WEB-R3-02: el editor refresca automáticamente la vista tras una pausa', async()=>{
  const ui=await studioDom()
  let resolveFetch:((response:unknown)=>void)|undefined
  let sentSource=''
  ui.setFetch((_url,options)=>{
    const request=options as {body:string}
    sentSource=(JSON.parse(request.body) as {source:string}).source
    return new Promise(resolve=>{resolveFetch=resolve})
  })
  ui.get('btn-run').listeners.click()
  assert.ok(resolveFetch)
  resolveFetch({ok:true,json:async()=>({output:['inicial'],artifacts:[{kind:'web'}],desktopHtml:'<html><script></script>inicial</html>'})})
  await new Promise(resolve=>setImmediate(resolve))
  assert.match(ui.get('preview').srcdoc,/inicial/)
  ui.get('source').value='Dime "actualizado"'
  ui.get('source').listeners.input()
  assert.equal(ui.delayed.length,1)
  assert.equal(ui.delayed[0].ms,600)
  ui.delayed[0].fn()
  assert.equal(ui.get('btn-run').disabled,true)
  assert.equal(sentSource,'Dime "actualizado"')
  assert.ok(resolveFetch)
  resolveFetch({ok:true,json:async()=>({output:['actualizado'],artifacts:[{kind:'web'}],desktopHtml:'<html><script></script>actualizado</html>'})})
  await new Promise(resolve=>setImmediate(resolve))
  assert.match(ui.get('preview').srcdoc,/actualizado/)
  assert.deepEqual(ui.cancelled,[])
})

test('WEB-R3-02: editar durante la primera ejecución vuelve a ejecutar si aparece una vista', async()=>{
  const ui=await studioDom()
  const pending:Array<{source:string;resolve:(response:unknown)=>void}>=[]
  ui.setFetch((_url,options)=>{
    const request=options as {body:string}
    const source=(JSON.parse(request.body) as {source:string}).source
    return new Promise(resolve=>pending.push({source,resolve}))
  })
  ui.get('btn-run').listeners.click()
  assert.equal(pending.length,1)
  ui.get('source').value='Dime "editado durante ejecución"'
  ui.get('source').listeners.input()
  assert.equal(ui.delayed.length,1)
  pending[0].resolve({ok:true,json:async()=>({output:['inicial'],artifacts:[{kind:'web'}],desktopHtml:'<html><script></script>inicial</html>'})})
  await new Promise(resolve=>setImmediate(resolve))
  ui.delayed[0].fn()
  assert.equal(pending.length,2)
  assert.equal(pending[1].source,'Dime "editado durante ejecución"')
  pending[1].resolve({ok:true,json:async()=>({output:['editado'],artifacts:[{kind:'web'}],desktopHtml:'<html><script></script>editado</html>'})})
  await new Promise(resolve=>setImmediate(resolve))
  assert.match(ui.get('preview').srcdoc,/editado/)
})

test('WEB-R3-02: edición durante una ejecución de consola no duplica la petición', async()=>{
  const ui=await studioDom()
  let resolveFetch:((response:unknown)=>void)|undefined
  ui.setFetch(()=>new Promise(resolve=>{resolveFetch=resolve}))
  ui.get('btn-run').listeners.click()
  ui.get('source').listeners.input()
  assert.equal(ui.delayed.length,1)
  assert.ok(resolveFetch)
  resolveFetch({ok:true,json:async()=>({output:['consola'],artifacts:[],desktopHtml:'<html>consola</html>'})})
  await new Promise(resolve=>setImmediate(resolve))
  ui.delayed[0].fn()
  assert.equal(ui.get('btn-run').disabled,false)
  assert.equal(ui.get('output').textContent,'consola')
})

test('WEB-R3-02: ediciones seguidas reinician el temporizador sin perder el refresco', async()=>{
  const ui=await studioDom()
  let resolveFetch:((response:unknown)=>void)|undefined
  ui.setFetch(()=>new Promise(resolve=>{resolveFetch=resolve}))
  ui.get('btn-run').listeners.click()
  assert.ok(resolveFetch)
  resolveFetch({ok:true,json:async()=>({output:['inicial'],artifacts:[{kind:'web'}],desktopHtml:'<html><script></script></html>'})})
  await new Promise(resolve=>setImmediate(resolve))
  ui.get('source').listeners.input()
  ui.get('source').listeners.input()
  assert.deepEqual(ui.cancelled,[1])
  assert.equal(ui.delayed.length,2)
  ui.delayed[1].fn()
  assert.equal(ui.get('btn-run').disabled,true)
})

test('WEB-R3-02: no vuelve a ejecutar si la última ejecución no tiene vista previa', async()=>{
  const ui=await studioDom()
  let resolveFetch:((response:unknown)=>void)|undefined
  ui.setFetch(()=>new Promise(resolve=>{resolveFetch=resolve}))
  ui.get('btn-run').listeners.click()
  assert.ok(resolveFetch)
  resolveFetch({ok:true,json:async()=>({output:['consola'],artifacts:[],desktopHtml:'<html>salida de consola</html>'})})
  await new Promise(resolve=>setImmediate(resolve))
  ui.get('source').listeners.input()
  assert.equal(ui.delayed.length,0)
})

test('WEB-R3-02: un error de ejecución desactiva la recarga de la vista anterior', async()=>{
  const ui=await studioDom()
  let resolveFetch:((response:unknown)=>void)|undefined
  ui.setFetch(()=>new Promise(resolve=>{resolveFetch=resolve}))
  ui.get('btn-run').listeners.click()
  assert.ok(resolveFetch)
  resolveFetch({ok:true,json:async()=>({output:['vista'],artifacts:[{kind:'web'}],desktopHtml:'<html><script></script></html>'})})
  await new Promise(resolve=>setImmediate(resolve))
  ui.setFetch(async()=>({ok:false,json:async()=>({error:'error de sintaxis'})}))
  ui.get('btn-run').listeners.click();await new Promise(resolve=>setImmediate(resolve))
  ui.get('source').listeners.input()
  assert.equal(ui.delayed.length,0)
  assert.equal(ui.get('preview').srcdoc,'')
})

test('WEB-R3-01: botones se recuperan tras fallo de conexión', async()=>{
  const ui=await studioDom()
  ui.setFetch(async()=>{throw Error('sin conexión')})
  ui.get('btn-run').listeners.click();await new Promise(resolve=>setImmediate(resolve))
  assert.equal(ui.get('btn-run').disabled,false);assert.equal(ui.get('btn-trace').disabled,false)
  assert.match(ui.get('output').textContent,/conectar/i)
})
