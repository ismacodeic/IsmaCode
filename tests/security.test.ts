import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { exportProgramToJavaScript, parseProgram } from '../src/ismacode/interpreter.js'
import { startStudioServer } from '../src/ismacode/studio-server.js'

test('SEC-01: las barras invertidas no permiten inyectar código al exportar', () => {
  const source = 'Dime "hola\\`); globalThis.pwned = true; //"'
  const javascript = exportProgramToJavaScript(parseProgram(source))
  const output: string[] = []
  const context = { console: { log: (value: string) => output.push(value) }, pwned: false }
  vm.runInNewContext(javascript, context, { timeout: 1000 })
  assert.equal(context.pwned, false)
  assert.deepEqual(output, ['hola\\`); globalThis.pwned = true; //'])
})

test('WEB-03: el modo vista previa no permite ejecutar código por HTTP', async () => {
  const studio = await startStudioServer({ mode: 'preview' })
  try {
    const response = await fetch(`${studio.url}/api/run`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'Dime "ejecutado"' }),
    })
    assert.equal(response.status, 403)
  } finally { await studio.close() }
})

test('SEC-11: Studio aísla el iframe de vista previa', async () => {
  const studio = await startStudioServer()
  try {
    const html = await (await fetch(studio.url)).text()
    assert.match(html, /<iframe\b[^>]*\bsandbox=["']allow-scripts["']/)
  } finally { await studio.close() }
})

test('SEC-02: una URL HTTP malformada responde 400 sin detener Studio', async () => {
  const { connect } = await import('node:net')
  const studio = await startStudioServer()
  try {
    const response = await new Promise<string>((resolve, reject) => {
      const socket = connect(studio.port, '127.0.0.1', () => {
        socket.write(`GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${studio.port}\r\nConnection: close\r\n\r\n`)
      })
      let data = ''
      socket.setEncoding('utf8')
      socket.on('data', chunk => { data += chunk })
      socket.on('end', () => resolve(data))
      socket.on('error', reject)
    })
    assert.match(response, /^HTTP\/1\.1 400/)
    assert.equal((await fetch(studio.url)).status, 200)
  } finally { await studio.close() }
})

test('SEC-R2-04: igualdad maneja ciclos, DAGs y desigualdades sin desbordar', async () => {
  const { valuesEqual } = await import('../src/ismacode/shared.js')
  const { formatTraceValue } = await import('../src/web/trace-presentation.js')
  type Value = import('../src/ismacode/types.js').IsmaValue
  const a: Value[] = [], b: Value[] = []
  a.push(a); b.push(b)
  assert.equal(valuesEqual(a, b), true)
  assert.doesNotThrow(() => formatTraceValue(a))
  let x: Value = 1, y: Value = 1
  for (let i = 0; i < 25; i++) { x = [x, x]; y = [y, y] }
  assert.equal(valuesEqual(x, y), true)
  assert.equal(valuesEqual([1, [2]], [1, [3]]), false)
})

test('SEC-06 y SEC-R2-02: paquetes deduplicados y sin escape por symlink', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { loadProgramFile } = await import('../src/ismacode/modules.js')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'isma-modulos-'))
  try {
    await fs.writeFile(path.join(dir, 'isma.json'), '{}')
    const root = path.join(dir, '.isma', 'paquetes')
    for (let i = 0; i < 15; i++) {
      const pkg = path.join(root, `p${i}`)
      await fs.mkdir(pkg, { recursive: true })
      await fs.writeFile(path.join(pkg, 'isma.json'), JSON.stringify({ name: `p${i}`, version: '1.0.0', entry: 'main.ic' }))
      await fs.writeFile(path.join(pkg, 'main.ic'), i === 14 ? 'Dime "final"' : `Usa el paquete p${i + 1}\nUsa el paquete p${i + 1}`)
    }
    const main = path.join(dir, 'main.ic')
    await fs.writeFile(main, 'Usa el paquete p0')
    assert.equal((await loadProgramFile(main)).trim(), 'Dime "final"')
    const entry = path.join(root, 'p14', 'main.ic')
    await fs.unlink(entry)
    await fs.symlink(main, entry)
    await assert.rejects(() => loadProgramFile(main), /carpeta|enlace/i)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

test('SEC-R2-02: la expansión de módulos limita el tamaño agregado antes del parseo', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { loadProgramFile } = await import('../src/ismacode/modules.js')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'isma-module-size-'))
  try {
    await fs.writeFile(path.join(root, 'isma.json'), '{}')
    const packages = path.join(root, '.isma', 'paquetes')
    for (const name of ['grande-a', 'grande-b']) {
      const directory = path.join(packages, name)
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(path.join(directory, 'isma.json'), JSON.stringify({ name, version: '1.0.0', entry: 'main.ic' }))
      await fs.writeFile(path.join(directory, 'main.ic'), `Dime "${'x'.repeat(130_000)}"`)
    }
    const main = path.join(root, 'main.ic')
    await fs.writeFile(main, 'Usa el paquete grande-a\nUsa el paquete grande-b')
    await assert.rejects(() => loadProgramFile(main), /código expandido supera el límite/i)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('PKG-04/SEC-R2-02: las dependencias compartidas se expanden una sola vez en orden estable', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { loadProgramFile } = await import('../src/ismacode/modules.js')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'isma-package-dag-'))
  try {
    await fs.writeFile(path.join(root, 'isma.json'), '{}')
    const packages = path.join(root, '.isma', 'paquetes')
    const define = async (name: string, source: string) => {
      const directory = path.join(packages, name)
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(path.join(directory, 'isma.json'), JSON.stringify({ name, version: '1.0.0', entry: 'main.ic' }))
      await fs.writeFile(path.join(directory, 'main.ic'), source)
    }
    await define('comun', 'Dime "compartido"')
    await define('rama-a', 'Usa el paquete comun\nDime "A"')
    await define('rama-b', 'Usa el paquete comun\nDime "B"')
    await define('raiz', 'Usa el paquete rama-a\nUsa el paquete rama-b\nDime "raíz"')
    const main = path.join(root, 'main.ic')
    await fs.writeFile(main, 'Usa el paquete raiz\nUsa el paquete rama-a\nDime "principal"')
    assert.equal(await loadProgramFile(main), [
      'Dime "compartido"', 'Dime "A"', 'Dime "B"', 'Dime "raíz"', 'Dime "principal"',
    ].join('\n'))
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('SEC-10 y SEC-R2-03: expansión web limita el total y no se captura con Intenta', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  type Instruction = import('../src/ismacode/types.js').Instruction
  type WebElementSpec = import('../src/ismacode/types.js').WebElementSpec
  const use = (name: string): WebElementSpec => ({ kind: 'component-use', name, arguments: [] })
  const definitions: Instruction[] = []
  for (let i = 0; i < 16; i++) definitions.push({
    kind: 'web-component-define', line: 1,
    component: { name: `c${i}`, line: 1, parameters: [], elements: i === 15 ? [{ kind: 'text', text: 'hola' }] : [use(`c${i + 1}`), use(`c${i + 1}`)] },
  })
  const page: Instruction = { kind: 'web-create', title: 'prueba', theme: 'claro', accent: '#000000', elements: [use('c0')], line: 1 }
  const guarded: Instruction = { kind: 'try-catch', body: [page], handler: [], line: 1 }
  assert.throws(() => executeProgram({ instructions: [...definitions, guarded], functions: [] }, { engine: 'interpreter' }), /límite|demasiados/i)
})

test('SEC-09: el registro limita la expansión antes del análisis', async () => {
  const { publishToRegistry, expandRegistryPackages } = await import('../src/ismacode/registry.js')
  const names=Array.from({length:8},(_,index)=>`prueba-limite-pr1-${index}`)
  for (const name of names)
    publishToRegistry({ name, version: '1.0.0', source: '# ' + 'x'.repeat(20_000) })
  assert.throws(() => expandRegistryPackages(names.map(name=>`Usa el paquete ${name}`).join('\n')), /límite/i)
})

test('SEC-R2-01: el parser limita instrucciones y expresiones inline anidadas', () => {
  const inline = 'Si 1 es igual a 1 entonces '.repeat(100) + 'Dime "ok"'
  const repeat = 'Repite 1 veces '.repeat(100) + 'Dime "ok"'
  const expression = 'Guarda x como ' + 'en JSON '.repeat(100) + '1'
  for (const source of [inline, repeat, expression]) {
    assert.throws(() => parseProgram(source), (error: unknown) => error instanceof Error && error.name === 'IsmaError' && /límite|64|profund/i.test(error.message))
  }
  assert.doesNotThrow(() => parseProgram('Dime "válido"'))
})

test('SEC-R3-02: Studio rechaza código anidado en el registro sin filtrar errores internos', async () => {
  const studio = await startStudioServer()
  try {
    const response = await fetch(`${studio.url}/api/registry`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'profundidad-prueba', version: '1.0.0', source: 'Si 1 es igual a 1 entonces '.repeat(1200) + 'Dime "ok"' }),
    })
    const body = await response.text()
    assert.equal(response.status, 400)
    assert.doesNotMatch(body, /RangeError|stack|pila de llamadas/i)
    assert.match(body, /límite|64|profund/i)
  } finally { await studio.close() }
})

test('SEC-R2-06: ordenar consume presupuesto y el límite no se puede capturar', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  type Instruction = import('../src/ismacode/types.js').Instruction
  const sort: Instruction = { kind: 'pipeline', source: { kind: 'memory', name: 'datos' }, steps: [{ kind: 'sort', direction: 'asc' }], targetName: 'resultado', line: 1 }
  const guarded: Instruction = { kind: 'try-catch', body: [sort], handler: [], line: 1 }
  const datos = Array.from({ length: 1000 }, (_, i) => `texto-${1000 - i}`)
  assert.throws(() => executeProgram({ instructions: [guarded], functions: [] }, { engine: 'interpreter', maxSteps: 10, initialMemory: new Map([['datos', datos]]) }), /límite seguro/)
})

test('SEC-R2-06: el presupuesto incluye las fases lineales de la ordenación', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  type Instruction = import('../src/ismacode/types.js').Instruction
  const sort: Instruction = { kind: 'pipeline', source: { kind: 'memory', name: 'datos' }, steps: [{ kind: 'sort', direction: 'asc' }], targetName: 'resultado', line: 1 }
  assert.throws(() => executeProgram({ instructions: [sort], functions: [] }, {
    engine: 'interpreter', maxSteps: 4, initialMemory: new Map([['datos', ['b', 'a']]]),
  }), /límite seguro/)
})

test('SEC-R2-06: materializar una tubería sin pasos consume presupuesto', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  type Instruction = import('../src/ismacode/types.js').Instruction
  const pipeline: Instruction = {
    kind: 'pipeline', source: { kind: 'memory', name: 'datos' }, steps: [], targetName: 'resultado', line: 1,
  }
  const data = Array.from({ length: 12 }, (_, index) => index)
  assert.throws(() => executeProgram({ instructions: [pipeline], functions: [] }, {
    engine: 'interpreter', maxSteps: 5, initialMemory: new Map([['datos', data]]),
  }), /límite seguro/)
  const complete = executeProgram({ instructions: [pipeline], functions: [] }, {
    engine: 'interpreter', maxSteps: 20, initialMemory: new Map([['datos', data]]),
  })
  assert.deepEqual(complete.memory.get('resultado'), data)

  const wideRow = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`campo${index}`, index]))
  const tablePipeline: Instruction[] = [
    { kind: 'table-create', name: 'tabla', line: 1 },
    { kind: 'table-insert', table: 'tabla', value: { kind: 'literal', value: wideRow }, line: 2 },
    { kind: 'pipeline', source: { kind: 'memory', name: 'tabla' }, steps: [], targetName: 'resultado', line: 3 },
  ]
  assert.throws(() => executeProgram({ instructions: tablePipeline, functions: [] }, { engine: 'interpreter', maxSteps: 5 }), /límite seguro/)
})

test('SEC-R2-06: tomar, saltar y revertir cuentan los elementos procesados', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  type Instruction = import('../src/ismacode/types.js').Instruction
  const data = Array.from({ length: 10 }, (_, index) => index)
  const steps: import('../src/ismacode/types.js').PipelineStep[] = [
    { kind: 'take', count: { kind: 'literal', value: data.length } },
    { kind: 'skip', count: { kind: 'literal', value: 0 } },
    { kind: 'reverse' },
  ]
  for (const step of steps) {
    const pipeline: Instruction = {
      kind: 'pipeline', source: { kind: 'memory', name: 'datos' }, steps: [step], targetName: 'resultado', line: 1,
    }
    assert.throws(() => executeProgram({ instructions: [pipeline], functions: [] }, {
      engine: 'interpreter', maxSteps: 12, initialMemory: new Map([['datos', data]]),
    }), /límite seguro/, step.kind)
  }
  const reversed: Instruction = {
    kind: 'pipeline', source: { kind: 'memory', name: 'datos' }, steps: [{ kind: 'reverse' }], targetName: 'resultado', line: 1,
  }
  assert.deepEqual(executeProgram({ instructions: [reversed], functions: [] }, {
    engine: 'interpreter', maxSteps: 20, initialMemory: new Map([['datos', data]]),
  }).memory.get('resultado'), [...data].reverse())
})

test('SEC-R2-10: bucles vacíos cuentan pasos y los topes no se capturan en ambos motores', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  const emptyLoop = parseProgram('Intenta:\n  Mientras 1 es igual a 1:\n  Fin\nSi falla con error:\n  Dime "escapado"\nFin')
  const tooMany = parseProgram('Guarda n como 100001\nIntenta:\n  Repite n veces:\n  Fin\nSi falla con error:\n  Dime "escapado"\nFin')
  for (const engine of ['interpreter', 'jit'] as const) {
    assert.throws(() => executeProgram(emptyLoop, { engine, maxSteps: 50 }), /límite seguro/)
    assert.throws(() => executeProgram(tooMany, { engine }), /límite seguro/)
  }
})

test('SEC-08: JSON e interpolación limitan DAGs antes de generar grandes cadenas en ambos motores', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  type Value = import('../src/ismacode/types.js').IsmaValue
  let dag: Value = 'abcdefghij'
  for (let i = 0; i < 18; i++) dag = [dag, dag]
  for (const engine of ['interpreter', 'jit'] as const) {
    for (const body of ['Guarda texto como en JSON a', 'Dime "{a}"']) {
      const program = parseProgram(`Intenta:\n  ${body}\nSi falla con error:\n  Dime "escapado"\nFin`)
      assert.throws(() => executeProgram(program, { engine, initialMemory: new Map([['a', dag]]) }), /límite seguro/i)
    }
    const ordinary = executeProgram(parseProgram('Guarda texto como en JSON a\nDime "{a}"'), { engine, initialMemory: new Map([['a', [1, true, 'x']]]) })
    assert.deepEqual(ordinary.output, ['1, verdadero, x'])
  }
})

test('SEC-08: el serializador seguro conserva JSON normal y rechaza ciclos', async () => {
  const { boundedJsonStringify, displayValue } = await import('../src/ismacode/text.js')
  type Value = import('../src/ismacode/types.js').IsmaValue
  const value: Value = { frase: 'línea\n"sí"', lista: [null, 1, true, { k: 'v' }] }
  assert.equal(boundedJsonStringify(value), JSON.stringify(value))
  assert.equal(boundedJsonStringify(value, true), JSON.stringify(value, null, 2))
  const cyclic: Value[] = []; cyclic.push(cyclic)
  assert.throws(() => boundedJsonStringify(cyclic), /circular/)
  assert.throws(() => displayValue(cyclic), /circular/)
})

test('SEC-12: el snapshot conserva claves sensibles como datos sin cambiar su prototipo', async () => {
  const { executePlaygroundRequest } = await import('../src/web/playground.js')
  const result = executePlaygroundRequest({ source: 'Guarda __proto__ como un objeto con p: 1\nGuarda constructor como "dato"', includeExport: true })
  assert.equal(result.status, 200)
  if ('memorySnapshot' in result.body && result.body.memorySnapshot) {
    const snapshot=result.body.memorySnapshot
    assert.equal(Object.getPrototypeOf(snapshot), null)
    assert.equal(Object.hasOwn(snapshot, '__proto__'), true)
    assert.equal(Object.hasOwn(snapshot, 'constructor'), true)
    assert.equal(snapshot.constructor,'dato')
  } else assert.fail('falta snapshot')
})

test('SEC-03: Studio rechaza POST simples o de origen externo, sin romper clientes locales', async () => {
  const studio = await startStudioServer()
  try {
    const body = JSON.stringify({ source: 'Dime "ok"' })
    const post = (headers: Record<string, string>) => fetch(`${studio.url}/api/run`, { method: 'POST', headers, body })
    assert.equal((await post({ 'content-type': 'text/plain' })).status, 415)
    assert.equal((await post({ 'content-type': 'application/json', origin: 'https://atacante.example' })).status, 403)
    assert.equal((await post({ 'content-type': 'application/json', origin: 'null' })).status, 403)
    assert.equal((await post({ 'content-type': 'application/json', origin: studio.url })).status, 403)
    assert.equal((await post({ 'content-type': 'application/json' })).status, 200)
    const home = await fetch(studio.url)
    const html = await home.text()
    const token = html.match(/"csrfToken":"([a-f0-9]+)"/)?.[1]
    assert.ok(token)
    assert.equal((await post({ 'content-type': 'application/json', origin: studio.url, 'x-isma-csrf': token })).status, 200)
    let multiplayerBody = JSON.stringify({ room: 'csrf-test', playerId: 'p1' })
    const multiplayerPost = (headers: Record<string, string>, body = multiplayerBody) => fetch(`${studio.url}/api/multiplayer`, {
      method: 'POST', headers, body,
    })
    assert.equal((await multiplayerPost({ 'content-type': 'application/json', origin: 'null' })).status, 403)
    assert.equal((await multiplayerPost({ 'content-type': 'application/json', origin: studio.url })).status, 403)
    const multiplayerHeaders = { 'content-type': 'application/json', origin: studio.url, 'x-isma-csrf': token }
    const fractionalCapacity = await multiplayerPost(multiplayerHeaders, JSON.stringify({ room: 'invalid-capacity', playerId: 'p2', maxPlayers: 2.9 }))
    assert.equal(fractionalCapacity.status, 400)
    for (const [index, color] of ['#abcde', '#abcdefg'].entries()) {
      const normalizedAppearance = await multiplayerPost(multiplayerHeaders, JSON.stringify({
        room: `appearance-${index}`, playerId: `p${index + 3}`, color, shape: 'INVALID_SHAPE',
      }))
      assert.equal(normalizedAppearance.status, 200)
      const appearance = await normalizedAppearance.json() as { players: Array<{ color: string; shape: string }> }
      assert.deepEqual([appearance.players[0].color, appearance.players[0].shape], ['#22c55e', 'nave'])
    }
    const firstPlayer = await multiplayerPost(multiplayerHeaders)
    assert.equal(firstPlayer.status, 200)
    const playerToken = ((await firstPlayer.json()) as { playerToken: string }).playerToken
    assert.match(playerToken, /^[a-f0-9]{64}$/)
    const missingPlayerToken = await multiplayerPost(multiplayerHeaders)
    assert.equal(missingPlayerToken.status, 403)
    assert.equal((await missingPlayerToken.json() as { code: string }).code, 'PLAYER_SESSION_INVALID')
    multiplayerBody = JSON.stringify({ room: 'csrf-test', playerId: 'p1', playerToken: 'f'.repeat(64) })
    const invalidPlayerToken = await multiplayerPost(multiplayerHeaders)
    assert.equal(invalidPlayerToken.status, 403)
    assert.equal((await invalidPlayerToken.json() as { code: string }).code, 'PLAYER_SESSION_INVALID')
    multiplayerBody = JSON.stringify({ room: 'csrf-test', playerId: 'p1', playerToken, score: 2 })
    const playerUpdate = await multiplayerPost(multiplayerHeaders)
    assert.equal(playerUpdate.status, 200)
    const updateBody = await playerUpdate.json() as { players: Array<Record<string, unknown>> }
    assert.equal(Object.hasOwn(updateBody.players[0], 'playerToken'), false)
    multiplayerBody = JSON.stringify({ room: 'csrf-test', playerId: 'p1', action: 'leave' })
    assert.equal((await multiplayerPost(multiplayerHeaders)).status, 403)
    multiplayerBody = JSON.stringify({ room: 'csrf-test', playerId: 'p1', playerToken, action: 'leave' })
    assert.equal((await multiplayerPost(multiplayerHeaders)).status, 200)
    const http = await import('node:http')
    const invalidHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      const request = http.get(studio.url, { headers: { host: `evil.example:${studio.port}` }, agent: false }, response => { response.resume(); resolve(response.statusCode) })
      request.on('error', reject)
    })
    assert.equal(invalidHostStatus, 403)
    assert.equal(home.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(home.headers.get('x-frame-options'), 'DENY')
    assert.equal(home.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(home.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()')
    assert.equal(home.headers.get('cross-origin-resource-policy'), 'same-origin')
  } finally { await studio.close() }
})

test('SEC-03: Studio no se expone a la red sin token y protege el acceso configurado', async () => {
  await assert.rejects(() => startStudioServer({ host: '0.0.0.0', port: 0 }), /ISMA_STUDIO_ACCESS_TOKEN/i)
  await assert.rejects(() => startStudioServer({ host: '127.0.0.1', port: 0, accessToken: 'corto' }), /32 y 256/i)
  const token = 'a'.repeat(64)
  const studio = await startStudioServer({ host: '127.0.0.1', port: 0, accessToken: token })
  try {
    const unauthorized = await fetch(studio.url)
    assert.equal(unauthorized.status, 401)
    assert.match(unauthorized.headers.get('www-authenticate') ?? '', /Basic/i)
    const basic = `Basic ${Buffer.from(`isma:${token}`).toString('base64')}`
    assert.equal((await fetch(studio.url, { headers: { authorization: `Bearer ${'b'.repeat(64)}` } })).status, 401)
    const home = await fetch(studio.url, { headers: { authorization: basic } })
    assert.equal(home.status, 200)
    const html = await home.text()
    const csrf = html.match(/"csrfToken":"([a-f0-9]+)"/)?.[1]
    assert.ok(csrf)
    const response = await fetch(`${studio.url}/api/run`, {
      method: 'POST',
      headers: { authorization: basic, origin: studio.url, 'x-isma-csrf': csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'Dime "autenticado"' }),
    })
    assert.equal(response.status, 200)
    const noAuthPost = await fetch(`${studio.url}/api/run`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'Dime "no"' }),
    })
    assert.equal(noAuthPost.status, 401)
  } finally { await studio.close() }
})

test('SEC-11: multijugador limita tráfico y tamaño de cada actualización', async () => {
  const studio = await startStudioServer({ host: '127.0.0.1', port: 0 })
  try {
    const oversized = await fetch(`${studio.url}/api/multiplayer`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ room: 'sala', playerId: 'p1', extra: 'x'.repeat(20_000) }),
    })
    assert.equal(oversized.status, 413)
    for (let i = 0; i < 59; i++) assert.equal((await fetch(`${studio.url}/api/multiplayer`)).status, 200)
    const limited = await fetch(`${studio.url}/api/multiplayer`)
    assert.equal(limited.status, 429)
    assert.match(limited.headers.get('retry-after') ?? '', /^\d+$/)
  } finally { await studio.close() }
})

test('SEC-11: el límite de salas no expulsa la sala activa más antigua', async () => {
  if (process.platform !== 'linux') return
  const http = await import('node:http')
  const studio = await startStudioServer({ host: '127.0.0.1', port: 0 })
  try {
    const html = await (await fetch(studio.url)).text()
    const csrf = html.match(/"csrfToken":"([a-f0-9]+)"/)?.[1]
    assert.ok(csrf)
    const post = (localAddress: string, payload: unknown) => new Promise<{
      status: number | undefined; retryAfter: string | undefined; body: string
    }>((resolve, reject) => {
      const request = http.request({
        hostname: '127.0.0.1', port: studio.port, path: '/api/multiplayer', method: 'POST',
        localAddress, agent: false,
        headers: {
          'content-type': 'application/json', origin: studio.url, 'x-isma-csrf': csrf,
        },
      }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(Buffer.from(chunk)))
        response.on('end', () => resolve({
          status: response.statusCode,
          retryAfter: response.headers['retry-after']?.toString(),
          body: Buffer.concat(chunks).toString('utf8'),
        }))
      })
      request.on('error', reject)
      request.end(JSON.stringify(payload))
    })

    for (let index = 0; index < 200; index++) {
      const response = await post(`127.0.0.${2 + index % 4}`, {
        room: `room-${index}`, playerId: 'p', maxPlayers: 4,
      })
      assert.equal(response.status, 200, `room ${index}: ${response.body}`)
    }
    const full = await post('127.0.0.2', { room: 'room-extra', playerId: 'p' })
    assert.equal(full.status, 503)
    assert.equal(full.retryAfter, '12')
    const first = await fetch(`${studio.url}/api/multiplayer?room=room-0`)
    const firstBody = await first.json() as { players: Array<{ id: string }> }
    assert.deepEqual(firstBody.players.map(player => player.id), ['p'])
  } finally { await studio.close() }
})

test('SEC-07: instalación remota verifica nombre, versión, transporte e integridad fijada', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { installRemotePackage } = await import('../src/ismacode/packages.js')
  const { computeIntegrity } = await import('../src/ismacode/registry.js')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'isma-remoto-'))
  const source = 'Dime "hola"'
  const response = (name: string, version = '1.0.0', code = source) => (async () => new Response(JSON.stringify({ package: { name, version, entry: 'main.ic', source: code, integrity: computeIntegrity(code) } }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch
  try {
    await fs.writeFile(path.join(dir, 'isma.json'), JSON.stringify({ name: 'app', version: '1.0.0', entry: 'main.ic', dependencies: {} }))
    await assert.rejects(() => installRemotePackage('inocente', dir, { registryUrl: 'https://example.org/registry', fetchImpl: response('matematicas') }), /nombre|solicitado/i)
    await assert.rejects(() => installRemotePackage('inocente@1.0.0', dir, { registryUrl: 'https://example.org/registry', fetchImpl: response('inocente', '2.0.0') }), /versión|solicitad/i)
    await assert.rejects(() => installRemotePackage('inocente', dir, { registryUrl: 'http://example.org/registry', fetchImpl: response('inocente') }), /https/i)
    await fs.writeFile(path.join(dir, 'isma.lock'), JSON.stringify({ version: 1, packages: { inocente: { version: '1.0.0', source: 'https://example.org/registry', integrity: computeIntegrity(source) } } }))
    await assert.rejects(() => installRemotePackage('inocente', dir, { registryUrl: 'https://example.org/registry', fetchImpl: response('inocente', '1.0.0', 'Dime "otro"') }), /integridad/i)
    const noIntegrity: typeof fetch = async () => new Response(JSON.stringify({ package: { name: 'inocente', version: '1.0.0', entry: 'main.ic', source } }))
    const malformedIntegrity: typeof fetch = async () => new Response(JSON.stringify({ package: { name: 'inocente', version: '1.0.0', entry: 'main.ic', source, integrity: 'sha256-falso' } }))
    await assert.rejects(() => installRemotePackage('inocente', dir, { registryUrl: 'https://example.org/registry', fetchImpl: noIntegrity }), /integridad.*SHA-256/i)
    await assert.rejects(() => installRemotePackage('inocente', dir, { registryUrl: 'https://example.org/registry', fetchImpl: malformedIntegrity }), /integridad.*SHA-256/i)
    await assert.rejects(() => installRemotePackage('inocente', dir, { registryUrl: 'https://example.org/registry', fetchImpl: response('inocente', '2.0.0') }), /versión|isma.lock/i)
    assert.equal((await installRemotePackage('inocente', dir, { registryUrl: 'https://example.org/registry', fetchImpl: response('inocente') })).name, 'inocente')
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

test('SEC-R2-05: saneado acotado de DAGs y ciclos no genera una respuesta explosiva', async () => {
  const { sanitizeValue } = await import('../src/web/playground.js')
  type Value = import('../src/ismacode/types.js').IsmaValue
  const cyclic: Value[] = []; cyclic.push(cyclic)
  assert.doesNotThrow(() => JSON.stringify(sanitizeValue(cyclic)))
  let dag: Value = 'x'
  for (let i = 0; i < 9; i++) dag = Array(10).fill(dag) as Value[]
  const start = Date.now()
  const output = JSON.stringify(sanitizeValue(dag))
  assert.ok(output.length < 100_000)
  assert.ok(Date.now() - start < 2000)
})

test('SEC-R2-05: los artefactos del playground se clonan, acotan y sanea su texto', async () => {
  const { executePlaygroundRequest, sanitizeValue } = await import('../src/web/playground.js')
  const sourceText = 'x'.repeat(3_000)
  const result = executePlaygroundRequest({
    source: `Crea una página web llamada "Vista"\nPon un texto "${sourceText}"\nFin`,
    includeExport: true,
  })
  assert.equal(result.status, 200)
  if (!('artifacts' in result.body) || result.body.artifacts?.[0]?.kind !== 'web')
    assert.fail('se esperaba un artefacto web saneado')
  const text = result.body.artifacts[0].elements.find(element => element.kind === 'text')
  assert.ok(text?.kind === 'text')
  assert.equal(text.text, sourceText.slice(0, 2_000) + '…')
  assert.ok(result.body.desktopHtml)
  assert.doesNotMatch(result.body.desktopHtml, new RegExp(sourceText))

  const wide: Record<string, import('../src/ismacode/types.js').IsmaValue> = Object.create(null) as Record<string, import('../src/ismacode/types.js').IsmaValue>
  for (let i = 0; i < 2_000; i++) wide[`campo-${i}`] = i
  const sanitized = sanitizeValue(wide) as Record<string, import('../src/ismacode/types.js').IsmaValue>
  assert.equal(Object.keys(sanitized).length, 51)
  assert.equal(sanitized['…'], 'campos omitidos por seguridad')
})

test('SEC-R2-05: nunca devuelve HTML de vista previa truncado a mitad del documento', async () => {
  const { executePlaygroundRequest } = await import('../src/web/playground.js')
  const source = 'Crea una página web llamada "Prueba"\n' + Array(100).fill('  Pon un texto "' + 'x'.repeat(500) + '"').join('\n') + '\nFin'
  const result = executePlaygroundRequest({ source, includeExport: true })
  assert.equal(result.status, 200)
  if ('desktopHtml' in result.body && result.body.desktopHtml) assert.match(result.body.desktopHtml.trimEnd(), /<\/html>$/i)
})

test('SEC-R3-02: JSON inválido en registro se rechaza sin error interno', async () => {
  const studio = await startStudioServer()
  try {
    const response = await fetch(`${studio.url}/api/registry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })
    assert.equal(response.status, 400)
    assert.match(await response.text(), /JSON/i)
  } finally { await studio.close() }
})

test('SEC-12: abrir enlaces rechaza esquemas no web y no usa cmd.exe en Windows', async () => {
  const { getBrowserOpenCandidates } = await import('../src/ismacode/termux.js')
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'https://example.org/\necho', 'http://user:secret@example.org/']) {
    assert.deepEqual(getBrowserOpenCandidates(url, { platform: 'win32' }), [])
  }
  const safe = getBrowserOpenCandidates('https://example.org/?x=1&y=2', { platform: 'win32' })
  assert.ok(safe.length)
  assert.ok(safe.every(([command]) => !/^cmd(?:\.exe)?$/i.test(command)))
  assert.ok(safe.some(([, args]) => args.some(arg => arg.includes('x=1&y=2'))))
})

test('SEC-02: un fallo inesperado del manejador devuelve 500 sin detener Studio', async () => {
  const { spawnSync } = await import('node:child_process')
  const studioModule = new URL('../src/ismacode/studio-server.js', import.meta.url).href
  const script = `
    import { startStudioServer } from ${JSON.stringify(studioModule)};
    const server = await startStudioServer();
    const lower = String.prototype.toLowerCase;
    String.prototype.toLowerCase = function (...args) { if (this.toString() === 'forzar-fallo') throw new Error('interno'); return lower.apply(this, args) };
    const result = await fetch(server.url + '/api/registry?q=forzar-fallo');
    String.prototype.toLowerCase = lower;
    if (result.status !== 500 || /stack|TypeError/.test(await result.text())) process.exitCode = 1;
    if ((await fetch(server.url)).status !== 200) process.exitCode = 2;
    await server.close();
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 3000 })
  assert.equal(result.status, 0, result.stderr)
})

test('los límites de memoria y profundidad no se capturan con Intenta en ninguno de los motores', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  const listProgram = parseProgram('Intenta:\n  Añade 1 a datos\nSi falla con error:\n  Dime "escapado"\nFin')
  const recursive = parseProgram('Para f con n:\n  Guarda x como el resultado de f con n\n  Devuelve x\nFin\nIntenta:\n  Guarda a como el resultado de f con 1\nSi falla con error:\n  Dime "escapado"\nFin')
  for (const engine of ['interpreter', 'jit'] as const) {
    assert.throws(() => executeProgram(listProgram, { engine, initialMemory: new Map([['datos', Array(100_000).fill(1)]]) }), /límite/i)
    assert.throws(() => executeProgram(recursive, { engine }), /límite seguro/i)
  }
})

test('el presupuesto de igualdad tampoco es capturable en los dos motores', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  const program = parseProgram('Intenta:\n  Si a es igual a b:\n    Dime "iguales"\n  Fin\nSi falla con error:\n  Dime "escapado"\nFin')
  for (const engine of ['interpreter', 'jit'] as const) {
    const initialMemory = new Map([['a', Array(100_001).fill(0)], ['b', Array(100_001).fill(0)]])
    assert.throws(() => executeProgram(program, { engine, initialMemory }), /límite seguro/)
  }
})

test('Studio devuelve 413 para solicitudes excesivas y sigue disponible', async () => {
  const studio = await startStudioServer()
  try {
    for (const route of ['/api/run', '/api/registry', '/api/multiplayer']) {
      const response = await fetch(studio.url + route, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'x'.repeat(260_000) }),
      })
      assert.equal(response.status, 413, route)
    }
    assert.equal((await fetch(studio.url)).status, 200)
  } finally { await studio.close() }
})

test('SEC-R2-10: cerrar Studio no espera a conexiones keep-alive abiertas', async () => {
  const http = await import('node:http')
  const studio = await startStudioServer()
  const agent = new http.Agent({ keepAlive: true })
  try {
    await new Promise<void>((resolve, reject) => {
      const request = http.get(studio.url, { agent }, response => {
        response.resume()
        response.once('end', resolve)
      })
      request.once('error', reject)
    })
    const start = Date.now()
    await studio.close()
    assert.ok(Date.now() - start < 1000)
  } finally { agent.destroy() }
})

test('SEC-07: el registro remoto no puede enviar respuestas o programas desmesurados', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { installRemotePackage } = await import('../src/ismacode/packages.js')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'isma-registro-size-'))
  try {
    await fs.writeFile(path.join(dir, 'isma.json'), JSON.stringify({ name: 'app', version: '1.0.0', entry: 'main.ic', dependencies: {} }))
    const fetchOversized = (async () => new Response(JSON.stringify({ package: { name: 'paquete', version: '1.0.0', entry: 'main.ic', source: '# ' + 'x'.repeat(60_000) } }))) as typeof fetch
    await assert.rejects(() => installRemotePackage('paquete', dir, { registryUrl: 'https://example.org/registry', fetchImpl: fetchOversized }), /límite/i)
    const fetchHuge = (async () => new Response('x'.repeat(300_000))) as typeof fetch
    await assert.rejects(() => installRemotePackage('paquete', dir, { registryUrl: 'https://example.org/registry', fetchImpl: fetchHuge }), /límite/i)
    await assert.rejects(() => fs.stat(path.join(dir, '.isma', 'paquetes', 'paquete')))
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

test('SEC-06: el manifiesto de un paquete instalado también tiene límite de tamaño', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { loadProgramFile } = await import('../src/ismacode/modules.js')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'isma-manifiesto-size-'))
  try {
    await fs.writeFile(path.join(dir, 'isma.json'), '{}')
    const pkg = path.join(dir, '.isma', 'paquetes', 'prueba')
    await fs.mkdir(pkg, { recursive: true })
    await fs.writeFile(path.join(pkg, 'isma.json'), JSON.stringify({ name: 'prueba', version: '1.0.0', entry: 'main.ic', padding: 'x'.repeat(260_000) }))
    await fs.writeFile(path.join(pkg, 'main.ic'), 'Dime "hola"')
    const source = path.join(dir, 'main.ic')
    await fs.writeFile(source, 'Usa el paquete prueba')
    await assert.rejects(() => loadProgramFile(source), /límite/i)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

test('SEC-R2-10: la URL de Studio en IPv6 usa corchetes y responde', async t => {
  let studio: Awaited<ReturnType<typeof startStudioServer>>
  try { studio = await startStudioServer({ host: '::1' }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRNOTAVAIL' || (error as NodeJS.ErrnoException).code === 'EAFNOSUPPORT') { t.skip('IPv6 no disponible en el entorno'); return }
    throw error
  }
  try {
    assert.match(studio.url, /^http:\/\/\[::1\]:\d+$/)
    assert.equal((await fetch(studio.url)).status, 200)
  } finally { await studio.close() }
})

test('SEC-R2-05: el snapshot completo también tiene un presupuesto global', async () => {
  const { executePlaygroundRequest } = await import('../src/web/playground.js')
  const source = 'Guarda x como "' + 'z'.repeat(1900) + '"\n' + Array.from({ length: 20 }, (_, i) => `Guarda lista${i} como una lista con ${Array(50).fill('x').join(', ')}`).join('\n')
  const result = executePlaygroundRequest({ source, includeExport: true })
  assert.equal(result.status, 200)
  assert.ok('memorySnapshot' in result.body)
  if ('memorySnapshot' in result.body) assert.ok(JSON.stringify(result.body.memorySnapshot).length < 500_000)
})

test('SEC-R2-06: ordenar comprueba el reloj incluso con menos de 250 comparaciones', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  type Instruction = import('../src/ismacode/types.js').Instruction
  const sort: Instruction = { kind: 'pipeline', source: { kind: 'memory', name: 'datos' }, steps: [{ kind: 'sort', direction: 'asc' }], targetName: 'resultado', line: 1 }
  const realNow = Date.now
  let now = 0
  try {
    Date.now = () => now++
    assert.throws(() => executeProgram({ instructions: [sort], functions: [] }, { engine: 'interpreter', maxTimeMs: 5, initialMemory: new Map([['datos', ['z', 'y', 'x', 'w', 'v', 'u', 't', 's', 'r', 'q']]]) }), /tiempo máximo/)
  } finally { Date.now = realNow }
})

test('SEC-R2-06: una comparación textual costosa se comprueba al terminar', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  type Instruction = import('../src/ismacode/types.js').Instruction
  const sort: Instruction = { kind: 'pipeline', source: { kind: 'memory', name: 'datos' }, steps: [{ kind: 'sort', direction: 'asc' }], targetName: 'resultado', line: 1 }
  const realNow = Date.now
  const realCompare = String.prototype.localeCompare
  let now = 0
  try {
    Date.now = () => now
    String.prototype.localeCompare = function (compareString: string) {
      now += 10
      return realCompare.call(this, compareString)
    }
    assert.throws(() => executeProgram({ instructions: [sort], functions: [] }, {
      engine: 'interpreter', maxTimeMs: 5, initialMemory: new Map([['datos', ['b', 'a']]]),
    }), /tiempo máximo/)
  } finally {
    Date.now = realNow
    String.prototype.localeCompare = realCompare
  }
})

test('SEC-07: HTTP local solo se permite con autorización explícita', async () => {
  const { searchRemotePackages } = await import('../src/ismacode/packages.js')
  const fetcher = (async () => new Response(JSON.stringify({ packages: [] }))) as typeof fetch
  await assert.rejects(() => searchRemotePackages('', { registryUrl: 'http://localhost:3000/api/registry', fetchImpl: fetcher }), /https|explícit|insegur/i)
  assert.deepEqual(await searchRemotePackages('', { registryUrl: 'http://localhost:3000/api/registry', fetchImpl: fetcher, allowInsecureLocalhost: true }), [])
  await assert.rejects(() => searchRemotePackages('', { registryUrl: 'http://example.org/api/registry', fetchImpl: fetcher, allowInsecureLocalhost: true }), /https/i)
})

test('SEC-07: la CLI solo consulta un registro HTTP local con su bandera explícita', async () => {
  const { spawn } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
  const studio = await startStudioServer()
  const runCli = (args: string[]) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args])
    let output = ''
    child.stdout.on('data', chunk => { output += String(chunk) })
    child.stderr.on('data', chunk => { output += String(chunk) })
    child.once('error', reject)
    child.once('close', code => resolve({ code, output }))
  })
  try {
    const args = ['buscar', 'matematicas', '--registro', `${studio.url}/api/registry`]
    const denied = await runCli(args)
    assert.notEqual(denied.code, 0)
    assert.match(denied.output, /HTTPS/)
    const allowed = await runCli([...args, '--permitir-registro-http'])
    assert.equal(allowed.code, 0, allowed.output)
    assert.match(allowed.output, /matematicas/)
  } finally { await studio.close() }
})

test('SEC-R3-02: el registro limita publicaciones repetidas por cliente y por servidor', async () => {
  const studio = await startStudioServer()
  const other = await startStudioServer()
  const post = (url: string) => fetch(`${url}/api/registry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  try {
    for (let i = 0; i < 20; i++) assert.equal((await post(studio.url)).status, 400)
    const limited = await post(studio.url)
    assert.equal(limited.status, 429)
    assert.ok(Number(limited.headers.get('retry-after')) > 0)
    assert.equal((await post(other.url)).status, 400)
    assert.equal((await fetch(studio.url)).status, 200)
  } finally { await Promise.all([studio.close(), other.close()]) }
})

test('SEC-10: el límite web es acumulativo entre instrucciones y no se puede capturar', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  type Instruction = import('../src/ismacode/types.js').Instruction
  const add: Instruction = { kind: 'web-add', element: { kind: 'text', text: 'x' }, line: 1 }
  const repeat: Instruction = { kind: 'repeat', times: { kind: 'literal', value: 2001 }, body: [add], line: 1 }
  const guarded: Instruction = { kind: 'try-catch', body: [repeat], handler: [], line: 1 }
  assert.throws(() => executeProgram({ instructions: [guarded], functions: [] }, { engine: 'interpreter' }), /límite seguro/i)
})

test('SEC-07: instalación remota no escribe a través de enlaces simbólicos', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { installRemotePackage } = await import('../src/ismacode/packages.js')
  const { computeIntegrity } = await import('../src/ismacode/registry.js')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'isma-registro-symlink-'))
  const project = path.join(root, 'proyecto')
  const outside = path.join(root, 'externo')
  const source = 'Dime "escrito"'
  const response = (async () => new Response(JSON.stringify({ package: { name: 'paquete', version: '1.0.0', entry: 'main.ic', source, integrity: computeIntegrity(source) } }))) as typeof fetch
  try {
    await fs.mkdir(project); await fs.mkdir(outside)
    await fs.writeFile(path.join(project, 'isma.json'), JSON.stringify({ name: 'app', version: '1.0.0', entry: 'main.ic', dependencies: {} }))
    await fs.writeFile(path.join(outside, 'main.ic'), 'secreto')
    const packages = path.join(project, '.isma', 'paquetes')
    await fs.mkdir(packages, { recursive: true })
    await fs.symlink(outside, path.join(packages, 'paquete'), 'dir')
    const opts = { registryUrl: 'https://example.org/registry', fetchImpl: response }
    await assert.rejects(() => installRemotePackage('paquete', project, opts), /enlace|carpeta/i)
    assert.equal(await fs.readFile(path.join(outside, 'main.ic'), 'utf8'), 'secreto')
    await fs.unlink(path.join(packages, 'paquete'))
    await fs.mkdir(path.join(packages, 'paquete'))
    await fs.symlink(path.join(outside, 'main.ic'), path.join(packages, 'paquete', 'main.ic'))
    await assert.rejects(() => installRemotePackage('paquete', project, opts), /enlace/i)
    assert.equal(await fs.readFile(path.join(outside, 'main.ic'), 'utf8'), 'secreto')
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('SEC-07: escritura atómica protege hardlinks y admite entradas en subcarpetas', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { installRemotePackage } = await import('../src/ismacode/packages.js')
  const { computeIntegrity } = await import('../src/ismacode/registry.js')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'isma-registro-hardlink-'))
  const project = path.join(root, 'proyecto')
  const outside = path.join(root, 'externo.ic')
  const source = 'Dime "instalado"'
  const response = (async () => new Response(JSON.stringify({ package: { name: 'paquete', version: '1.0.0', entry: 'src/main.ic', source, integrity: computeIntegrity(source) } }))) as typeof fetch
  try {
    await fs.mkdir(project)
    await fs.writeFile(path.join(project, 'isma.json'), JSON.stringify({ name: 'app', version: '1.0.0', entry: 'main.ic', dependencies: {} }))
    await fs.writeFile(outside, 'secreto')
    const pkg = path.join(project, '.isma', 'paquetes', 'paquete', 'src')
    await fs.mkdir(pkg, { recursive: true })
    await fs.link(outside, path.join(pkg, 'main.ic'))
    await installRemotePackage('paquete', project, { registryUrl: 'https://example.org/registry', fetchImpl: response })
    assert.equal(await fs.readFile(outside, 'utf8'), 'secreto')
    assert.equal(await fs.readFile(path.join(pkg, 'main.ic'), 'utf8'), 'Dime "instalado"')
    const { loadProgramFile } = await import('../src/ismacode/modules.js')
    const main = path.join(project, 'main.ic')
    await fs.writeFile(main, 'Usa el paquete paquete')
    assert.match(await loadProgramFile(main), /instalado/)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('SEC-R3-02: el registro acota su tamaño total y el número de paquetes', async () => {
  const { spawnSync } = await import('node:child_process')
  const registryModule = new URL('../src/ismacode/registry.js', import.meta.url).href
  const countScript = `
    import { publishToRegistry } from ${JSON.stringify(registryModule)};
    for (let i = 0; i < 252; i++) publishToRegistry({name:'test-'+i, version:'1.0.0', source:'Dime 1'});
    publishToRegistry({name:'test-0', version:'1.0.1', source:'Dime 2'});
    try { publishToRegistry({name:'exceso', version:'1.0.0', source:'Dime 1'}); process.exitCode = 1; }
    catch(e) { if (!/límite/i.test(e.message)) process.exitCode = 2; }
  `
  const bytesScript = `
    import { publishToRegistry } from ${JSON.stringify(registryModule)};
    let rejected = false;
    for (let i = 0; i < 100; i++) {
      try { publishToRegistry({name:'pesado-'+i, version:'1.0.0', source:'#'+'x'.repeat(49999)}); }
      catch(e) { if (!/límite/i.test(e.message)) process.exitCode = 2; rejected = true; break; }
    }
    if (!rejected) process.exitCode = 1;
  `
  for (const script of [countScript, bytesScript]) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10000 })
    assert.equal(result.status, 0, result.stderr)
  }
})

test('SEC-R2-06: el ordenado grande respeta el tiempo máximo real', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  type Instruction = import('../src/ismacode/types.js').Instruction
  const sort: Instruction = { kind: 'pipeline', source: { kind: 'memory', name: 'datos' }, steps: [{ kind: 'sort', direction: 'asc' }], targetName: 'resultado', line: 1 }
  const datos = Array.from({ length: 15_000 }, (_, i) => `valor-${(i * 7919) % 15000}`)
  const start = Date.now()
  assert.throws(() => executeProgram({ instructions: [sort], functions: [] }, { engine: 'interpreter', maxTimeMs: 5, maxSteps: 1_000_000, initialMemory: new Map([['datos', datos]]) }), /tiempo máximo/)
  assert.ok(Date.now() - start < 1000)
})

test('SEC-08: serialización e interpolación respetan el tiempo máximo en ambos motores', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  const savedNow = Date.now
  const data = Array.from({ length: 2000 }, (_, i) => `valor${i}`)
  try {
    for (const engine of ['interpreter', 'jit'] as const) {
      for (const command of ['Guarda resultado como en JSON a', 'Dime "{a}"']) {
        let time = 0
        Date.now = () => time++
        assert.throws(() => executeProgram(parseProgram(command), { engine, maxTimeMs: 5, initialMemory: new Map([['a', data]]) }), /tiempo máximo/)
      }
    }
  } finally { Date.now = savedNow }
})

test('SEC-08: los límites de formato se restauran después de ejecuciones anidadas o fallidas', async () => {
  const { withFormatTimeLimit, displayValue } = await import('../src/ismacode/text.js')
  const realNow = Date.now
  try {
    let time = 0
    Date.now = () => time++
    assert.throws(() => withFormatTimeLimit(3, () => withFormatTimeLimit(1000, () => displayValue(Array(1000).fill('x')))), /tiempo máximo/)
    assert.equal(displayValue(['a', 'b']), 'a, b')
    assert.equal(withFormatTimeLimit(1000, () => withFormatTimeLimit(1000, () => displayValue(['ok']))), 'ok')
  } finally { Date.now = realNow }
})

test('SEC-03: Studio y vista previa tienen CSP con script nonce, sin unsafe-inline en scripts', async () => {
  for (const options of [{}, { mode: 'preview' as const, initialSource: 'Dime "Hola"' }]) {
    const studio = await startStudioServer(options)
    try {
      const response = await fetch(studio.url)
      const csp = response.headers.get('content-security-policy') ?? ''
      const html = await response.text()
      const nonce = /script-src\s+'nonce-([a-f0-9]+)'/.exec(csp)?.[1]
      assert.ok(nonce)
      assert.doesNotMatch(csp.match(/script-src[^;]*/)?.[0] ?? '', /unsafe-inline/)
      assert.match(html, new RegExp(`<script nonce="${nonce}">`))
      assert.match(csp, /object-src 'none'/)
      assert.match(csp, /connect-src 'self'/)
      assert.doesNotMatch(csp, /connect-src[^;]*(?:http:|https:)/)
      const next = await fetch(studio.url)
      const nextNonce = /script-src\s+'nonce-([a-f0-9]+)'/.exec(next.headers.get('content-security-policy') ?? '')?.[1]
      assert.ok(nextNonce)
      assert.notEqual(nextNonce, nonce)
      if (!('mode' in options)) assert.match(html, /BOOT\.cspNonce/)
    } finally { await studio.close() }
  }
})

test('SEC-R2-06: filtrar y extraer campos consumen presupuesto no capturable', async () => {
  const { executeProgram } = await import('../src/ismacode/interpreter.js')
  const { IsmaSandboxError } = await import('../src/ismacode/errors.js')
  type Instruction = import('../src/ismacode/types.js').Instruction
  const data = Array.from({length:100},(_,i)=>({valor:i}))
  for (const step of [{kind:'filter' as const,condition:{kind:'truthy' as const,value:{kind:'literal' as const,value:true}}},{kind:'map-field' as const,field:'valor'}]) {
    const pipeline:Instruction={kind:'pipeline',source:{kind:'memory',name:'datos'},steps:[step],targetName:'resultado',line:1}
    const guarded:Instruction={kind:'try-catch',body:[pipeline],handler:[],line:1}
    assert.throws(() => executeProgram({functions:[],instructions:[guarded]},{engine:'interpreter',maxSteps:10,initialMemory:new Map([['datos',data]])}),IsmaSandboxError,step.kind)
  }
  const wide = Object.fromEntries(Array.from({length:40},(_,i)=>[`k${i}`,i]))
  const pipeline:Instruction={kind:'pipeline',source:{kind:'memory',name:'datos'},steps:[{kind:'filter',condition:{kind:'truthy',value:{kind:'literal',value:true}}}],targetName:'res',line:1}
  assert.throws(() => executeProgram({functions:[],instructions:[pipeline]},{engine:'interpreter',maxSteps:10,initialMemory:new Map([['datos',[wide]]])}),IsmaSandboxError)
})

test('SEC-R3-02: sugerencias descartan nombres imposibles sin calcular distancias enormes', async () => {
  const {spawnSync}=await import('node:child_process')
  const {pathToFileURL}=await import('node:url')
  const path=await import('node:path')
  const moduleUrl=pathToFileURL(path.resolve('dist/src/ismacode/errors.js')).href
  const script=`import {findClosestMatch} from ${JSON.stringify(moduleUrl)};
    const candidates=Array.from({length:2000},(_,i)=>'tarea'+i);
    if(findClosestMatch('x'.repeat(50000),candidates)!==undefined) process.exit(2);
    if(findClosestMatch('casa',['cosa','perro'])!=='cosa') process.exit(3);`
  const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:1500})
  assert.equal(result.status,0,result.error?.message || result.stderr)
})
