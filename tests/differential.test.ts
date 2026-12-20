import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import {serialize} from 'node:v8'
import {executeProgram,exportProgramToJavaScript,parseProgram} from '../src/ismacode/interpreter.js'
import type {ConditionNode,Expression,Instruction,IsmaValue,Program} from '../src/ismacode/types.js'

// semilla fija para repetir el mismo caso si algo falla en ci.
let state = 0x5eed1234
function random(limit:number):number { state = (Math.imul(state,1664525) + 1013904223) >>> 0; return state % limit }
const lit=(value:number):Expression=>({kind:'literal',value})
const ref=(name:string):Expression=>({kind:'memory',name})

// este segundo generador mezcla expresiones, errores y control de flujo.
let fuzzState=0x12345678
function fuzzRandom(limit:number):number { fuzzState=(Math.imul(fuzzState,1664525)+1013904223)>>>0; return fuzzState%limit }
function fuzzPick<T>(values:readonly T[]):T { return values[fuzzRandom(values.length)] }
const fuzzNames=['a','b','x','y','tmp','i','dato','resultado','valor'] as const
function fuzzValue(depth=0):IsmaValue {
  const kinds=['num','str','bool','null',...(depth<2?['list','object']:[])] as const
  switch(fuzzPick(kinds)) {
    case 'num': return fuzzRandom(21)-10
    case 'str': return fuzzPick(['','x','ñ','Café','a,b','ok'])
    case 'bool': return !!fuzzRandom(2)
    case 'null': return null
    case 'list': return Array.from({length:fuzzRandom(4)},()=>fuzzValue(depth+1))
    case 'object': {
      const value:Record<string,IsmaValue>=Object.create(null) as Record<string,IsmaValue>
      const keys=['x','y','ñ']
      for(let i=0,count=fuzzRandom(3);i<count;i++) value[keys[i]]=fuzzValue(depth+1)
      return value
    }
    default: throw new Error('Tipo de valor aleatorio desconocido.')
  }
}
function fuzzExpression(depth=0):Expression {
  if(depth>2||fuzzRandom(4)===0) return {kind:'literal',value:fuzzValue()}
  switch(fuzzPick(['memory','calc','list','object','count','index','field','transform','json'] as const)) {
    case 'memory': return {kind:'maybe-memory',name:fuzzPick(fuzzNames),raw:fuzzPick(fuzzNames)}
    case 'calc': return {kind:'calculation',left:{kind:'literal',value:fuzzRandom(10)},operator:fuzzPick(['sumar','restar','multiplicar'] as const),right:{kind:'literal',value:fuzzRandom(10)}}
    case 'list': return {kind:'list',items:[fuzzExpression(depth+1),fuzzExpression(depth+1)]}
    case 'object': return {kind:'object',fields:[{name:'x',value:fuzzExpression(depth+1)}]}
    case 'count': return {kind:'count',value:fuzzExpression(depth+1),target:fuzzPick(['list','object'] as const)}
    case 'index': return {kind:'index',source:{kind:'list',items:[lit(1),lit(2)]},position:lit(fuzzPick([1,2,3]))}
    case 'field': return {kind:'field',source:{kind:'object',fields:[{name:'x',value:lit(1)}]},field:'x'}
    case 'transform': return {kind:'transform',operation:fuzzPick(['mayusculas','minusculas','longitud'] as const),value:fuzzExpression(depth+1)}
    case 'json': return {kind:'to-json',value:fuzzExpression(depth+1)}
  }
}
function fuzzCondition(depth=0):ConditionNode {
  if(depth>1||fuzzRandom(4)===0) return {kind:'compare',left:fuzzExpression(),operator:fuzzPick(['igual','distinto','mayor','menor','mayor-o-igual','menor-o-igual','contiene','no-contiene','esta-vacio','no-esta-vacio'] as const),right:fuzzExpression()}
  switch(fuzzPick(['truthy','between','compound'] as const)) {
    case 'truthy': return {kind:'truthy',value:fuzzExpression(),negated:!!fuzzRandom(2)}
    case 'between': return {kind:'between',value:fuzzExpression(),min:lit(0),max:lit(5)}
    case 'compound': return {kind:'compound',operator:fuzzPick(['y','o'] as const),left:fuzzCondition(depth+1),right:fuzzCondition(depth+1)}
  }
}
function fuzzInstruction(depth=0):Instruction {
  const kind=fuzzPick(depth>1?['store','change','append','remove','print','condition'] as const:['store','change','append','remove','print','condition','repeat','for-each','range-loop','try-catch','match'] as const)
  switch(kind) {
    case 'store': return {kind,name:fuzzPick(fuzzNames),value:fuzzExpression(),line:1}
    case 'change': return {kind,name:fuzzPick(fuzzNames),operator:fuzzPick(['sumar','restar','multiplicar'] as const),value:lit(fuzzRandom(4)),line:1}
    case 'append': return {kind,name:fuzzPick(fuzzNames),value:fuzzExpression(),line:1}
    case 'remove': return {kind,name:fuzzPick(fuzzNames),value:fuzzExpression(),line:1}
    case 'print': return {kind,text:fuzzPick(['"hola"','"{a}"','a','"{el valor de tmp}"']),line:1}
    case 'condition': return {kind,condition:fuzzCondition(),body:Array.from({length:fuzzRandom(3)},()=>fuzzInstruction(depth+1)),otherwise:Array.from({length:fuzzRandom(2)},()=>fuzzInstruction(depth+1)),line:1}
    case 'repeat': return {kind,times:lit(fuzzRandom(3)),body:Array.from({length:fuzzRandom(3)},()=>fuzzInstruction(depth+1)),line:1}
    case 'for-each': return {kind,source:{kind:'list',items:[lit(1),lit(2)]},itemName:fuzzPick(fuzzNames),body:Array.from({length:fuzzRandom(3)},()=>fuzzInstruction(depth+1)),line:1}
    case 'range-loop': return {kind,from:lit(1),to:lit(2),itemName:fuzzPick(fuzzNames),body:Array.from({length:fuzzRandom(3)},()=>fuzzInstruction(depth+1)),line:1}
    case 'try-catch': return {kind,body:[{kind:'throw-error',message:{kind:'literal',value:'x'},line:1}],handler:Array.from({length:fuzzRandom(2)},()=>fuzzInstruction(depth+1)),errorName:fuzzPick(fuzzNames),line:1}
    case 'match': return {kind,subject:fuzzExpression(),cases:[{pattern:{kind:'default'},body:Array.from({length:fuzzRandom(2)},()=>fuzzInstruction(depth+1)),line:1}],line:1}
  }
}
function makeFuzzProgram():Program {
  return {functions:[],instructions:Array.from({length:1+fuzzRandom(6)},()=>fuzzInstruction())}
}
function makeExportFuzzProgram():Program {
  const operators=['igual','distinto','mayor','menor','mayor-o-igual','menor-o-igual','contiene','no-contiene','contiene-exacto','no-contiene-exacto','tiene-campo','no-tiene-campo','empieza-por','termina-en','esta-vacio','no-esta-vacio'] as const
  return {functions:[],instructions:[
    {kind:'store',name:'a',value:{kind:'literal',value:fuzzValue()},line:1},
    {kind:'store',name:'b',value:{kind:'literal',value:fuzzValue()},line:2},
    {kind:'condition',line:3,condition:{kind:'compare',left:ref('a'),operator:fuzzPick(operators),right:ref('b')},body:[{kind:'print',text:'"true"',line:3}],otherwise:[{kind:'print',text:'"false"',line:3}]},
    {kind:'print',text:'a',line:4},
    {kind:'print',text:'b',line:5},
  ]}
}
function errorMessage(error:unknown):string {
  if(error instanceof Error)return error.message
  if(error&&typeof error==='object'&&'message' in error&&typeof error.message==='string')return error.message
  return String(error)
}
function exportOutcome(program:Program):string {
  try {
    const output:string[]=[]
    vm.runInNewContext(exportProgramToJavaScript(structuredClone(program)),{console:{log:(value:unknown)=>output.push(String(value))}},{timeout:1000})
    return JSON.stringify({ok:true,out:output})
  } catch(error) { return JSON.stringify({ok:false,error:errorMessage(error)}) }
}
function interpreterOutcome(program:Program):string {
  try { return JSON.stringify({ok:true,out:executeProgram(structuredClone(program),{engine:'interpreter'}).output}) }
  catch(error) { return JSON.stringify({ok:false,error:errorMessage(error)}) }
}
function fuzzOutcome(program:Program,engine:'interpreter'|'jit'):string {
  try {
    const result=executeProgram(structuredClone(program),{engine,strictEngine:engine==='jit'})
    const memory=[...result.memory].sort(([left],[right])=>left.localeCompare(right))
    return JSON.stringify({ok:true,out:result.output,mem:serialize(memory).toString('base64')})
  } catch(error) {
    const value=error instanceof Error?{name:error.name,msg:error.message}:{name:typeof error,msg:String(error)}
    return JSON.stringify({ok:false,...value})
  }
}
function makeProgram():Program {
  const start=random(201)-100, delta=random(21)-10, length=random(7), rhs=random(101)-50
  const op=(['sumar','restar','multiplicar'] as const)[random(3)]
  const comparison=(['igual','distinto','mayor','menor','mayor-o-igual','menor-o-igual'] as const)[random(6)]
  const instructions:Instruction[]=[
    {kind:'store',name:'x',value:lit(start),line:1},
    {kind:'store',name:'y',value:lit(rhs),line:2},
    {kind:'store',name:'lista',value:{kind:'list',items:[]},line:3},
    {kind:'repeat',times:lit(length),line:4,body:[
      {kind:'change',name:'x',operator:op,value:lit(delta),line:5},
      {kind:'append',name:'lista',value:ref('x'),line:6},
    ]},
    {kind:'condition',line:7,condition:{kind:'compare',left:ref('x'),operator:comparison,right:ref('y')},
      body:[{kind:'change',name:'y',operator:'sumar',value:lit(1),line:8}],
      otherwise:[{kind:'change',name:'y',operator:'restar',value:lit(1),line:9}]},
    {kind:'print',text:'"{x}|{y}|{lista}"',line:10},
  ]
  return {functions:[],instructions}
}

test('EXP-R3-02: 5000 comparaciones y valores mixtos coinciden con el JS exportado', () => {
  fuzzState=0xe77f2026
  for(let i=0;i<5000;i++) {
    const program=makeExportFuzzProgram()
    assert.equal(exportOutcome(program),interpreterOutcome(program),`caso exportado ${i}`)
  }
})

test('EXP-R3-02: la paridad exportada conserva los mensajes de error de tiene-campo', () => {
  const cases=[
    {left:lit(1),right:{kind:'literal',value:'x'} as Expression,message:'Solo un objeto puede tener campos.'},
    {left:{kind:'object',fields:[{name:'x',value:lit(1)}]} as Expression,right:lit(1),message:'El nombre del campo debe ser un texto.'},
  ]
  for(const operator of ['tiene-campo','no-tiene-campo'] as const) for(const item of cases) {
    const program:Program={functions:[],instructions:[{
      kind:'condition',line:7,condition:{kind:'compare',left:item.left,operator,right:item.right},body:[],otherwise:[],
    }]}
    const expected=JSON.stringify({ok:false,error:item.message})
    assert.equal(interpreterOutcome(program),expected,`${operator}: intérprete`)
    assert.equal(exportOutcome(program),expected,`${operator}: exportador`)
  }
})

test('EXP-R3-02: errores al leer campos coinciden entre intérprete y exportador',()=>{
  const make=(value:Expression,field:string):Program=>({functions:[],instructions:[
    {kind:'store',name:'dato',value,line:1},
    {kind:'print',text:`"{dato.${field}}"`,line:2},
  ]})
  const cases=[
    {program:make({kind:'object',fields:[{name:'x',value:lit(1)}]},'no-existe'),message:"Los datos JSON no tienen el campo 'no-existe'."},
    {program:make({kind:'object',fields:[{name:'café',value:lit(1)},{name:'Cafe',value:lit(2)}]},'CAFE'),message:"El campo 'CAFE' es ambiguo porque aparece con distintas mayúsculas o tildes."},
    {program:make(lit(1),'x'),message:'Solo los datos JSON con campos permiten consultar un campo.'},
  ]
  for(const item of cases){
    const expected=JSON.stringify({ok:false,error:item.message})
    assert.equal(interpreterOutcome(item.program),expected,'intérprete')
    assert.equal(exportOutcome(item.program),expected,'exportador')
  }
})

test('JIT-R2-08: 5000 AST deterministas comparan resultado, memoria y errores AST/JIT', () => {
  fuzzState=0x12345678
  for(let i=0;i<5000;i++) {
    const program=makeFuzzProgram()
    assert.equal(fuzzOutcome(program,'jit'),fuzzOutcome(program,'interpreter'),`caso AST ${i}`)
  }
})

test('JIT-R2-08: 5000 programas deterministas coinciden en salida y memoria AST/JIT', () => {
  state=0x5eed1234
  for(let i=0;i<5000;i++) {
    const program=makeProgram()
    const ast=executeProgram(program,{engine:'interpreter'})
    const jit=executeProgram(program,{engine:'jit',strictEngine:true})
    assert.deepEqual(jit.output,ast.output,`salida caso ${i}`)
    assert.deepEqual([...jit.memory].sort(),[...ast.memory].sort(),`memoria caso ${i}`)
  }
})

test('JIT-R2-08: Dime "{tmp}" top-level coincide tras crear la variable en una tarea', () => {
  const program=parseProgram(`Para crea:
 Guarda tmp como 42
 Devuelve 0
Fin
Guarda resultado como el resultado de crea
Dime "{tmp}"`)
  for(const engine of ['interpreter','jit'] as const) {
    const result=executeProgram(program,{engine,strictEngine:engine==='jit'})
    assert.deepEqual(result.output,['42'],engine)
    assert.equal(result.memory.get('tmp'),42,engine)
  }
  const missing=parseProgram('Dime "{tmp}"')
  for(const engine of ['interpreter','jit'] as const)
    assert.throws(()=>executeProgram(missing,{engine,strictEngine:engine==='jit'}),/Todavía no has guardado 'tmp'/,engine)
})

test('JIT-R2-08: quitar de un valor no-lista falla antes de evaluar el valor a quitar', () => {
  const program:Program={functions:[],instructions:[
    {kind:'store',name:'b',value:{kind:'literal',value:'texto'},line:1},
    {kind:'remove',name:'b',value:{kind:'index',source:{kind:'list',items:[lit(1),lit(2)]},position:lit(3)},line:2},
  ]}
  for(const engine of ['interpreter','jit'] as const)
    assert.throws(()=>executeProgram(program,{engine,strictEngine:engine==='jit'}),/'b' no es una lista/i,engine)
})

test('EXP-R3-02: 250 programas deterministas coinciden con el subconjunto JS exportado', () => {
  state=0x5eed1234
  for(let i=0;i<250;i++) {
    const program=makeProgram(), output:string[]=[]
    vm.runInNewContext(exportProgramToJavaScript(program),{console:{log:(value:unknown)=>output.push(String(value))}},{timeout:1000})
    assert.deepEqual(output,executeProgram(program,{engine:'interpreter'}).output,`caso ${i}`)
  }
})

test('EXP-R3-02: 10000 AST generados con semilla fija coinciden en resultado o error', () => {
  fuzzState=0x3b2026
  for(let i=0;i<10000;i++) {
    const program=makeFuzzProgram()
    assert.equal(exportOutcome(program),interpreterOutcome(program),`caso EXP generado ${i}: ${JSON.stringify(program)}`)
  }
})

test('JIT-06: 384 combinaciones de ámbitos y memoria inicial coinciden en ambos motores', () => {
  let cases=0
  for(const first of ['x','aux','parámetro']) for(const second of ['x','otra'])
  for(const value of [0,1,2,3,4,5,6,8]) for(const condition of [true,false])
  for(const nested of [true,false]) for(const initial of [true,false]) {
    const literal=(v:number|boolean):Expression=>({kind:'literal',value:v})
    const inner:Program['functions'][number]={name:'interior',parameters:[],line:1,body:[{kind:'store',name:second,value:literal(value+10),line:2},{kind:'return',value:literal(1),line:3}]}
    const body:Instruction[]=[{kind:'condition',condition:{kind:'truthy',value:literal(condition)},line:5,body:[{kind:'store',name:first,value:literal(value),line:6}],otherwise:[]}]
    if(nested)body.push({kind:'call',name:'interior',arguments:[],line:7})
    body.push({kind:'return',value:{kind:'maybe-memory',name:first,raw:first},line:8})
    const program:Program={functions:[inner,{name:'exterior',parameters:[],body,line:4}],instructions:[{kind:'store',name:'resultado',value:{kind:'call',name:'exterior',arguments:[]},line:9}]}
    const initialMemory=initial?new Map<string,import('../src/ismacode/types.js').IsmaValue>([[first,55],[second,66]]):undefined
    const ast=executeProgram(program,{engine:'interpreter',initialMemory})
    const jit=executeProgram(program,{engine:'jit',strictEngine:true,initialMemory})
    assert.deepEqual([...jit.memory].sort(),[...ast.memory].sort(),`caso ${cases}`)
    cases++
  }
  assert.equal(cases,384)
})
