import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { exportProgramToJavaScript, executeProgram, parseProgram } from '../src/ismacode/interpreter.js'
import type { Instruction, Program } from '../src/ismacode/types.js'

function runExport(program: Program): string[] {
  const out: string[] = []
  vm.runInNewContext(exportProgramToJavaScript(program), { console: { log: (value: unknown) => out.push(String(value)) } }, { timeout: 1000 })
  return out
}

test('EXP-01 y EXP-02: identificadores reservados y eñe no colisionan', () => {
  const program = parseProgram('class es 5\naño es 2026\nano es 1\nDime "{class} {año} {ano}"')
  assert.deepEqual(runExport(program), executeProgram(program, { engine: 'interpreter' }).output)
})

test('EXP-R2-01: interpolación exportada conserva todos los niveles', () => {
  const program: Program = { functions: [], instructions: [
    { kind: 'store', name: 'a', value: { kind: 'object', fields: [{ name: 'b', value: { kind: 'object', fields: [{ name: 'c', value: { kind: 'literal', value: 42 } }] } }] }, line: 1 },
    { kind: 'print', text: '"valor={a.b.c}"', line: 2 },
  ] }
  assert.deepEqual(runExport(program), ['valor=42'])
})

test('EXP-04: caso predeterminado inicial genera JavaScript válido y omite casos posteriores', () => {
  const program = parseProgram('Según 2:\n en otro caso -> Dime "otro"\n si es 2 entonces Dime "dos"\nFin')
  assert.deepEqual(runExport(program), executeProgram(program, { engine: 'interpreter' }).output)
})

test('EXP-06: rangos descendentes exportados recorren ambos extremos', () => {
  const program = parseProgram('Para i desde 3 hasta 1:\n Dime "{i}"\nFin')
  assert.deepEqual(runExport(program), executeProgram(program, { engine: 'interpreter' }).output)
})

test('EXP-06: exportador rechaza rangos inseguros en vez de bloquearse', () => {
  const program = parseProgram('Para i desde 9007199254740992 hasta 9007199254740994:\n Dime "{i}"\nFin')
  assert.throws(() => runExport(program), /enteros seguros/i)
})

test('PAR-R3-03: el exportador respeta llaves escapadas', () => {
  const source = 'x es 7\nDime "valor {x}, literal \\{x\\}, llave \\} y \\{"'
  const program = parseProgram(source)
  assert.deepEqual(runExport(program), executeProgram(program, { engine: 'interpreter' }).output)
})

test('EXP-R3-01: Según admite rangos invertidos también al exportar', () => {
  const program = parseProgram('Según 3:\n si es de 5 a 1 -> Dime "dentro"\n en otro caso -> Dime "fuera"\nFin')
  assert.deepEqual(runExport(program), executeProgram(program, { engine: 'interpreter' }).output)
})

test('JIT-08 y EXP-R3-01: números aleatorios enteros respetan intervalos decimales', () => {
  const valid = parseProgram('Guarda x como un número aleatorio entre 1.2 y 2.1\nDime "{x}"')
  for (const engine of ['interpreter', 'jit'] as const) assert.deepEqual(executeProgram(valid, { engine }).output, ['2'])
  assert.deepEqual(runExport(valid), ['2'])
  const reversed = parseProgram('Guarda x como un número aleatorio entre 2.1 y 1.2\nDime "{x}"')
  for (const engine of ['interpreter', 'jit'] as const) assert.deepEqual(executeProgram(reversed, { engine }).output, ['2'])
  assert.deepEqual(runExport(reversed), ['2'])
  const invalid = parseProgram('Guarda x como un número aleatorio entre 0.1 y 0.9\nDime "{x}"')
  for (const engine of ['interpreter', 'jit'] as const) assert.throws(() => executeProgram(invalid, { engine }), /entero/i)
  assert.throws(() => runExport(invalid), /entero/i)
})

test('EXP-R3-01: sujeto no numérico no coincide con rango pero continúa al caso siguiente', () => {
  const program = parseProgram('Según "texto":\n si es de 5 a 1 -> Dime "dentro"\n en otro caso -> Dime "fuera"\nFin')
  assert.deepEqual(runExport(program), executeProgram(program, { engine: 'interpreter' }).output)
})

test('EXP-03 y EXP-R3-02: Dime y las plantillas formatean variables como el intérprete', () => {
  const program = parseProgram('total es 5\nGuarda flag como verdadero\nGuarda obj como un objeto con n: 1\nGuarda lista como una lista con 1, 2\nDime total\nDime "flag={flag}, obj={obj}, lista={lista}"')
  assert.deepEqual(runExport(program), executeProgram(program, { engine: 'interpreter' }).output)
})

test('EXP-06 y EXP-R3-02: igualdad normalizada y comprobación de vacío', () => {
  const program = parseProgram('Guarda obj como desde JSON "{}"\na es "Café"\nb es "cafe"\nSi a es igual a b:\n Dime "igual"\nFin\nSi obj está vacío:\n Dime "vacio"\nFin')
  assert.deepEqual(runExport(program), executeProgram(program, { engine: 'interpreter' }).output)
})

test('EXP-R3-02: comparación textual no convierte números silenciosamente', () => {
  const program = parseProgram('Si "texto" empieza por 1:\n Dime "mal"\nFin')
  assert.throws(() => executeProgram(program, { engine: 'interpreter' }), /textos/i)
  assert.throws(() => runExport(program), /textos/i)
})

test('EXP-R3-02: el exportador coincide en los cuatro patrones reportados por el fuzzer', () => {
  const literal = (value: import('../src/ismacode/types.js').IsmaValue) => ({ kind: 'literal' as const, value })
  const cases: Program[] = [
    {
      functions: [], instructions: [
        { kind: 'store', name: 'obj', value: literal({ dato: { lista: [1, true] } }), line: 1 },
        { kind: 'print', text: '"v={obj}"', line: 2 },
      ],
    },
    ...([
      { operator: 'empieza-por', left: literal('texto'), right: literal(0) },
      { operator: 'termina-en', left: literal('texto'), right: literal(true) },
      { operator: 'contiene', left: literal(42), right: literal('4') },
      { operator: 'mayor', left: literal(null), right: literal(1) },
    ] as const).map(({ operator, left, right }, index) => ({
      functions: [], instructions: [{
        kind: 'condition' as const, line: index + 3,
        condition: { kind: 'compare' as const, left, operator, right }, body: [], otherwise: [],
      }],
    })),
  ]
  const capture = (run: () => unknown): unknown => {
    try { return { ok: true, value: run() } }
    catch (error) {
      const message = error && typeof error === 'object' && 'message' in error
        ? String(error.message)
        : String(error)
      return { ok: false, message }
    }
  }
  for (const [index, program] of cases.entries()) {
    assert.deepEqual(
      capture(() => runExport(program)),
      capture(() => executeProgram(program, { engine: 'interpreter' }).output),
      `patrón ${index}`,
    )
  }
  assert.deepEqual(runExport(cases[0]), executeProgram(cases[0], { engine: 'interpreter' }).output)
})

test('EXP-R3-02: contiene y empieza por aplican la misma normalización que el intérprete', () => {
  const program = parseProgram('a es "CAFÉ con leche"\nb es "cafe"\nSi a empieza por b:\n Dime "prefijo"\nFin\nSi a contiene b:\n Dime "contenido"\nFin')
  assert.deepEqual(runExport(program), executeProgram(program, { engine: 'interpreter' }).output)
})

test('EXP-07: exportar falla antes de generar JS si una instrucción no está soportada', () => {
  const program = parseProgram('Crea una tabla personas\nDime "terminado"')
  assert.throws(() => exportProgramToJavaScript(program), /no se puede exportar.*table-create/i)
  assert.throws(() => runExport(program), /no se puede exportar.*table-create/i)

  // las instrucciones que faltan en el exportador no deben quedarse
  // como comentarios vacíos en el js generado.
  const unsupportedKinds = [
    'file-read', 'file-write', 'invariant', 'schema-define', 'schema-validate',
    'pipeline', 'event-listen', 'event-emit', 'timer', 'table-create',
    'table-insert', 'table-query', 'web-component-define', 'web-create',
    'web-add', 'game-create', 'chart-create',
  ]
  for (const kind of unsupportedKinds) {
    const instruction = { kind, line: 1 } as unknown as Instruction
    assert.throws(
      () => exportProgramToJavaScript({ functions: [], instructions: [instruction] }),
      (error: unknown) => error instanceof Error && error.message.includes(`No se puede exportar la instrucción '${kind}'`),
      kind,
    )
  }
})

test('EXP-07: el número aleatorio evalúa sus dos límites una sola vez', () => {
  const literal = (value: number) => ({ kind: 'literal' as const, value })
  const incrementAndReturn = (name: string, counter: string, value: number, line: number) => ({
    name,
    parameters: [],
    line,
    body: [
      { kind: 'change' as const, name: counter, operator: 'sumar' as const, value: literal(1), line: line + 1 },
      { kind: 'return' as const, value: literal(value), line: line + 2 },
    ],
  })
  const program: Program = {
    functions: [
      incrementAndReturn('limiteminimo', 'cuentaminima', 1, 1),
      incrementAndReturn('limitemaximo', 'cuentamaxima', 2, 4),
    ],
    instructions: [
      { kind: 'store', name: 'cuentaminima', value: literal(0), line: 7 },
      { kind: 'store', name: 'cuentamaxima', value: literal(0), line: 8 },
      { kind: 'store', name: 'azar', value: {
        kind: 'random-number',
        min: { kind: 'call', name: 'limiteminimo', arguments: [] },
        max: { kind: 'call', name: 'limitemaximo', arguments: [] },
      }, line: 9 },
      { kind: 'print', text: 'cuentaminima', line: 10 },
      { kind: 'print', text: 'cuentamaxima', line: 11 },
    ],
  }
  const expected = ['1', '1']
  assert.deepEqual(runExport(program), expected)
  assert.deepEqual(executeProgram(program, { engine: 'interpreter' }).output, expected)
})

test('EXP-R3-02: igualdad estructural usa el mismo criterio para listas y objetos', () => {
  const program = parseProgram('Guarda a como desde JSON "[1, {\\"nombre\\": \\"Café\\"}]"\nGuarda b como desde JSON "[1, {\\"nombre\\": \\"cafe\\"}]"\nSi a es igual a b:\n Dime "iguales"\nFin')
  // como la sintaxis de json no procesa escapes aquí, armamos el ast para probar solo la comparación.
  const json = (text: string) => ({ kind: 'from-json' as const, value: { kind: 'literal' as const, value: text } })
  program.instructions[0] = { kind: 'store', name: 'a', value: json('[1,{"nombre":"Café"}]'), line: 1 }
  program.instructions[1] = { kind: 'store', name: 'b', value: json('[1,{"nombre":"cafe"}]'), line: 2 }
  assert.deepEqual(runExport(program), executeProgram(program, { engine: 'interpreter' }).output)
})

test('SEC-01: nombre de prueba no puede inyectar código en comentarios exportados', () => {
  const program: Program = { functions: [], instructions: [{ kind: 'test-block', name: 'ok\nglobalThis.pwned = true;\n//', body: [], line: 1 }] }
  const context = { console: { log: () => {} }, pwned: false }
  vm.runInNewContext(exportProgramToJavaScript(program), context, { timeout: 1000 })
  assert.equal(context.pwned, false)
})

test('EXP-05: las variables asignadas dentro de bloques siguen disponibles fuera', () => {
  for (const source of [
    'Si 1 es igual a 1:\n x es 42\nFin\nDime "{x}"',
    'Repite 1 vez:\n x es 42\nFin\nDime x',
    'Si 1 es igual a 2:\n x es 42\nFin\nDime x',
    'x es 1\nSi 1 es igual a 1:\n x es 42\nFin\nDime x',
  ]) {
    const program = parseProgram(source)
    assert.deepEqual(runExport(program), executeProgram(program, { engine: 'interpreter' }).output)
  }
})

test('RUN-R2-01: literal entrecomillado coincide con intérprete y JIT al exportar', () => {
  const program = parseProgram('hola es "ADIOS"\nDime "hola"\nDime "el campo x de inexistente"\nDime hola')
  assert.deepEqual(runExport(program), ['hola','el campo x de inexistente','ADIOS'])
})

test('PAR-R2-10: exportador no confunde caracteres privados con eñe', () => {
  const program: Program = {functions:[],instructions:[{kind:'condition',line:1,condition:{kind:'compare',left:{kind:'literal',value:'\uE000'},operator:'igual',right:{kind:'literal',value:'ñ'}},body:[{kind:'print',text:'"error"',line:2}],otherwise:[{kind:'print',text:'"distintos"',line:3}]}]}
  assert.deepEqual(runExport(program), ['distintos'])
})

test('EXP-06/07: Añade respeta copia, autoinserción y suma numérica al exportar', () => {
  for (const source of [
    'Guarda a como una lista vacía\nGuarda b como a\nAñade 1 a a\nGuarda resultado como en JSON b\nDime resultado',
    'Guarda a como una lista vacía\nAñade a a a\nGuarda resultado como en JSON a\nDime resultado',
    'x es 10\nAñade 5 a x\nDime x',
  ]) {
    const program = parseProgram(source)
    assert.deepEqual(runExport(program), executeProgram(program, {engine:'interpreter'}).output, source)
  }
})

test('EXP-06: cálculos y cambios rechazan texto, cero y resultados no finitos', () => {
  for (const source of ['x es "5"\nSuma 1 a x','x es 5\nDivide x entre 0','x es "a" más 2']) {
    const program = parseProgram(source)
    assert.throws(() => executeProgram(program, {engine:'interpreter'}), /números|cero/i, source)
    assert.throws(() => runExport(program), /números|cero/i, source)
  }
  const overflow:Program={functions:[],instructions:[{kind:'store',name:'x',value:{kind:'calculation',left:{kind:'literal',value:1e308},operator:'multiplicar',right:{kind:'literal',value:1e308}},line:1}]}
  assert.throws(() => executeProgram(overflow,{engine:'interpreter'}), /límite/i)
  assert.throws(() => runExport(overflow), /límite/i)
})

test('EXP-07: acceso a campos conserva coincidencia exacta, normalizada y ambigua', () => {
  const obj = {kind:'literal' as const,value:{'Café':1,cafe:2}}
  for (const [field,expected] of [['Café','1'],['cafe','2']] as const) {
    const program: Program={functions:[],instructions:[{kind:'store',name:'obj',value:obj,line:1},{kind:'store',name:'res',value:{kind:'field',source:{kind:'memory',name:'obj'},field},line:2},{kind:'print',text:'res',line:3}]}
    assert.deepEqual(runExport(program),[expected])
  }
  const bad:Program={functions:[],instructions:[{kind:'store',name:'obj',value:obj,line:1},{kind:'store',name:'x',value:{kind:'field',source:{kind:'memory',name:'obj'},field:'CAFE'},line:2}]}
  assert.throws(() => executeProgram(bad,{engine:'interpreter'}),/ambiguo/i)
  assert.throws(() => runExport(bad),/ambiguo/i)
})

test('EXP-07: posiciones y cuentas inválidas no se convierten en undefined', () => {
  const expressions:import('../src/ismacode/types.js').Expression[] = [
    {kind:'index',source:{kind:'list',items:[]},position:'first'},
    {kind:'index',source:{kind:'list',items:[{kind:'literal',value:1}]},position:{kind:'literal',value:2}},
    {kind:'index',source:{kind:'literal',value:'texto'},position:'first'},
    {kind:'count',target:'list',value:{kind:'literal',value:'texto'}},
    {kind:'keys',source:{kind:'literal',value:7}},
  ]
  for (const expression of expressions) {
    const program:Program={functions:[],instructions:[{kind:'store',name:'x',value:expression,line:1}]}
    assert.throws(() => executeProgram(program,{engine:'interpreter'}))
    assert.throws(() => runExport(program))
  }
})

test('EXP-07: posición no se evalúa cuando la lista ya es inválida', () => {
  const program:Program={functions:[{name:'posicion',parameters:[],line:1,body:[{kind:'throw-error',message:{kind:'literal',value:'no debe evaluarse'},line:1}]}],instructions:[{kind:'store',name:'x',line:2,value:{kind:'index',source:{kind:'list',items:[]},position:{kind:'call',name:'posicion',arguments:[]}}}]}
  assert.throws(() => executeProgram(program,{engine:'interpreter'}),/lista está vacía/i)
  assert.throws(() => runExport(program),/lista está vacía/i)
})

test('SEC-01/EXP-07: objetos exportados conservan __proto__ como dato, no como prototipo', () => {
  const value = JSON.parse('{"__proto__":{"injected":true},"x":1}')
  for (const expr of [
    {kind:'literal' as const,value},
    {kind:'object' as const,fields:[{name:'__proto__',value:{kind:'literal' as const,value:{injected:true}}},{name:'x',value:{kind:'literal' as const,value:1}}]},
  ]) {
    const program:Program={functions:[],instructions:[{kind:'store',name:'a',value:expr,line:1},{kind:'store',name:'json',value:{kind:'to-json',value:{kind:'memory',name:'a'}},line:2},{kind:'print',text:'json',line:3}]}
    assert.deepEqual(runExport(program),executeProgram(program,{engine:'interpreter'}).output)
  }
})

test('EXP-07: exporta cambios de campos y eliminación de listas sin mutar alias', () => {
  const source = 'Guarda lista como una lista con 1, 2, 1\nGuarda alias como lista\nQuita 1 de lista\nGuarda a como un objeto con x: 1\nGuarda copia como a\nActualiza el campo x de a a 2\nAñade el campo y a a con valor 3\nElimina el campo x de a\nGuarda j1 como en JSON a\nGuarda j2 como en JSON copia\nGuarda j3 como en JSON lista\nGuarda j4 como en JSON alias\nDime "{j1} {j2} {j3} {j4}"'
  const program=parseProgram(source)
  assert.deepEqual(runExport(program),executeProgram(program,{engine:'interpreter'}).output)
})

test('EXP-07: Intenta recibe el texto del error y continúa', () => {
  const source = 'Intenta:\n Lanza un error "problema"\nSi falla con mensaje:\n Dime mensaje\nFin\nDime "listo"'
  const program=parseProgram(source)
  assert.deepEqual(runExport(program),executeProgram(program,{engine:'interpreter'}).output)
})

test('EXP-R2-02: la captura usa texto y no sustituye una constante homónima', () => {
  const textProgram=parseProgram('Intenta:\n Lanza un error "problema"\nSi falla con mensaje:\n Si mensaje es igual a "problema":\n  Dime "texto"\n Fin\nFin')
  for (const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(textProgram,{engine,strictEngine:true}).output,['texto'],engine)
  assert.deepEqual(runExport(textProgram),['texto'])

  const constantProgram=parseProgram('Guarda constante mensaje como "original"\nIntenta:\n Lanza un error "problema"\nSi falla con mensaje:\n Dime "no debe entrar"\nFin')
  for (const engine of ['interpreter','jit'] as const)
    assert.throws(()=>executeProgram(constantProgram,{engine,strictEngine:true}),/constante/i,engine)
  assert.throws(()=>runExport(constantProgram),/constante/i)
})

test('EXP-01: nombres de variables no ocultan primitivas usadas por el runtime exportado', () => {
  for (const name of ['Error','WeakMap','WeakSet','Map','Set','undefined','globalThis']) {
    const program:Program={functions:[],instructions:[{kind:'store',name,value:{kind:'literal',value:5},line:1},{kind:'store',name:'a',value:{kind:'list',items:[]},line:2},{kind:'store',name:'b',value:{kind:'list',items:[]},line:3},{kind:'condition',line:4,condition:{kind:'compare',left:{kind:'memory',name:'a'},operator:'igual',right:{kind:'memory',name:'b'}},body:[{kind:'print',text:'"ok"',line:5}],otherwise:[]}]}
    assert.deepEqual(runExport(program), ['ok'], name)
  }
})

test('EXP-07: transformaciones exportadas respetan formato, longitud y tipos', () => {
  const expressions:import('../src/ismacode/types.js').Expression[] = [
    {kind:'transform',operation:'mayusculas',value:{kind:'literal',value:true}},
    {kind:'transform',operation:'minusculas',value:{kind:'list',items:[{kind:'literal',value:'HOLA'},{kind:'literal',value:false}]}},
    {kind:'transform',operation:'longitud',value:{kind:'object',fields:[{name:'x',value:{kind:'literal',value:1}}]}},
    {kind:'transform',operation:'longitud',value:{kind:'literal',value:1234}},
  ]
  for (const expression of expressions) {
    const program:Program={functions:[],instructions:[{kind:'store',name:'x',value:expression,line:1},{kind:'print',text:'x',line:2}]}
    assert.deepEqual(runExport(program),executeProgram(program,{engine:'interpreter'}).output)
  }
  const invalid:Program={functions:[],instructions:[{kind:'store',name:'x',value:{kind:'transform',operation:'redondear',value:{kind:'literal',value:'4'}},line:1}]}
  assert.throws(() => executeProgram(invalid,{engine:'interpreter'}),/redondear/i)
  assert.throws(() => runExport(invalid),/redondear/i)
})

test('EXP-07: elemento aleatorio evalúa origen una vez y rechaza entradas inválidas', () => {
  const call:import('../src/ismacode/types.js').Expression={kind:'call',name:'origen',arguments:[]}
  const program:Program={functions:[{name:'origen',parameters:[],line:1,body:[{kind:'change',name:'cuenta',operator:'sumar',value:{kind:'literal',value:1},line:2},{kind:'return',value:{kind:'list',items:[{kind:'literal',value:7}]},line:3}]}],instructions:[{kind:'store',name:'cuenta',value:{kind:'literal',value:0},line:4},{kind:'store',name:'x',value:{kind:'random-item',source:call},line:5},{kind:'print',text:'cuenta',line:6}]}
  assert.deepEqual(runExport(program),executeProgram(program,{engine:'interpreter'}).output)
  for (const source of [{kind:'list' as const,items:[]},{kind:'literal' as const,value:3}]) {
    const invalid:Program={functions:[],instructions:[{kind:'store',name:'x',value:{kind:'random-item',source},line:1}]}
    assert.throws(() => executeProgram(invalid,{engine:'interpreter'}),/lista/i)
    assert.throws(() => runExport(invalid),/lista/i)
  }
})

test('EXP-07: leer JSON solo acepta texto', () => {
  const invalid:Program={functions:[],instructions:[{kind:'store',name:'x',value:{kind:'from-json',value:{kind:'literal',value:7}},line:1}]}
  assert.throws(() => executeProgram(invalid,{engine:'interpreter'}),/texto/i)
  assert.throws(() => runExport(invalid),/texto/i)
})

test('EXP-07: Repite evalúa cantidad una sola vez, valida entero y acota el bucle', () => {
  const source='veces es 3\nRepite veces veces:\n Resta 1 a veces\nFin\nDime veces'
  const program=parseProgram(source)
  assert.deepEqual(runExport(program),executeProgram(program,{engine:'interpreter'}).output)
  for (const value of [-1, 1.5, '3', 100001]) {
    const invalid:Program={functions:[],instructions:[{kind:'repeat',times:{kind:'literal',value},body:[],line:1}]}
    assert.throws(() => executeProgram(invalid,{engine:'interpreter'}),/repetici[oó]n|repeticiones/i)
    assert.throws(() => runExport(invalid),/repetici[oó]n|repeticiones/i)
  }
})

test('EXP-07: Mientras tiene límite y no captura errores de sandbox', () => {
  const program:Program={functions:[],instructions:[{kind:'try-catch',line:1,body:[{kind:'while',line:2,condition:{kind:'truthy',value:{kind:'literal',value:true}},body:[]}],handler:[{kind:'print',text:'"capturado"',line:3}]}]}
  assert.throws(() => executeProgram(program,{engine:'interpreter',maxSteps:300000}),/límite/i)
  assert.throws(() => runExport(program),/límite/i)
})

test('EXP-07: elemento temporal de Para cada puede modificarse sin alterar lista ni variable externa', () => {
  const program=parseProgram('item es 99\nGuarda lista como una lista con 1, 2\nPara cada item en lista:\n Suma 1 a item\n Dime item\nFin\nDime item')
  assert.deepEqual(runExport(program),executeProgram(program,{engine:'interpreter'}).output)
})

test('SEC-07/EXP-07: salida y JSON exportados limitan DAGs antes de expandirlos', () => {
  const ins:Program['instructions']=[{kind:'store',name:'a',line:1,value:{kind:'object',fields:[{name:'x',value:{kind:'literal',value:'x'.repeat(100)}}]}}]
  for (let i=0;i<14;i++) ins.push({kind:'store',name:'a',line:i+2,value:{kind:'object',fields:[{name:'a',value:{kind:'memory',name:'a'}},{name:'b',value:{kind:'memory',name:'a'}}]}})
  for (const action of [{kind:'print' as const,text:'a',line:20},{kind:'store' as const,name:'json',value:{kind:'to-json' as const,value:{kind:'memory' as const,name:'a'}},line:20}]) {
    const program:Program={functions:[],instructions:[...ins,action]}
    assert.throws(() => executeProgram(program,{engine:'interpreter'}),/límite/i)
    assert.throws(() => runExport(program),/límite/i)
  }
})

test('SEC-R3-06/EXP-07: JSON exportado rechaza profundidades y números fuera de límites', () => {
  for (const text of ['['.repeat(102)+'0'+']'.repeat(102),'1e400']) {
    const program:Program={functions:[],instructions:[{kind:'store',name:'a',line:1,value:{kind:'from-json',value:{kind:'literal',value:text}}}]}
    assert.throws(() => executeProgram(program,{engine:'interpreter'}),/límite/i)
    assert.throws(() => runExport(program),/límite/i)
  }
})

test('SEC-08/EXP-07: límites de comparación y listas exportados no son capturables', () => {
  const arr=Array.from({length:100_000},(_,i)=>i)
  const base:Program['instructions']=[{kind:'store',name:'a',value:{kind:'literal',value:arr},line:1},{kind:'store',name:'b',value:{kind:'literal',value:[...arr]},line:2}]
  const cases:import('../src/ismacode/types.js').Instruction[]=[
    {kind:'condition',line:3,condition:{kind:'compare',left:{kind:'memory',name:'a'},operator:'igual',right:{kind:'memory',name:'b'}},body:[],otherwise:[]},
    {kind:'append',name:'a',value:{kind:'literal',value:1},line:3},
  ]
  for (const instruction of cases) {
    const program:Program={functions:[],instructions:[...base,{kind:'try-catch',line:3,body:[instruction],handler:[{kind:'print',text:'"capturado"',line:4}]}]}
    assert.throws(() => executeProgram(program,{engine:'interpreter'}),/límite/i)
    assert.throws(() => runExport(program),/límite/i)
  }
})

test('EXP-R2-02: constantes declaradas tras variables o dentro de bloques siguen protegidas', () => {
  for (const source of [
    'x es 1\nGuarda constante x como 2\nIntenta:\n Suma 1 a x\nSi falla:\n Dime "bloqueado"\nFin\nDime x',
    'x es 1\nSi verdadero:\n Guarda constante x como 2\nFin\nIntenta:\n Guarda x como 3\nSi falla:\n Dime "bloqueado"\nFin\nDime x',
    'x es 1\nSi falso:\n Guarda constante x como 2\nFin\nGuarda x como 3\nDime x',
    'Para f:\n Guarda constante local como 5\n Dime local\nFin\nHaz f\nHaz f',
  ]) {
    const program=parseProgram(source)
    assert.deepEqual(runExport(program),executeProgram(program,{engine:'interpreter'}).output,source)
  }
})

test('EXP-R2-02: constante impide enlazar variable temporal de bucles', () => {
  const program=parseProgram('Guarda constante i como 7\nIntenta:\n Para i desde 1 hasta 2:\n  Dime i\n Fin\nSi falla:\n Dime "bloqueado"\nFin\nDime i')
  assert.deepEqual(runExport(program),executeProgram(program,{engine:'interpreter'}).output)
})

test('EXP-07: bloques de prueba exportados aíslan variables y registran fallos sin abortar', () => {
  const source='x es 1\nPrueba "aislada":\n Guarda x como 9\n Dime x\nFin\nPrueba "falla":\n Asegura que 1 es igual a 2\nFin\nDime x'
  // armamos la verificación en el ast para no depender
  // de variantes de sintaxis para asegura/verifica.
  const program=parseProgram(source)
  const second=program.instructions.find(i=>i.kind==='test-block'&&i.name==='falla')
  assert.ok(second?.kind==='test-block')
  second.body=[{kind:'assert',description:'comparación',line:7,condition:{kind:'compare',left:{kind:'literal',value:1},operator:'igual',right:{kind:'literal',value:2}}}]
  assert.deepEqual(runExport(program),executeProgram(program,{engine:'interpreter'}).output)
})

test('EXP-07: una tarea llamada desde Prueba no altera variables exteriores tras salir', () => {
  const program=parseProgram('x es 1\nPara subir:\n Suma 1 a x\nFin\nPrueba "aislada":\n Haz subir\nFin\nDime x')
  assert.deepEqual(runExport(program),executeProgram(program,{engine:'interpreter'}).output)
})

test('RUN-10: comparación contiene exactamente exportada respeta mayúsculas, tildes y listas',()=>{
  const src='t es "CAFÉ"\nlista es ["Árbol", "cafe"]\nSi t contiene "cafe":\n Dime "normal"\nFin\nSi t contiene exactamente "CAFÉ":\n Dime "exacto"\nFin\nSi t no contiene exactamente "cafe":\n Dime "distinto"\nFin\nSi lista contiene exactamente "Árbol":\n Dime "lista"\nFin\nSi lista no contiene exactamente "arbol":\n Dime "estricta"\nFin'
  const program=parseProgram(src);const expected=['normal','exacto','distinto','lista','estricta']
  for(const engine of ['interpreter','jit'] as const) assert.deepEqual(executeProgram(program,{engine}).output,expected)
  assert.deepEqual(runExport(program),expected)
})

test('EXP-01/02: nombres reservados y codificados permanecen distintos también como funciones y parámetros',()=>{
  const names=['class','return','delete','let','eval','arguments','año','ano','π','ω','_isma_class','_match_1']
  const program:Program={functions:[],instructions:[]}
  names.forEach((name,i)=>program.instructions.push({kind:'store',name,value:{kind:'literal',value:i},line:i+1}))
  for(const name of names)program.instructions.push({kind:'print',text:name,line:30})
  const expected=names.map((_,i)=>String(i))
  assert.deepEqual(runExport(program),expected)
  assert.deepEqual(executeProgram(program,{engine:'interpreter'}).output,expected)
  const functions:Program={functions:[{name:'class',parameters:['π','ω'],line:1,body:[{kind:'print',text:'"{π}-{ω}"',line:2}]}],instructions:[{kind:'call',name:'class',arguments:[{kind:'literal',value:7},{kind:'literal',value:9}],line:3}]}
  assert.deepEqual(runExport(functions),['7-9'])
})

test('EXP-06: igualdad, vacío y rangos descendentes coinciden en un solo programa',()=>{
  const program=parseProgram('a es "CAFÉ"\nb es "cafe"\nobj es desde JSON "{}"\nSi a es igual a b:\n Dime "igual"\nFin\nSi obj está vacío:\n Dime "vacío"\nFin\nDesde 3 hasta 1 como i:\n Dime i\nFin')
  assert.deepEqual(runExport(program),['igual','vacío','3','2','1'])
  assert.deepEqual(runExport(program),executeProgram(program,{engine:'interpreter'}).output)
})

test('RUN-R3-06: longitud de grafemas y valores no textuales tiene contrato común',()=>{
  const program=parseProgram('x es la longitud de "👨‍👩‍👧‍👦"\ny es la longitud de "ñ"\nt es la longitud de verdadero\nf es la longitud de falso\nn es la longitud de nulo\nd es la longitud de 12.5\nl es la longitud de una lista con 1, 2\no es la longitud de un objeto con x: 1, y: 2\nDime "{x} {y} {t} {f} {n} {d} {l} {o}"')
  const expected=['1 1 9 5 4 4 2 2']
  assert.deepEqual(runExport(program),expected)
  for(const engine of ['interpreter','jit'] as const)
    assert.deepEqual(executeProgram(program,{engine,strictEngine:true}).output,expected,engine)
})
