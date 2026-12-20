import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { executeProgram, exportProgramToJavaScript, parseProgram } from '../src/ismacode/interpreter.js'
import { normalizeText } from '../src/ismacode/text.js'

test('PAR-R3-01: ejemplo gráfico conserva título y etiqueta correctos', () => {
  const source = 'Crea un gráfico de barras llamado "Uso por plataforma" con datos Termux: 95, Linux: 90, Windows: 88, macOS: 85'
  const result = executeProgram(parseProgram(source))
  const chart = result.artifacts?.find(item => item.kind === 'chart')
  assert.ok(chart && chart.kind === 'chart')
  assert.equal(chart.title, 'Uso por plataforma')
  assert.deepEqual(chart.items.map(item => item.label), ['Termux', 'Linux', 'Windows', 'macOS'])
  const previous = executeProgram(parseProgram('Crea un gráfico de barras "Notas" con Ana: 5'))
  assert.equal(previous.artifacts![0].kind, 'chart')
  assert.equal((previous.artifacts![0] as typeof chart).title, 'Notas')
})

test('PAR-12: aritmética encadenada respeta precedencia, paréntesis y campos anidados', () => {
  const source='Guarda x como 2 más 3 por 4\nGuarda y como (2 más 3) por 4\nGuarda z como 20 dividido entre 2 más 3\nGuarda objeto como un objeto con nivel: un objeto con valor: 7\nGuarda a como objeto.nivel.valor\nDime "{x}|{y}|{z}|{a}"'
  const program=parseProgram(source)
  for (const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(program,{engine,strictEngine:true}).output,['14|20|13|7'],engine)
  const output:string[]=[]
  vm.runInNewContext(exportProgramToJavaScript(program),{console:{log:(value:unknown)=>output.push(String(value))}},{timeout:1000})
  assert.deepEqual(output,['14|20|13|7'])
  assert.throws(()=>parseProgram('Guarda x como (2 más 3'),/paréntesis/i)
})

test('PAR-12: interpolar un campo anidado coincide en intérprete, JIT y exportador',()=>{
  const program=parseProgram('objeto es un objeto con nivel: un objeto con valor: 7\nDime "{objeto.nivel.valor}"')
  for(const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(program,{engine,strictEngine:true}).output,['7'],engine)
  const output:string[]=[]
  vm.runInNewContext(exportProgramToJavaScript(program),{console:{log:(value:unknown)=>output.push(String(value))}},{timeout:1000})
  assert.deepEqual(output,['7'])
})

test('PAR-R3-02 y 03: nombres de evento y archivos con comillas emparejadas', () => {
  for (const verb of ['Emite', 'Dispara', 'Publica']) {
    const program = parseProgram(`${verb} el evento "actualizacion"`)
    assert.equal(program.instructions[0].kind, 'event-emit')
    if (program.instructions[0].kind === 'event-emit') assert.equal(program.instructions[0].eventName, 'actualizacion')
  }
  const program = parseProgram("Lee el archivo 'datos.txt' como datos\nEscribe en el archivo 'salida.txt' el valor de datos\nEscribe datos en el archivo 'otra.txt'")
  assert.deepEqual(program.instructions.map(i => 'path' in i ? i.path : null), ['datos.txt', 'salida.txt', 'otra.txt'])
  const memory = new Map<string, string>([['datos.txt', 'contenido']])
  executeProgram(program, { files: { readText: p => memory.get(p)!, writeText: (p, s) => { memory.set(p, s) } } })
  assert.equal(memory.get('salida.txt'), 'contenido')
  assert.equal(memory.get('otra.txt'), 'contenido')
})

test('PAR-R2-10: eñe compuesta y descompuesta se normalizan igual sin convertirse en ene', () => {
  assert.equal(normalizeText('an\u0303o'), normalizeText('año'))
  assert.notEqual(normalizeText('an\u0303o'), normalizeText('ano'))
  assert.equal(normalizeText('MAN\u0303ANA'), normalizeText('mañana'))
})

test('PAR-R2-01 y 02: Repite una vez y Haz que asigna sin confundirse con llamada', () => {
  for (const source of ['Repite 1 vez:\n Dime "una"\nFin', 'Repite 1 vez Dime "una"', 'Haz esto 1 vez:\n Dime "una"\nFin']) {
    assert.deepEqual(executeProgram(parseProgram(source)).output, ['una'])
  }
  assert.throws(() => parseProgram('Repite 1 vece:\n Dime "una"\nFin'))
  const result = executeProgram(parseProgram('Haz que puntos sea 5\nDime puntos'))
  assert.deepEqual(result.output, ['5'])
})

test('PAR-R3-03: llaves escapadas son literales en ambos motores', () => {
  const source = 'x es 7\nDime "valor {x}, literal \\{x\\}, llave \\} y \\{"'
  for (const engine of ['interpreter', 'jit'] as const) {
    assert.deepEqual(executeProgram(parseProgram(source), { engine }).output, ['valor 7, literal {x}, llave } y {'])
  }
})

test('PAR-01/02: literales con operadores y espacios no se interpretan como cálculos', () => {
  const cases: Array<[string,string]> = [['uno más dos','uno más dos'],['hola por favor','hola por favor'],['1 más 2 más 3','1 más 2 más 3']]
  for (const [input,expected] of cases) for (const engine of ['interpreter','jit'] as const) {
    const result = executeProgram(parseProgram(`s es "${input}"\nDime s`), {engine})
    assert.deepEqual(result.output, [expected])
  }
  assert.deepEqual(executeProgram(parseProgram('x es 10    más    5\nDime x'), {engine:'interpreter'}).output,['15'])
})

test('PAR-03/04/05: comillas se respetan en condiciones, transformaciones y listas', () => {
  const source = 't es "a > b"\nSi t es igual a "a > b":\n Dime "sí"\nFin\ns es en mayúsculas " café   árbol "\nDime s\nGuarda lista como una lista con "pan y queso", "hola, mundo"\nGuarda json como en JSON lista\nDime json'
  for (const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(parseProgram(source),{engine}).output, ['sí',' CAFÉ   ÁRBOL ','["pan y queso","hola, mundo"]'])
})

test('PAR-08: verdaderos y falsos literales se evalúan como booleanos en condiciones', () => {
  const program = parseProgram('Si verdadero:\n Dime "sí"\nFin\nSi falso:\n Dime "no"\nFin')
  for (const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(program,{engine}).output,['sí'])
})

test('PAR-01/03: operadores fuera de comillas conservan ambos operandos originales', () => {
  for (const engine of ['interpreter','jit'] as const) {
    assert.deepEqual(executeProgram(parseProgram('x es 2\nSi x == 2:\n Dime "número"\nFin\nt es "a > b"\nSi t == "a > b":\n Dime "texto"\nFin'), {engine}).output, ['número','texto'])
    assert.deepEqual(executeProgram(parseProgram('x es "uno" más "dos"\nDime x'), {engine}).output, ['unodos'])
    assert.throws(() => executeProgram(parseProgram('x es "uno" más 2'), {engine}), /números/i)
  }
})

test('PAR-07: conjunciones solo separan condiciones fuera de textos y rangos', () => {
  const source = 'nota es 5\nactivo es verdadero\nt es "si o no"\nSi nota está entre 1 y 10 y activo:\n Dime "rango"\nFin\nSi t es igual a "si o no" o t es igual a "x":\n Dime "texto"\nFin'
  for (const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(parseProgram(source),{engine}).output,['rango','texto'])
})

test('PAR-09 y PAR-R2-04: flechas y preposiciones dentro de textos no cortan casos ni eventos', () => {
  const source = 'x es "a -> b"\nSegún x:\n si es "a -> b" -> Dime "ok"\nFin\nCuando ocurra "ir con prisa" con dato:\n Dime dato\nFin\nEmite "ir con prisa" con 1'
  const emitted = parseProgram('Emite "ir con prisa" con 1').instructions[0]
  assert.equal(emitted?.kind, 'event-emit')
  if (emitted?.kind === 'event-emit') {
    assert.equal(emitted.eventName, 'ir con prisa')
    assert.deepEqual(emitted.payload, { kind: 'literal', value: 1 })
  }
  assert.deepEqual(executeProgram(parseProgram(source),{engine:'interpreter'}).output, ['ok','1'])
})

test('PAR-10: literales procesan escapes estándar y no aceptan comillas sueltas', () => {
  const src = String.raw`x es "línea\nsegunda\t\"ok\"\\fin"
Dime x`
  for (const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(parseProgram(src),{engine}).output, ['línea\nsegunda\t"ok"\\fin'])
  assert.throws(() => parseProgram('x es "'), /comilla|cadena|texto/i)
})

test('PAR-11: nombres largos y que terminan en años no se recortan', () => {
  const source = 'mi año es 7\nmi es 3\nx es mi año\nmi variable muy larga es verdadero\nSi mi variable muy larga:\n Dime x\nFin'
  for (const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(parseProgram(source),{engine}).output,['7'])
})

test('PAR-10: cadenas sin cerrar rechazan con claridad sin impedir operaciones entre literales', () => {
  assert.throws(() => parseProgram('x es "texto sin cierre'), /cadena|comilla/i)
  assert.throws(() => parseProgram("x es 'otro sin cierre"), /cadena|comilla/i)
  assert.deepEqual(executeProgram(parseProgram('x es "uno" más "dos"\nDime x'), {engine:'interpreter'}).output, ['unodos'])
})

test('RUN-R2-02: la sintaxis conserva mayúsculas y tildes para elegir el campo JSON exacto', () => {
  for (const engine of ['interpreter','jit'] as const) {
    const memory = new Map([['obj', {'Café':1,cafe:2}]])
    const read = executeProgram(parseProgram('Guarda x como obj.Café\nDime x'), {engine,initialMemory:memory})
    assert.deepEqual(read.output, ['1'])
    const updated = executeProgram(parseProgram('Actualiza el campo Café de obj a 7'), {engine,initialMemory:memory})
    assert.deepEqual({...updated.memory.get('obj') as object},{'Café':7,cafe:2})
    const removed = executeProgram(parseProgram('Elimina el campo Café de obj'), {engine,initialMemory:memory})
    assert.deepEqual({...removed.memory.get('obj') as object},{cafe:2})
  }
})

test('RUN-R2-02: impresión e interpolación también respetan campo exacto', () => {
  const program = parseProgram('Dime el campo Café de obj\nDime "Valor {el campo Café de obj}"')
  for (const engine of ['interpreter','jit'] as const) {
    const memory = new Map([['obj', {'Café':1,cafe:2}]])
    assert.deepEqual(executeProgram(program,{engine,initialMemory:memory}).output, ['1','Valor 1'])
  }
})

test('RUN-R2-01: Dime entrecomillado no resuelve variables ni expresiones accidentalmente', () => {
  const program = parseProgram('hola es "ADIOS"\nDime "hola"\nDime "el campo x de inexistente"\nDime hola')
  for (const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(program,{engine}).output,['hola','el campo x de inexistente','ADIOS'])
})

test('PAR-R2-10: caracteres privados no colisionan con eñes en normalización', () => {
  assert.equal(normalizeText('\uE000'), '\uE000')
  assert.equal(normalizeText('\uE001'), '\uE001')
  assert.equal(normalizeText('an\u0303o'), 'año')
  assert.notEqual(normalizeText('\uE000'), normalizeText('ñ'))
})

test('PAR-R2-06: esquemas comprueban ambos extremos inclusivos y no descartan restricciones', () => {
  const schema = 'Esquema persona:\n edad es número está entre 0 y 120\nFin\n'
  for (const value of [0, 25, 120]) {
    const program = parseProgram(`${schema}Guarda dato como un objeto con edad: ${value}\nValida dato con el esquema persona`)
    assert.doesNotThrow(() => executeProgram(program,{engine:'interpreter'}))
  }
  for (const value of [-1, 121]) {
    const program = parseProgram(`${schema}Guarda dato como un objeto con edad: ${value}\nValida dato con el esquema persona`)
    assert.throws(() => executeProgram(program,{engine:'interpreter'}), /restricción/i)
  }
  assert.throws(() => parseProgram('Esquema persona:\n edad es número algo incomprensible\nFin'), /restricci[oó]n/i)
})

test('PAR-14: modificar un AST devuelto no contamina el siguiente análisis de la misma fuente', () => {
  const source = 'valor es 7\nDime valor'
  const first = parseProgram(source)
  assert.equal(first.instructions[0].kind,'store')
  if (first.instructions[0].kind === 'store') first.instructions[0].value = {kind:'literal',value:999}
  first.instructions.push({kind:'print',text:'"extra"',line:3})
  assert.deepEqual(executeProgram(parseProgram(source),{engine:'interpreter'}).output,['7'])
})

test('PAR-14: comentarios de barra son válidos dentro de juegos', () => {
  const program=parseProgram('Crea un juego llamado "Ejemplo"\n // comentario\n Pon al jugador "Sol"\nFin')
  const game=executeProgram(program,{engine:'interpreter'}).artifacts?.[0]
  assert.ok(game?.kind === 'game')
  assert.equal(game.player.name,'Sol')
})

test('PAR-R2-15: título web con opciones entre comillas no modifica el tema', () => {
  for (const [header,title,theme] of [
    ['Crea una página web llamada "Panel con tema oscuro"','Panel con tema oscuro','claro'],
    ['Crea una página web llamada "Panel con tema oscuro" con tema claro','Panel con tema oscuro','claro'],
    ['Crea una página web llamada "Panel con tema claro" con tema oscuro','Panel con tema claro','oscuro'],
    ['Crea una página web llamada Panel con tema oscuro','Panel','oscuro'],
  ] as const) {
    const result=executeProgram(parseProgram(header+'\n Pon un texto "ok"\nFin'),{engine:'interpreter'})
    const page=result.artifacts?.[0]
    assert.ok(page?.kind === 'web')
    assert.equal(page.title,title)
    assert.equal(page.theme,theme)
  }
})

test('PAR-13: tablas de varias palabras admiten un separador explícito y comillas', () => {
  for (const source of [
    'Crea una tabla mis usuarios\nGuarda fila como un objeto con edad: 5\nInserta en la tabla mis usuarios el valor fila\nBusca en tabla mis usuarios como filas\nGuarda json como en JSON filas\nDime json',
    'Crea una tabla "mis usuarios"\nGuarda fila como un objeto con edad: 5\nInserta en la tabla "mis usuarios" fila\nBusca en tabla "mis usuarios" como filas\nGuarda json como en JSON filas\nDime json',
    'Crea una tabla usuarios\nGuarda fila como un objeto con edad: 5\nInserta en la tabla usuarios fila\nBusca en tabla usuarios como filas\nGuarda json como en JSON filas\nDime json',
  ]) assert.deepEqual(executeProgram(parseProgram(source),{engine:'interpreter'}).output,['[{"edad":5}]'])
})

test('PAR-R2-08: sujeto de está entre se evalúa una sola vez con efectos laterales', async () => {
  const source='Para leer:\n Suma 1 a contador\n Devuelve 5\nFin\ncontador es 0\nSi el resultado de leer está entre 1 y 10:\n Dime contador\nFin'
  const program=parseProgram(source)
  for (const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(program,{engine}).output,['1'],engine)
  const vm=await import('node:vm')
  const {exportProgramToJavaScript}=await import('../src/ismacode/interpreter.js')
  const output:string[]=[]
  vm.runInNewContext(exportProgramToJavaScript(program),{console:{log:(v:unknown)=>output.push(String(v))}},{timeout:1000})
  assert.deepEqual(output,['1'],'exportador')
})

test('PAR-R2-08: está entre respeta cortocircuito y comprueba extremos en orden', async () => {
  const source='Para falla:\n Lanza un error "no evaluar"\nFin\nSi 0 está entre 1 y el resultado de falla:\n Dime "mal"\nFin\nDime "bien"'
  const program=parseProgram(source)
  for (const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(program,{engine}).output,['bien'],engine)
  const vm=await import('node:vm')
  const {exportProgramToJavaScript}=await import('../src/ismacode/interpreter.js')
  const output:string[]=[]
  vm.runInNewContext(exportProgramToJavaScript(program),{console:{log:(v:unknown)=>output.push(String(v))}},{timeout:1000})
  assert.deepEqual(output,['bien'])
})

test('PAR-11: lanzar, devolver y otras sentencias no aceptan expresiones vacías', () => {
  for (const source of ['Lanza un error   ','Para f:\n Devuelve   \nFin','Emite "evento" con   ','Guarda en tabla t   ']) {
    assert.throws(()=>parseProgram(source),source)
  }
})

test('PAR-R2-11: Para cada admite expresiones y conserva cadenas originales', () => {
  for (const source of [
    'Para cada cosa en una lista con "Árbol", "dos":\n Dime cosa\nFin',
    'Para valores:\n Devuelve una lista con "Árbol", "dos"\nFin\nPara cada cosa en el resultado de valores:\n Dime cosa\nFin',
    'Recorre una lista con "Árbol", "dos" como cosa:\n Dime cosa\nFin',
  ]) for (const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(parseProgram(source),{engine}).output,['Árbol','dos'],source)
})

test('PAR-R2-11: concatena listas y admite claves dinámicas en los tres motores', async () => {
  const source='izquierda es [1, 2]\nderecha es [3, 4]\nclave es "COLOR"\nobjeto es un objeto con [clave]: "azul", otro: 5\ncombinada es izquierda más derecha\nDime combinada\nDime "{objeto.color}"'
  const program=parseProgram(source)
  const expected=['1, 2, 3, 4','azul']
  for(const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(program,{engine,strictEngine:true}).output,expected,engine)
  const vm=await import('node:vm')
  const output:string[]=[]
  vm.runInNewContext(exportProgramToJavaScript(program),{console:{log:(value:unknown)=>output.push(String(value))}},{timeout:1000})
  assert.deepEqual(output,expected)
})

test('PAR-R2-11: la concatenación respeta el límite agregado de listas', () => {
  const program=parseProgram('combinada es izquierda más derecha')
  const initialMemory=new Map<string,import('../src/ismacode/types.js').IsmaValue>([['izquierda',Array(100_000).fill(0)],['derecha',[1]]])
  for(const engine of ['interpreter','jit'] as const)
    assert.throws(()=>executeProgram(program,{engine,strictEngine:engine==='jit',initialMemory}),/lista supera el límite seguro de 100000 elementos/i,engine)
})

test('PAR-R2-11: literales concatenados y listas expresivas coinciden en los tres motores', () => {
  const source='Guarda texto como "a" más "b"\nGuarda datos como [1 más 2, [3, 4]]\nGuarda json como en JSON datos\nDime texto\nDime json'
  const program=parseProgram(source)
  const expected=['ab','[3,[3,4]]']
  for(const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(program,{engine,strictEngine:engine==='jit'}).output,expected,engine)
  const output:string[]=[]
  vm.runInNewContext(exportProgramToJavaScript(program),{console:{log:(value:unknown)=>output.push(String(value))}},{timeout:1000})
  assert.deepEqual(output,expected,'exportador')
})

test('PAR-R2-11: concatena textos en los tres motores y aplica el mismo límite', () => {
  const makeProgram = (leftLength: number, rightLength: number) => {
    const program = parseProgram('izquierda es ""\nderecha es ""\ncombinada es izquierda más derecha\nlongitud es la longitud de combinada\nDime longitud')
    const left = program.instructions[0]
    const right = program.instructions[1]
    if (left.kind !== 'store' || left.value.kind !== 'literal' || right.kind !== 'store' || right.value.kind !== 'literal')
      throw new Error('El programa de regresión debe empezar con dos textos.')
    left.value.value = 'a'.repeat(leftLength)
    right.value.value = 'b'.repeat(rightLength)
    return program
  }
  const vmOutput: string[] = []
  const exactLimit = makeProgram(250_000, 250_000)
  for (const engine of ['interpreter', 'jit'] as const)
    assert.deepEqual(executeProgram(exactLimit, { engine, strictEngine: engine === 'jit' }).output, ['500000'], engine)
  vm.runInNewContext(exportProgramToJavaScript(exactLimit), { console: { log: (value: unknown) => vmOutput.push(String(value)) } }, { timeout: 2_000 })
  assert.deepEqual(vmOutput, ['500000'], 'exportador')

  const overLimit = makeProgram(250_000, 250_001)
  for (const engine of ['interpreter', 'jit'] as const)
    assert.throws(() => executeProgram(overLimit, { engine, strictEngine: engine === 'jit' }), /texto supera el límite seguro de 500000/i, engine)
  assert.throws(() => vm.runInNewContext(exportProgramToJavaScript(overLimit), { console: { log: () => undefined } }, { timeout: 2_000 }), /texto supera el límite seguro de 500000/i, 'exportador')

  const wrongTypes = parseProgram('texto es "a"\nnumero es 2\nresultado es texto más numero')
  for (const engine of ['interpreter', 'jit'] as const)
    assert.throws(() => executeProgram(wrongTypes, { engine, strictEngine: engine === 'jit' }), /necesito números/i, engine)
  assert.throws(() => vm.runInNewContext(exportProgramToJavaScript(wrongTypes)), /necesito números/i, 'exportador')
})

test('PAR-R2-11: claves dinámicas no aceptan colisiones ni valores no textuales', async () => {
  const duplicate=parseProgram('clave es "X"\nobjeto es un objeto con x: 1, [clave]: 2')
  const invalid=parseProgram('clave es 7\nobjeto es un objeto con [clave]: 2')
  for(const engine of ['interpreter','jit'] as const) {
    assert.throws(()=>executeProgram(duplicate,{engine,strictEngine:engine==='jit'}),/objeto repite un campo/i,engine)
    assert.throws(()=>executeProgram(invalid,{engine,strictEngine:engine==='jit'}),/clave de un objeto debe ser texto/i,engine)
  }
  const source='Para marcar:\n Suma 1 a visitas\n Devuelve "x"\nFin\nvisitas es 0\nclave es "x"\nIntenta:\n objeto es un objeto con x: 1, [clave]: el resultado de marcar, [el resultado de marcar]: 2\nSi falla con error:\n Dime "{visitas}"\nFin'
  const program=parseProgram(source)
  for(const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(program,{engine,strictEngine:engine==='jit'}).output,['0'],engine)
  const vm=await import('node:vm')
  const output:string[]=[]
  vm.runInNewContext(exportProgramToJavaScript(program),{console:{log:(value:unknown)=>output.push(String(value))}},{timeout:1000})
  assert.deepEqual(output,['0'])
})

test('PAR-R2-12: variables llamadas si, no, cierto y nada se pueden leer explícitamente', () => {
  const source = `Guarda si como 11
Guarda no como 22
Guarda cierto como 33
Guarda nada como 44
Guarda suma como el valor de si más el valor de no
Guarda otra como el valor de cierto más el valor de nada
Dime si
Dime no
Dime cierto
Dime nada
Dime el valor de si
Dime nota: el valor de no
Dime "{el valor de no}"
Dime "cierto={cierto}; nada={nada}; suma={suma}; otra={otra}"`
  const program = parseProgram(source)
  const expected = ['11', '22', '33', '44', '11', 'nota: 22', '22', 'cierto=33; nada=44; suma=33; otra=77']
  for (const engine of ['interpreter', 'jit'] as const)
    assert.deepEqual(executeProgram(program, { engine }).output, expected, engine)
  const output: string[] = []
  vm.runInNewContext(exportProgramToJavaScript(program), { console: { log: (value: unknown) => output.push(String(value)) } }, { timeout: 1000 })
  assert.deepEqual(output, expected, 'exportador')

  const missing = parseProgram('Dime el valor de si')
  for (const engine of ['interpreter', 'jit'] as const)
    assert.throws(() => executeProgram(missing, { engine }), /Todavía no has guardado 'si'/, engine)
  assert.throws(() => vm.runInNewContext(exportProgramToJavaScript(missing), { console: { log: () => undefined } }), /Todavía no has guardado 'si'/)
})

test('PAR-R2-12: las llamadas a tareas pueden anidarse, también dentro de listas', () => {
  const source = `Para doble con x:
  Devuelve x por 2
Fin
Para sumar con a, b:
  Devuelve a más b
Fin
Guarda combinada como el resultado de sumar con el resultado de doble con 2 y 3
Guarda compuesta como el resultado de doble con el resultado de doble con 3
Guarda lista como una lista con el resultado de doble con el resultado de doble con 3
Guarda listaJson como en JSON lista
Dime combinada
Dime compuesta
Dime listaJson`
  const program = parseProgram(source)
  const expected = ['7', '12', '[12]']
  for (const engine of ['interpreter', 'jit'] as const) {
    const result = executeProgram(program, { engine })
    assert.deepEqual(result.output, expected, engine)
    assert.deepEqual(result.memory.get('lista'), [12], engine)
  }
  const output: string[] = []
  vm.runInNewContext(exportProgramToJavaScript(program), { console: { log: (value: unknown) => output.push(String(value)) } }, { timeout: 1000 })
  assert.deepEqual(output, expected, 'exportador')
})

test('PAR-R2-11: cada elemento de una lista evalúa expresiones y tareas', () => {
  const source='Para doble con x:\n Devuelve x por 2\nFin\nGuarda datos como una lista con 1 más 2, el resultado de doble con 4, "texto"\nDime datos'
  for (const engine of ['interpreter','jit'] as const) {
    const result=executeProgram(parseProgram(source),{engine})
    assert.deepEqual(result.memory.get('datos'),[3,8,'texto'],engine)
  }
})

test('PAR-R2-11: listas con corchetes permiten anidación sin separar comas internas', async () => {
  const {exportProgramToJavaScript}=await import('../src/ismacode/interpreter.js')
  const vm=await import('node:vm')
  const source='Guarda datos como [1 más 2, [4, 5], [], "a,b"]\nDime datos'
  const program=parseProgram(source)
  for(const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(program,{engine}).memory.get('datos'),[3,[4,5],[],'a,b'])
  const output:string[]=[]; vm.runInNewContext(exportProgramToJavaScript(program),{console:{log:(x:unknown)=>output.push(String(x))}})
  assert.deepEqual(output,executeProgram(program,{engine:'interpreter'}).output)
  assert.throws(()=>parseProgram('Guarda x como [1, [2, 3]'),/corchete|cerrar|lista/i)
})

test('PAR-R2-13: longitud preserva espacios y tildes de literales', () => {
  const source='Guarda n como la longitud de "Á  b"\nDime n'
  for(const engine of ['interpreter','jit'] as const) assert.equal(executeProgram(parseProgram(source),{engine}).memory.get('n'),4,engine)
})

test('PAR-R2-13: paréntesis agrupan condiciones con precedencia y cortocircuito', async () => {
  const {exportProgramToJavaScript}=await import('../src/ismacode/interpreter.js')
  const vm=await import('node:vm')
  for (const [condition,expected] of [
    ['(verdadero o falso) y falso','no'],
    ['verdadero o (falso y falso)','sí'],
    ['(1 está entre 0 y 2 o falso) y verdadero','sí'],
    ['((verdadero))','sí'],
  ] as const) {
    const program=parseProgram(`Si ${condition}:\n Dime "sí"\nDe lo contrario:\n Dime "no"\nFin`)
    for(const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(program,{engine}).output,[expected],condition)
    const output:string[]=[];vm.runInNewContext(exportProgramToJavaScript(program),{console:{log:(x:unknown)=>output.push(String(x))}})
    assert.deepEqual(output,[expected],condition)
  }
})

test('PAR-R2-13: página web vacía cerrada con Fin no consume el Fin exterior', () => {
  const explicit=parseProgram('Crea una página web llamada "demo":\nFin')
  assert.equal(explicit.instructions.length,1)
  const nested=parseProgram('Si verdadero:\n Crea una página web llamada "demo"\nFin\nDime "continúa"')
  assert.deepEqual(executeProgram(nested,{engine:'interpreter'}).output,["Página web 'demo' lista (0 elementos).",'continúa'])
})

test('SEC-R2-01: condición con miles de conjunciones se rechaza sin desbordar pila', () => {
  const source='Si '+Array(5000).fill('verdadero').join(' y ')+':\n Dime "no"\nFin'
  assert.throws(()=>parseProgram(source),error=>error instanceof Error && !(error instanceof RangeError) && /límite|condici/i.test(error.message))
})

test('PAR-R2-13: variables largas y espacios al imprimir', () => {
  const name='abcdefghijabcdefghijabcdefghijabcd'
  const source=`Guarda ${name} como 5\nSi ${name} es igual a 5:\n Muéstrame    ${name}\nFin`
  for(const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(parseProgram(source),{engine}).output,['5'])
  assert.throws(()=>parseProgram('Si (verdadero:\n Dime "x"\nFin'),/paréntesis|condición/i)
})

test('PAR-R2-07: Según multilínea admite bloques anidados y otro:', () => {
  const source=`x es 2
Según x:
 caso 1:
  Dime "uno"
 caso 2:
  Si x es igual a 2:
   Repite 2 veces:
    Dime "dos"
   Fin
  Si no:
   Dime "incorrecto"
  Fin
 otro:
  Dime "otro"
Fin
Dime "después"`
  for(const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(parseProgram(source),{engine}).output,['dos','dos','después'])
  const fallback=source.replace('x es 2','x es 9')
  assert.deepEqual(executeProgram(parseProgram(fallback),{engine:'interpreter'}).output,['otro','después'])
})

test('PAR-R2-07: caso multilínea contiene Según e Intenta anidados', () => {
  const source=`Según 1:
 caso 1:
  Intenta:
   Según 2:
    caso 2:
     Dime "anidado"
    otro:
     Dime "mal"
   Fin
  Si falla:
   Dime "error"
  Fin
 otro -> Dime "exterior"
Fin`
  assert.deepEqual(executeProgram(parseProgram(source),{engine:'interpreter'}).output,['anidado'])
})

test('PAR-R2-07: anidar casos Según respeta el límite general de profundidad', () => {
  const levels=70
  const source='Según 1:\n caso 1:\n'.repeat(levels)+'Dime "ok"\n'+'Fin\n'.repeat(levels)
  assert.throws(()=>parseProgram(source),/límite|anidado/i)
  assert.deepEqual(executeProgram(parseProgram('Dime "sigue vivo"')).output,['sigue vivo'])
})

test('PAR-R2-07: nombres que empiezan por otro o caso no cierran una rama', () => {
  const source=`Según 1:
 caso 1:
  otro valor es 5
  caso cerrado es 7
  Dime "{otro valor} {caso cerrado}"
 otro:
  Dime "mal"
Fin`
  for(const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(parseProgram(source),{engine,strictEngine:engine==='jit'}).output,['5 7'])
})

test('PAR-R2-09: rutas de archivo entrecomilladas conservan espacios y preposiciones', () => {
  const files=new Map<string,string>()
  const io={writeText:(path:string,value:string)=>{files.set(path,value)},readText:(path:string)=>{const value=files.get(path);if(value===undefined)throw Error('no existe');return value}}
  const sources=[
    ['"mi archivo.txt"','mi archivo.txt'],
    ["'archivo como nuevo.txt'",'archivo como nuevo.txt'],
    ['"foto en casa.txt"','foto en casa.txt'],
  ]
  for(const [quoted,filename] of sources){
    const program=parseProgram(`Guarda dato como "contenido"\nEscribe en el archivo ${quoted} el valor de dato\nLee el archivo ${quoted} como resultado\nDime resultado`)
    assert.deepEqual(executeProgram(program,{engine:'interpreter',files:io}).output,['contenido'],quoted)
    assert.equal(files.get(filename),'contenido')
  }
})

test('PAR-R2-09: rechaza rutas con comillas sin cerrar antes de operar sobre archivos', () => {
  for(const source of ['Escribe en el archivo "mi archivo texto','Lee el archivo "mi archivo como x','Guarda "hola" en el archivo "mi archivo']) {
    assert.throws(()=>parseProgram(source),/comilla|ruta/i,source)
  }
})

test('PAR-R2-03: Muestra un texto o una lista no crea una página fantasma', () => {
  const source = 'cosas es ["pan", "queso"]\nMuestra un texto "hola"\nMuestra una lista cosas'
  for (const engine of ['interpreter','jit'] as const) {
    const result=executeProgram(parseProgram(source),{engine})
    assert.deepEqual(result.output,['hola','pan, queso'])
    assert.equal(result.artifacts?.length ?? 0,0)
  }
})

test('PAR-R2-05: rangos con nombres compuestos y asignación con palabra clave mayúscula', () => {
  const source='cuenta bancaria es 100\nx ES 5\nPara el usuario desde 1 hasta 5:\n Dime el usuario\nFin\nDime cuenta bancaria\nDime x'
  for(const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(parseProgram(source),{engine}).output,['1','2','3','4','5','100','5'])
})

test('PAR-R2-05: número de intentos es una memoria y los conteos usan frases explícitas', () => {
  const source = 'numero de intentos es 4\nintentos es [10, 20, 30]\nDime numero de intentos\nGuarda cantidad como la cantidad de elementos de intentos\nGuarda otra cantidad como el número de elementos en intentos\nDime cantidad\nDime otra cantidad'
  for (const engine of ['interpreter', 'jit'] as const)
    assert.deepEqual(executeProgram(parseProgram(source), { engine }).output, ['4', '3', '3'], engine)

  const naturalPhrase = parseProgram('Para ir a casa:\n Dime "ok"\nFin')
  assert.equal(naturalPhrase.functions[0]?.name, 'ir a casa')
  assert.deepEqual(naturalPhrase.functions[0]?.parameters, [])
  const calledNaturalPhrase = parseProgram('Para ir a casa:\n Dime "ok"\nFin\nHaz ir a casa')
  for(const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(calledNaturalPhrase,{engine,strictEngine:engine==='jit'}).output,['ok'],engine)
  const declaredArgument = parseProgram('Para saludar con persona:\n Dime persona\nFin')
  assert.deepEqual(declaredArgument.functions[0]?.parameters, ['persona'])
})

test('PAR-R2-10: caracteres privados no colisionan con eñe y puntuación no es nombre vacío',()=>{
  assert.notEqual(normalizeText('\ue000'),normalizeText('ñ'))
  assert.throws(()=>parseProgram('Guarda ... como 1'),/nombre/i)
})

test('PAR-06: listas admiten decimales con coma mediante separador punto y coma explícito',()=>{
  const source='x es [3,14; 2,5; 7]\nGuarda j como en JSON x\nDime j'
  for(const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(parseProgram(source),{engine}).output,['[3.14,2.5,7]'])
  assert.deepEqual(executeProgram(parseProgram('x es [1,2,3]\nGuarda j como en JSON x\nDime j')).output,['[1,2,3]'])
  const nested='x es ["hola; mundo"; [1,5; 2,5]]\nGuarda j como en JSON x\nDime j'
  assert.deepEqual(executeProgram(parseProgram(nested)).output,['["hola; mundo",[1.5,2.5]]'])
})

test('PAR-05: listas, objetos y llamadas conservan comas, conjunciones y escapes entre comillas',()=>{
  const source='Para eco con dato:\n Devuelve dato\nFin\nGuarda valores como una lista con "hola, mundo", "pan y queso", "dijo \\"sí\\""\nGuarda obj como un objeto con ciudad: "Madrid, España", comida: "pan y queso"\nGuarda eco como el resultado de eco con "pan y queso"\nGuarda a como en JSON valores\nGuarda b como en JSON obj\nDime a\nDime b\nDime eco'
  for(const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(parseProgram(source),{engine}).output,['["hola, mundo","pan y queso","dijo \\"sí\\""]','{"ciudad":"Madrid, España","comida":"pan y queso"}','pan y queso'])
})

test('PAR-01/02/03/04/07: literales, espacios, símbolos, minúsculas y condiciones compuestas',()=>{
  const source='x es 10    más    5\nt es "a >= b o c < d"\ns es en minúsculas " CAFÉ   ÁRBOL "\nSi x >= 15 y t es igual a "a >= b o c < d":\n Dime s\nFin\nSi t es igual a "otro" o t es igual a "a >= b o c < d":\n Dime "sí"\nFin'
  for(const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(parseProgram(source),{engine}).output,[' café   árbol ','sí'])
})

test('PAR-R2-10: NFC, NFD, uso privado y puntuación permanecen diferenciados',()=>{
  const source='año es 3\nano es 4\nDime "{año} {ano}"'
  for(const engine of ['interpreter','jit'] as const){
    assert.deepEqual(executeProgram(parseProgram(source),{engine}).output,['3 4'])
    assert.equal(normalizeText('n\u0303'),normalizeText('ñ'))
    assert.notEqual(normalizeText('\ue000'),normalizeText('ñ'))
  }
  assert.throws(()=>parseProgram('Guarda ... como 1'),/nombre/i)
})

test('RUN-10: contiene exactamente distingue tildes y mayúsculas sin cambiar contiene',()=>{
  const source='t es "CAFÉ"\nSi t contiene "cafe":\n Dime "normal"\nFin\nSi t contiene exactamente "CAFÉ":\n Dime "exacto"\nFin\nSi t no contiene exactamente "cafe":\n Dime "distinto"\nFin'
  for(const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(parseProgram(source),{engine}).output,['normal','exacto','distinto'])
})

test('PAR-R2-04: preposiciones en textos no dividen Añade ni Quita',()=>{
  const source='lista es []\nAñade "pan a la plancha" a lista\nAñade "sopa en taza" a lista\nQuita "pan a la plancha" de lista\nGuarda json como en JSON lista\nDime json'
  for(const engine of ['interpreter','jit'] as const)assert.deepEqual(executeProgram(parseProgram(source),{engine,strictEngine:engine==='jit'}).output,['["sopa en taza"]'])
})

test('PAR-R2-04: «Añade a la página web» conserva el botón tanto en bloque como en nivel raíz', () => {
  const line = 'Añade a la página web un botón "Subir" que suba n en 1'
  const standalone = parseProgram(line).instructions[0]
  assert.ok(standalone?.kind === 'web-add')
  assert.deepEqual(standalone.element, {
    kind: 'button', label: 'Subir',
    action: { kind: 'mutate', target: 'n', mode: 'add', value: 1 },
  })

  const block = parseProgram(`Crea una página web llamada "Controles":
  ${line}
Fin`)
  const page = block.instructions[0]
  assert.ok(page?.kind === 'web-create')
  assert.deepEqual(page.elements, [standalone.element])
  const executed = executeProgram(block, { engine: 'interpreter' })
  const artifact = executed.artifacts?.find(item => item.kind === 'web')
  assert.ok(artifact?.kind === 'web')
  assert.deepEqual(artifact.elements, [standalone.element])
})

test('PAR-R2-04: actualiza elementos por posición de forma consistente en los tres motores', () => {
  const source = [
    'a es [1, 2]',
    'alias es a',
    'posicion es 2',
    'Actualiza el elemento 1 de a a 9',
    'Actualiza el elemento posicion de a a 8',
    'Guarda lista de compra como [3, 4]',
    'Actualiza el elemento 2 de lista de compra a 7',
    'Guarda salida como en JSON a',
    'Dime salida',
    'Guarda aliasJson como en JSON alias',
    'Dime aliasJson',
    'Guarda compraJson como en JSON lista de compra',
    'Dime compraJson',
  ].join('\n')
  const program = parseProgram(source)
  const expected = ['[9,8]', '[1,2]', '[3,7]']
  for (const engine of ['interpreter', 'jit'] as const)
    assert.deepEqual(executeProgram(program, { engine, strictEngine: engine === 'jit' }).output, expected, engine)
  const output: string[] = []
  vm.runInNewContext(exportProgramToJavaScript(program), { console: { log: (value: unknown) => output.push(String(value)) } }, { timeout: 1000 })
  assert.deepEqual(output, expected, 'exportador')
})

test('PAR-R2-04: actualizar elementos valida tipo, posición, límites y constantes', () => {
  const cases: Array<[string, RegExp]> = [
    ['datos es [1]\nActualiza el elemento 0 de datos a 9', /posición/i],
    ['datos es [1]\nActualiza el elemento 1.5 de datos a 9', /posición/i],
    ['datos es [1]\nActualiza el elemento 2 de datos a 9', /solo tiene|no existe la posición/i],
    ['dato es 1\nActualiza el elemento 1 de dato a 9', /lista/i],
    ['Guarda constante datos como [1]\nActualiza el elemento 1 de datos a 9', /constante/i],
  ]
  for (const [source, error] of cases) {
    const program = parseProgram(source)
    for (const engine of ['interpreter', 'jit'] as const)
      assert.throws(() => executeProgram(program, { engine, strictEngine: engine === 'jit' }), error, `${engine}: ${source}`)
    assert.throws(() => vm.runInNewContext(exportProgramToJavaScript(program)), error, `exportador: ${source}`)
  }
})

test('PAR-R2-04: no evalúa el nuevo valor si la lista de destino no es válida', () => {
  const source = [
    'Para marca:',
    ' Suma 1 a visitas',
    ' Devuelve 1',
    'Fin',
    'visitas es 0',
    'dato es 5',
    'Intenta:',
    ' Actualiza el elemento 1 de dato a el resultado de marca',
    'Si falla con error:',
    ' Dime visitas',
    'Fin',
  ].join('\n')
  const program = parseProgram(source)
  for (const engine of ['interpreter', 'jit'] as const)
    assert.deepEqual(executeProgram(program, { engine, strictEngine: engine === 'jit' }).output, ['0'], engine)
})
