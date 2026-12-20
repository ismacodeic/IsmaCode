import { IsmaSandboxError } from '../src/ismacode/errors.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { executeProgram, parseProgram } from '../src/ismacode/interpreter.js'
import { expandRegistryPackages } from '../src/ismacode/registry.js'
import { compileProgramToJit } from '../src/ismacode/jit.js'

test('JIT-01 y JIT-R2-03: fib recursiva no se corrompe por funciones que imprimen', () => {
  const fibonacci = `Para fib con n:
  Si n es menor que 2:
    Devuelve n
  Fin
  Guarda a como n menos 1
  Guarda b como n menos 2
  Guarda r1 como el resultado de fib con a
  Guarda r2 como el resultado de fib con b
  Devuelve r1 mas r2
Fin
Guarda res como el resultado de fib con 7
Dime res`
  for (const prefix of ['Para otra:\n  Dime "hola"\nFin\n', 'Usa el paquete textos\n']) {
    const program = parseProgram(expandRegistryPackages(prefix + fibonacci))
    assert.deepEqual(executeProgram(program, { engine: 'interpreter' }).output, ['13'])
    assert.deepEqual(executeProgram(program, { engine: 'jit' }).output, ['13'])
  }
})

test('JIT-02: autoinserción de lista respeta copia y evita ciclos', () => {
  const program = parseProgram('Guarda a como una lista vacía\nAñade a a a\nGuarda json como en JSON a\nDime json')
  const ast = executeProgram(program, { engine: 'interpreter' }).output
  assert.deepEqual(ast, ['[[]]'])
  assert.deepEqual(executeProgram(program, { engine: 'jit' }).output, ast)
})

test('JIT-R2-01: una variable local no inicializada da el mismo error en ambos motores', () => {
  const program = parseProgram('Para f con flag:\n  Si flag es igual a 0:\n    Suma 1 a s\n  Fin\n  Guarda s como 10\nFin\nHaz f con 0')
  for (const engine of ['interpreter', 'jit'] as const)
    assert.throws(() => executeProgram(program, { engine }), /Todavía no has guardado 's'/)
})

test('JIT-R2-02: insertar listas en campos conserva el valor anterior', () => {
  for (const change of ['Añade el campo p a obj con el valor lista', 'Actualiza el campo p de obj a lista']) {
    const initial = change.startsWith('Añade') ? 'q' : 'p'
    const source = `Guarda lista como una lista vacía\nGuarda obj como un objeto con ${initial}: 1\n${change}\nAñade 2 a lista\nGuarda json como en JSON obj\nDime json`
    const program = parseProgram(source)
    const ast = executeProgram(program, { engine: 'interpreter' }).output
    assert.deepEqual(ast, [initial === 'q' ? '{"q":1,"p":[]}' : '{"p":[]}'])
    assert.deepEqual(executeProgram(program, { engine: 'jit' }).output, ast)
  }
})

test('RUN-01 y JIT-04: constantes locales se protegen y no contaminan llamadas posteriores', () => {
  const twice = parseProgram('Para f:\n  Guarda constante x como 10\n  Dime x\nFin\nHaz f\nHaz f')
  const mutation = parseProgram('Para f:\n  Guarda constante x como 10\n  Guarda x como 20\nFin\nHaz f')
  for (const engine of ['interpreter', 'jit'] as const) {
    assert.deepEqual(executeProgram(twice, { engine }).output, ['10', '10'])
    assert.throws(() => executeProgram(mutation, { engine }), /constante/i)
  }
})

test('RUN-02 y JIT-R2-07: constantes no admiten cambios de colección ni variables de bucle', () => {
  const sources = [
    'Guarda constante lista como una lista con 1, 2\nAñade 3 a lista',
    'Guarda constante lista como una lista con 1, 2\nQuita 1 de lista',
    'Guarda constante obj como un objeto con x: 1\nAñade el campo y a obj con valor 2',
    'Guarda constante obj como un objeto con x: 1\nActualiza el campo x de obj a 2',
    'Guarda constante obj como un objeto con x: 1\nElimina el campo x de obj',
    'Guarda constante x como 7\nPara x desde 1 hasta 2:\n Dime x\nFin',
  ]
  for (const source of sources) for (const engine of ['interpreter', 'jit'] as const)
    assert.throws(() => executeProgram(parseProgram(source), { engine }), /constante/i, `${engine}: ${source}`)
})

test('JIT-07: si el entorno prohíbe generar código, ejecuta con intérprete', async () => {
  const { spawnSync } = await import('node:child_process')
  const url = new URL('../src/web/playground.js', import.meta.url).href
  const script = `import { executePlaygroundRequest } from ${JSON.stringify(url)}; const result = executePlaygroundRequest({source:'Dime "sin eval"'}); if(result.status !== 200 || result.body.output[0] !== 'sin eval') { console.error(JSON.stringify(result)); process.exitCode=1; }`
  const run = spawnSync(process.execPath, ['--disallow-code-generation-from-strings', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 })
  assert.equal(run.status, 0, run.stderr)
})

test('JIT-03: literales de objeto conservan copia cuando se modifica una lista compartida', () => {
  const source = 'Guarda lista como una lista con 1\nGuarda obj como un objeto con p: lista\nAñade 2 a lista\nGuarda json como en JSON obj\nDime json'
  const program = parseProgram(source)
  assert.deepEqual(executeProgram(program, { engine: 'interpreter' }).output, ['{"p":[1]}'])
  assert.deepEqual(executeProgram(program, { engine: 'jit' }).output, ['{"p":[1]}'])
})

test('JIT-12: listas anidadas de memoria inicial no se mutan al iterar', () => {
  const program = { functions: [], instructions: [
    { kind: 'for-each' as const, source: { kind: 'memory' as const, name: 'datos' }, itemName: 'item', body: [{ kind: 'append' as const, name: 'item', value: { kind: 'literal' as const, value: 2 }, line: 2 }], line: 1 },
    { kind: 'print' as const, text: '"{datos}"', line: 3 },
  ] }
  for (const engine of ['interpreter', 'jit'] as const) {
    const nested = [[1]]
    const result = executeProgram(program, { engine, initialMemory: new Map([['datos', nested]]) })
    assert.deepEqual(result.output, ['1'])
    assert.deepEqual(nested, [[1]])
  }
})

test('SEC-07: interpolación sobredimensionada se limita tanto en JIT como en intérprete', () => {
  const source = 'Dime "{x}{x}"'
  for (const engine of ['jit','interpreter'] as const) {
    assert.throws(() => executeProgram(parseProgram(source), {engine,initialMemory:new Map([['x','x'.repeat(300_000)]])}), /límite seguro/i)
  }
})

test('JIT-R2-06: resultado informa el motor real y permite exigir JIT sin degradación', () => {
  const simple=parseProgram('Dime "ok"')
  const complex=parseProgram('Crea una tabla t')
  const used=(program:typeof simple, options:Parameters<typeof executeProgram>[1]) => (executeProgram(program,options) as {engineUsed?:string}).engineUsed
  assert.equal(used(simple,{engine:'jit'}),'jit')
  assert.equal(used(simple,{engine:'interpreter'}),'interpreter')
  assert.equal(used(complex,{engine:'jit'}),'interpreter')
  assert.equal(used(simple,{engine:'jit',trace:()=>{}}),'interpreter')
  assert.throws(()=>executeProgram(complex,{engine:'jit',strictEngine:true} as any),/jit.*no.*disponible|jit.*compilar/i)
  assert.throws(()=>executeProgram(simple,{engine:'jit',strictEngine:true,trace:()=>{}} as any),/jit.*traz|jit.*disponible/i)
  assert.equal(used(simple,{engine:'jit',strictEngine:true} as any),'jit')
})

test('JIT-R2-04: validar llamadas en restricciones de esquema y AST directo', () => {
  const source='Para suma con a, b:\n Devuelve a mas b\nFin\nEsquema dato:\n edad es número mayor que el resultado de suma con 1\nFin'
  assert.throws(()=>parseProgram(source),/necesita 2 argumentos/i)
  const fn={name:'suma',parameters:['a','b'],line:1,body:[{kind:'return' as const,value:{kind:'memory' as const,name:'b'},line:2}]}
  const bad:import('../src/ismacode/types.js').Program={functions:[fn],instructions:[{kind:'call',name:'suma',arguments:[{kind:'literal',value:1}],line:9}]}
  for (const engine of ['jit','interpreter'] as const) assert.throws(()=>executeProgram(bad,{engine}),/necesita 2 argumentos/i,engine)
})

test('JIT-R2-04: llamadas AST inválidas respetan Intenta y ramas inalcanzables', () => {
  const fn={name:'f',parameters:['x','y'],line:1,body:[{kind:'return' as const,value:{kind:'literal' as const,value:1},line:2}]}
  const bad:import('../src/ismacode/types.js').Expression={kind:'call',name:'f',arguments:[{kind:'literal',value:5}]}
  const instructions:import('../src/ismacode/types.js').Instruction[]=[
    {kind:'condition',line:3,condition:{kind:'truthy',value:{kind:'literal',value:false}},body:[{kind:'call',name:'ausente',arguments:[],line:4}],otherwise:[]},
    {kind:'try-catch',line:5,body:[{kind:'store',name:'x',value:bad,line:5}],handler:[{kind:'print',text:'"capturado"',line:6}]},
  ]
  for (const engine of ['jit','interpreter'] as const) assert.deepEqual(executeProgram({functions:[fn],instructions},{engine}).output,['capturado'])
})

test('JIT: índice no evalúa su expresión si el origen es inválido o está vacío', () => {
  const fn={name:'falla',parameters:[],line:1,body:[{kind:'throw-error' as const,message:{kind:'literal' as const,value:'posición evaluada'},line:1}]}
  for (const source of [{kind:'list' as const,items:[]},{kind:'literal' as const,value:4}]) {
    const program:import('../src/ismacode/types.js').Program={functions:[fn],instructions:[{kind:'store',name:'x',line:2,value:{kind:'index',source,position:{kind:'call',name:'falla',arguments:[]}}}]}
    for (const engine of ['interpreter','jit'] as const) assert.throws(()=>executeProgram(program,{engine}),/lista está vacía|posición de una lista/i,engine)
  }
})

test('JIT-11: recorrido conserva instantánea aunque un callback externo altere la lista', () => {
  const program=parseProgram('Para cada x en datos:\n Dime x\nFin')
  for (const engine of ['interpreter','jit'] as const) {
    const datos:import('../src/ismacode/types.js').IsmaValue[]=[1,2,3]
    let first=true
    const result=executeProgram(program,{engine,initialMemory:new Map([['datos',datos]]),write:()=>{if(first){first=false;datos.shift()}}})
    assert.deepEqual(result.output,['1','2','3'],engine)
  }
})

test('JIT-11: instantánea se conserva dentro de Intenta y Según', () => {
  const print:import('../src/ismacode/types.js').Instruction={kind:'print',text:'x',line:3}
  const cases:import('../src/ismacode/types.js').Instruction[]=[
    {kind:'try-catch',line:2,body:[print],handler:[]},
    {kind:'match',line:2,subject:{kind:'literal',value:1},cases:[{pattern:{kind:'default'},body:[print],line:2}]},
  ]
  for(const body of cases) for(const engine of ['jit','interpreter'] as const) {
    const list:import('../src/ismacode/types.js').IsmaValue[]=[1,2,3]
    let first=true
    const program:import('../src/ismacode/types.js').Program={functions:[],instructions:[{kind:'for-each',source:{kind:'memory',name:'datos'},itemName:'x',body:[body],line:1}]}
    const result=executeProgram(program,{engine,initialMemory:new Map([['datos',list]]),write:()=>{if(first){first=false;list.shift()}}})
    assert.deepEqual(result.output,['1','2','3'],`${body.kind} ${engine}`)
  }
})

test('JIT-05: locals no inicializados no exponen centinelas en maybe-memory', () => {
  const program:import('../src/ismacode/types.js').Program={functions:[{name:'f',parameters:[],line:1,body:[
    {kind:'condition',line:2,condition:{kind:'truthy',value:{kind:'literal',value:false}},body:[{kind:'store',name:'x',value:{kind:'literal',value:7},line:2}],otherwise:[]},
    {kind:'return',value:{kind:'maybe-memory',name:'x',raw:'x'},line:3},
  ]}],instructions:[{kind:'store',name:'resultado',value:{kind:'call',name:'f',arguments:[]},line:4}]}
  for(const engine of ['interpreter','jit'] as const){
    const result=executeProgram(program,{engine,strictEngine:engine==='jit'})
    assert.equal(result.engineUsed,engine);assert.equal(result.memory.get('resultado'),'x')
    assert.equal([...result.memory.values()].some(x=>typeof x==='symbol'),false)
  }
})

test('JIT-06: tarea exterior comparte sus variables y la llamada anidada restaura las suyas', () => {
  const programs=[
    'Para f:\n secreto es 42\n Devuelve 1\nFin\nGuarda r como el resultado de f\nDime secreto',
    'Para f:\n Si falso:\n  temporal es 9\n Fin\n Devuelve temporal\nFin\nGuarda r como el resultado de f\nDime r',
    'Para interior:\n secreto es 99\n Devuelve 1\nFin\nPara exterior:\n secreto es 42\n Guarda ignorado como el resultado de interior\n Devuelve secreto\nFin\nGuarda r como el resultado de exterior\nDime r',
    'Para f:\n secreto es 42\n Devuelve 1\nFin\nGuarda r como el resultado de f',
  ]
  for(const source of programs){
    const program=parseProgram(source)
    const options={initialMemory:new Map([['temporal',23]])}
    const ast=executeProgram(program,{...options,engine:'interpreter'})
    const jit=executeProgram(program,{...options,engine:'jit',strictEngine:true})
    assert.equal(jit.engineUsed,'jit')
    assert.deepEqual(jit.output,ast.output,source)
    assert.deepEqual([...jit.memory].sort(),[...ast.memory].sort(),source)
  }
})

test('SEC-R2-09: literales AST con __proto__ son datos propios también en JIT', () => {
  const nested=JSON.parse('{"__proto__":{"contaminado":true},"constructor":{"prototype":{"alerta":true}},"x":1}') as import('../src/ismacode/types.js').IsmaValue
  const program:import('../src/ismacode/types.js').Program={functions:[],instructions:[
    {kind:'store',name:'dato',value:{kind:'literal',value:nested},line:1},
    {kind:'store',name:'serializado',value:{kind:'to-json',value:{kind:'memory',name:'dato'}},line:2},
  ]}
  const ast=executeProgram(program,{engine:'interpreter'})
  const jit=executeProgram(program,{engine:'jit',strictEngine:true})
  assert.equal(jit.memory.get('serializado'),ast.memory.get('serializado'))
  const value=jit.memory.get('dato') as Record<string,unknown>
  assert.equal(Object.hasOwn(value,'__proto__'),true)
  assert.equal(Object.getPrototypeOf(value),Object.prototype)
  assert.equal(({} as {contaminado?:unknown}).contaminado,undefined)
})

test('SEC-R2-09: mutar y leer campos especiales preserva datos sin contaminar prototipos', () => {
  type Instruction=import('../src/ismacode/types.js').Instruction
  const instructions:Instruction[]=[
    {kind:'store',name:'obj',value:{kind:'object',fields:[]},line:1},
    {kind:'add-field',name:'obj',field:'__proto__',value:{kind:'literal',value:1},line:2},
    {kind:'add-field',name:'obj',field:'constructor',value:{kind:'literal',value:2},line:3},
    {kind:'set-field',name:'obj',field:'__proto__',value:{kind:'literal',value:3},line:4},
    {kind:'store',name:'valor',value:{kind:'field',source:{kind:'memory',name:'obj'},field:'__proto__'},line:5},
  ]
  for(const engine of ['interpreter','jit'] as const){
    const result=executeProgram({functions:[],instructions},{engine,strictEngine:engine==='jit'})
    assert.equal(result.memory.get('valor'),3)
    const obj=result.memory.get('obj') as Record<string,unknown>
    assert.equal(Object.getPrototypeOf(obj),null);assert.equal(obj.constructor,2)
    assert.equal(({} as {contaminado?:unknown}).contaminado,undefined)
  }
})

test('JIT-R2-09: JSON válido e inválido usan el helper canónico en ambos motores',()=>{
  const fromJson=(text:string)=>({kind:'from-json' as const,value:{kind:'literal' as const,value:text}})
  const valid:import('../src/ismacode/types.js').Program={functions:[],instructions:[
    {kind:'store',name:'dato',value:fromJson('{"a":1}'),line:1},
    {kind:'print',text:'dato',line:2},
  ]}
  for(const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(valid,{engine,strictEngine:engine==='jit'}).output,['{"a":1}'])

  const invalid:import('../src/ismacode/types.js').Program={functions:[],instructions:[
    {kind:'store',name:'dato',value:fromJson('{mal JSON}'),line:7},
  ]}
  const errors=(['interpreter','jit'] as const).map(engine=>{
    try {executeProgram(invalid,{engine,strictEngine:engine==='jit'});return null}
    catch(error){return {name:(error as Error).name,message:(error as Error).message}}
  })
  assert.deepEqual(errors,[
    {name:'IsmaError',message:'El texto no contiene JSON válido.'},
    {name:'IsmaError',message:'El texto no contiene JSON válido.'},
  ])
})

test('JIT-R2-05: serialización y texto de gran tamaño aplican el mismo límite en ambos motores',()=>{
  const objects=Object.fromEntries(Array.from({length:9000},(_,i)=>['campo'+i,'x'.repeat(60)]))
  const programs:import('../src/ismacode/types.js').Program[]=[
    {functions:[],instructions:[{kind:'store',name:'json',value:{kind:'to-json',value:{kind:'memory',name:'datos'}},line:1}]},
    {functions:[],instructions:[{kind:'print',text:'x'.repeat(500001),line:1}]},
  ]
  for(const program of programs){
    const results=['interpreter','jit'].map(engine=>{try{executeProgram(program,{engine:engine as 'interpreter'|'jit',strictEngine:engine==='jit',initialMemory:new Map([['datos',objects]])});return 'ok'}catch(error){return (error as Error).name}})
    assert.equal(results[0],results[1],JSON.stringify(results))
  }
})

test('SEC-R2-09: literales AST externos conservan valores especiales y referencias en JIT',()=>{
  type Program=import('../src/ismacode/types.js').Program
  const data={cero:-0,infinito:Infinity,nan:NaN,interior:[-0,Infinity]}
  const program:Program={functions:[],instructions:[{kind:'store',name:'dato',value:{kind:'literal',value:data},line:1}]}
  for(const engine of ['interpreter','jit'] as const){
    const result=executeProgram(program,{engine,strictEngine:engine==='jit'})
    const obj=result.memory.get('dato') as typeof data
    assert.ok(Object.is(obj.cero,-0));assert.equal(obj.infinito,Infinity);assert.ok(Number.isNaN(obj.nan));assert.ok(Object.is(obj.interior[0],-0))
  }
})

test('JIT-R2-05: límites de texto y JSON coinciden en el borde para ambos motores',()=>{
  const make=(size:number)=>new Map([['dato','x'.repeat(size)]])
  for(const size of [499_998,500_000,500_001]){
    const programs:import('../src/ismacode/types.js').Program[]=[
      {functions:[],instructions:[{kind:'print',text:'"{dato}"',line:1}]},
      {functions:[],instructions:[{kind:'store',name:'json',value:{kind:'to-json',value:{kind:'memory',name:'dato'}},line:1}]},
    ]
    for(const program of programs){
      const results=(['interpreter','jit'] as const).map(engine=>{
        try {const result=executeProgram(program,{engine,strictEngine:engine==='jit',initialMemory:make(size)});return {ok:true,value:result.output[0] ?? result.memory.get('json')}}
        catch(error){return {ok:false,sandbox:error instanceof IsmaSandboxError}}
      })
      assert.deepEqual(results[0],results[1],`size=${size}, ${program.instructions[0].kind}`)
    }
  }
})

test('JIT-R2-05: las rutas de Dime comparten interpolación, exactitud de campos y errores',()=>{
  const program=parseProgram([
    'Dime "{usuario}"',
    'Dime "{objeto.Café}"',
    'Dime "{el campo Café de objeto}"',
    'Dime el campo Café de objeto',
    'Dime los campos de objeto',
    'Dime cuántos campos hay en objeto',
    'Dime el primer elemento de lista',
    'Dime el último elemento de lista',
    'Dime el elemento 2 de lista',
    'Dime cuántos elementos hay en lista',
    'Dime "literal \\{usuario\\}"',
  ].join('\n'))
  const initialMemory=new Map<string,import('../src/ismacode/types.js').IsmaValue>([
    ['usuario','Ada'],['objeto',{'Café':1,cafe:2}],['lista',[3,8]],
  ])
  const ast=executeProgram(program,{engine:'interpreter',initialMemory})
  const jit=executeProgram(program,{engine:'jit',strictEngine:true,initialMemory})
  assert.deepEqual(jit.output,ast.output)
  assert.equal(ast.output[1],'1')
  assert.equal(ast.output[2],'1')
  assert.equal(ast.output[3],'1')
  assert.equal(ast.output[10],'literal {usuario}')

  const outcome=(source:string,value?:import('../src/ismacode/types.js').IsmaValue)=>{
    const parsed=parseProgram(source)
    return (engine:'interpreter'|'jit')=>{
      try {return {ok:true,output:executeProgram(parsed,{engine,strictEngine:engine==='jit',initialMemory:value===undefined?undefined:new Map([['dato',value]])}).output}}
      catch(error){return {ok:false,name:(error as Error).name,message:(error as Error).message}}
    }
  }
  const failures:Array<{source:string;value:import('../src/ismacode/types.js').IsmaValue|undefined;message:string}>=[
    {source:'Dime "{ausente}"',value:undefined,message:"Todavía no has guardado 'ausente'."},
    {source:'Dime "{el campo no-existe de dato}"',value:{otro:1},message:"Los datos JSON no tienen el campo 'no-existe'."},
    {source:'Dime "{dato}{dato}"',value:'x'.repeat(300_000),message:'El texto supera el límite seguro.'},
    {source:'Dime dato',value:'x'.repeat(500_001),message:'El texto supera el límite seguro de 500000 caracteres.'},
  ]
  for(const item of failures){
    const run=outcome(item.source,item.value)
    const astResult=run('interpreter')
    const jitResult=run('jit')
    assert.deepEqual(jitResult,astResult,item.source)
    assert.equal(astResult.ok,false,item.source)
    if(!astResult.ok) assert.equal(astResult.message,item.message,item.source)
  }
})

test('SEC-R2-09: literales AST cíclicos no se serializan al compilar y no se alteran',()=>{
  type Value=import('../src/ismacode/types.js').IsmaValue
  const arr:Value[]=[];arr.push(arr)
  const program:import('../src/ismacode/types.js').Program={functions:[],instructions:[{kind:'store',name:'a',value:{kind:'literal',value:arr},line:1}]}
  for(const engine of ['interpreter','jit'] as const){
    const result=executeProgram(program,{engine,strictEngine:engine==='jit'});const found=result.memory.get('a') as Value[]
    assert.equal(found,arr);assert.equal(found[0],found)
  }
})

test('JIT-03/JIT-R2-02: inserciones de listas preservan instantáneas en contenedores',()=>{
  const sources=[
    'a es [1]\nb es []\nAñade a a b\nAñade 2 a a\nGuarda j como en JSON b\nDime j',
    'a es [1]\nb es [a]\nAñade 2 a a\nGuarda j como en JSON b\nDime j',
    'a es [1]\nb es un objeto con k: a\nAñade 2 a a\nGuarda j como en JSON b\nDime j',
    'a es [1]\nb es un objeto con k: 0\nActualiza el campo k de b a a\nAñade 2 a a\nGuarda j como en JSON b\nDime j',
    'a es [1]\nb es un objeto con z: 0\nAñade el campo k a b con el valor a\nAñade 2 a a\nGuarda j como en JSON b\nDime j',
  ]
  for(const [i,source] of sources.entries()){
    const p=parseProgram(source),ast=executeProgram(p,{engine:'interpreter'}),jit=executeProgram(p,{engine:'jit',strictEngine:true})
    assert.deepEqual(jit.output,ast.output,`caso ${i}`)
    assert.match(ast.output[0],/\[1\]/)
  }
})

test('JIT-09: errores ajenos al lenguaje no revelan detalles del host en Si falla',()=>{
  const source='Intenta:\n Dime "causa error"\nSi falla con problema:\n Dime problema\nFin'
  for(const engine of ['interpreter','jit'] as const){
    let called=false
    const result=executeProgram(parseProgram(source),{engine,strictEngine:engine==='jit',write:()=>{if(!called){called=true;throw Error('SECRETO-DE-VM stack interno')}}})
    assert.equal(result.output.length,2)
    assert.doesNotMatch(result.output[1],/SECRETO|stack interno/)
    assert.match(result.output[1],/error interno/i)
  }
})

test('JIT-10: el límite temporal se consulta sin esperar 4096 pasos',()=>{
  const program:import('../src/ismacode/types.js').Program={functions:[],instructions:[{
    kind:'repeat',times:{kind:'literal',value:1000},body:[],line:1,
  }]}
  const originalNow=Date.now
  let tick=0
  try {
    Date.now=()=>tick++
    assert.throws(()=>executeProgram(program,{engine:'jit',strictEngine:true,maxTimeMs:1}),error=>error instanceof IsmaSandboxError&&/tiempo/i.test(error.message))
  } finally {Date.now=originalNow}
})

test('JIT-10: detecta el exceso al terminar una operación costosa antes de ejecutar la siguiente', () => {
  const program: import('../src/ismacode/types.js').Program = {
    functions: [], instructions: [
      { kind: 'print', text: '"lento"', line: 9 },
      { kind: 'print', text: '"no debe ejecutarse"', line: 10 },
    ],
  }
  const originalNow = Date.now
  let now = 1_000
  const writes: string[] = []
  try {
    Date.now = () => now
    assert.throws(
      () => executeProgram(program, {
        engine: 'jit', strictEngine: true, maxTimeMs: 5,
        write: text => { writes.push(text); if (writes.length === 1) now += 10 },
      }),
      error => error instanceof IsmaSandboxError && /tiempo/i.test(error.message),
    )
    assert.deepEqual(writes, ['lento'], 'el límite debe impedir el siguiente efecto al volver de la operación costosa')
  } finally { Date.now = originalNow }
})

test('JIT-10: la memoria se sincroniza en finally al fallar la ejecución generada', () => {
  const unit = compileProgramToJit({
    functions: [], instructions: [
      { kind: 'store', name: 'x', value: { kind: 'literal', value: 7 }, line: 1 },
      { kind: 'throw-error', message: { kind: 'literal', value: 'fallo' }, line: 2 },
    ],
  })
  assert.ok(unit)
  const unset = Symbol('test-unset')
  const synced: Array<Array<unknown>> = []
  const runtime = {
    literals: unit.literals,
    UNSET: unset,
    initValues: unit.slotNames.map(() => unset),
    maxSteps: 100,
    maxTimeMs: undefined,
    startTime: Date.now(),
    output: [],
    outMemory: new Map(),
    slotNames: unit.slotNames,
    shared: new WeakSet(),
    stepLimit: (line: number): never => { throw new Error(`pasos ${line}`) },
    timeLimit: (line: number): never => { throw new Error(`tiempo ${line}`) },
    syncMemory: (values: unknown[]) => { synced.push([...values]) },
    throwMsg: (value: unknown): never => { throw new Error(String(value)) },
  }
  assert.throws(() => unit.fn(runtime as never), /fallo/)
  assert.equal(synced.length, 1)
  assert.equal(synced[0][unit.slotNames.indexOf('x')], 7)
})

test('JIT-12: memoria inicial anidada y nombres de APIs usan slots aislados',()=>{
  for(const name of ['fetch','abortcontroller','structuredclone']){
    const result=executeProgram(parseProgram(`${name} es 7\nDime ${name}`),{engine:'jit',strictEngine:true})
    assert.equal(result.engineUsed,'jit')
    assert.deepEqual(result.output,['7'],name)
  }
  const missing:import('../src/ismacode/types.js').Program={functions:[],instructions:[{kind:'call',name:'fetch',arguments:[],line:1}]}
  assert.throws(()=>executeProgram(missing,{engine:'jit',strictEngine:true}),/No existe la tarea 'fetch'/i)
})
