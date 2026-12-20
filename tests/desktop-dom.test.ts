import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { buildStandaloneDesktopHtml } from '../src/ismacode/desktop.js'
import type { IsmaArtifact } from '../src/ismacode/types.js'

// dom mínimo para probar el js generado sin instalar dependencias.
class NodeStub {
  children: NodeStub[] = []
  parent: NodeStub | null = null
  style: Record<string, string> & {setProperty: (name: string, value: string) => void} = Object.assign(Object.create(null) as Record<string, string>, {setProperty(this: Record<string, string>, name: string, value: string) { this[name] = value }})
  dataset: Record<string, string> = {}
  attributes: Record<string, string> = {}
  listeners: Record<string, (...args: unknown[]) => void> = {}
  textContent = ''
  className = ''
  value = ''
  selectionStart: number | null = 0
  selectionEnd: number | null = 0
  owner!: { activeElement: NodeStub | null; getCanvasContext?: () => unknown }
  constructor(public tag: string) {}
  set innerHTML(_html: string) { this.children = [] }
  setAttribute(key: string, value: string) { this.attributes[key] = String(value) }
  appendChild(child: NodeStub) { child.parent = this; child.owner = this.owner; this.children.push(child); return child }
  append(...children: NodeStub[]) { children.forEach(child => this.appendChild(child)) }
  contains(child: NodeStub | null): boolean { return child === this || this.children.some(c => c.contains(child)) }
  querySelectorAll(tag: string): NodeStub[] { return this.children.flatMap(child => [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)]) }
  addEventListener(name: string, callback: (...args: unknown[]) => void) { this.listeners[name] = callback }
  getContext(_kind: string) { return this.owner.getCanvasContext?.() ?? null }
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100 } }
  focus() { this.owner.activeElement = this }
  setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end }
}
function renderArtifacts(artifacts: IsmaArtifact[]) {
  const root = new NodeStub('main')
  const document = {
    activeElement: null as NodeStub | null,
    documentElement: { style: { setProperty() {} } },
    querySelector: (selector: string) => selector === 'meta[name="isma-csrf-token"]' ? { content: 'prueba' } : null,
    getElementById: () => root,
    createElement: (tag: string) => { const el = new NodeStub(tag); el.owner = document; return el },
    createElementNS: (_ns: string, tag: string) => { const el = new NodeStub(tag); el.owner = document; return el },
  }
  root.owner = document
  const html = buildStandaloneDesktopHtml({ title: 'test', source: '', output: [], exportedJs: '', artifacts })
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  vm.runInNewContext(script, { document })
  return root
}
function render(artifact: IsmaArtifact) { return renderArtifacts([artifact]) }

function renderGame(
  artifact: Extract<IsmaArtifact, { kind: 'game' }>,
  options: {
    protocol?: string
    href?: string
    parent?: { postMessage(message: unknown, targetOrigin: string): void }
    random?: () => number
    fetchResponse?: (input: string, init: Record<string, unknown>) => Promise<{ ok: boolean; status?: number; json: () => Promise<unknown> }>
    confirmExternal?: (message: string) => boolean
  } = {},
) {
  const root = new NodeStub('main')
  const positions: Array<[number, number]> = []
  const context = {
    fillStyle: '', font: '', textAlign: '',
    fillRect() {}, save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {},
    closePath() {}, fill() {}, ellipse() {}, bezierCurveTo() {}, arc() {},
    fillText() {}, translate(x: number, y: number) { positions.push([x, y]) },
  }
  const document = {
    activeElement: null as NodeStub | null,
    getCanvasContext: () => context,
    documentElement: { style: { setProperty() {} } },
    querySelector: (selector: string) => selector === 'meta[name="isma-csrf-token"]' ? { content: 'prueba' } : null,
    getElementById: () => root,
    createElement: (tag: string) => { const el = new NodeStub(tag); el.owner = document; return el },
    createElementNS: (_ns: string, tag: string) => { const el = new NodeStub(tag); el.owner = document; return el },
  }
  root.owner = document
  const windowListeners: Record<string, (...args: unknown[]) => void> = {}
  const confirmationMessages: string[] = []
  const window: {
    parent: unknown
    addEventListener(name: string, callback: (...args: unknown[]) => void): void
    confirm(message: string): boolean
  } = {
    parent: null,
    addEventListener(name: string, callback: (...args: unknown[]) => void) { windowListeners[name] = callback },
    confirm(message: string) {
      confirmationMessages.push(message)
      return options.confirmExternal?.(message) ?? false
    },
  }
  window.parent = options.parent ?? window
  const frames: Array<(timestamp: number) => void> = []
  const intervals: Array<() => void> = []
  const fetchCalls: Array<{ input: string; init: Record<string, unknown> }> = []
  let timeoutId = 0
  const deterministicMath = Object.create(Math) as Math
  deterministicMath.random = options.random ?? (() => 0)
  const html = buildStandaloneDesktopHtml({ title: artifact.title, source: '', output: [], exportedJs: '', artifacts: [artifact] })
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  vm.runInNewContext(script, {
    document, window, Math: deterministicMath, URL,
    location: {
      protocol: options.protocol ?? 'file:',
      href: options.href ?? 'about:srcdoc',
      origin: new URL(options.href ?? 'about:srcdoc').origin,
    },
    fetch: (input: string, init: Record<string, unknown>) => {
      fetchCalls.push({ input, init })
      return options.fetchResponse
        ? options.fetchResponse(input, init)
        : Promise.resolve({ ok: false, json: async () => ({}) })
    },
    requestAnimationFrame: (callback: (timestamp: number) => void) => { frames.push(callback); return frames.length },
    setInterval: (callback: () => void) => { intervals.push(callback); return intervals.length },
    clearInterval: () => {}, setTimeout: () => ++timeoutId, clearTimeout: () => {},
  })
  return {
    root, positions, windowListeners, intervals, fetchCalls, confirmationMessages,
    frame(timestamp: number) { const callback = frames.shift(); assert.ok(callback, 'frame scheduled'); callback(timestamp) },
  }
}

test('DSK-01/02: entrada reactiva conserva foco y selección; listas y tildes se muestran como texto', () => {
  const root = render({ kind: 'web', title: 'demo', theme: 'oscuro', accent: 'red', initialState: { puntuacion: 7, nombre: 'Ana' }, elements: [
    {kind: 'text', text: 'Puntos {puntuación}: {nombre}'}, {kind: 'list', items: ['<img>']},
    {kind: 'input', name: 'nombre', label: 'Nombre'}, {kind: 'card', title: 't', text: 'x', badge: 'nuevo'},
  ] })
  assert.equal(root.querySelectorAll('p')[0].textContent, 'Puntos 7: Ana')
  assert.equal(root.querySelectorAll('li')[0].textContent, '<img>')
  assert.equal(root.querySelectorAll('span')[0].textContent, 'nuevo')
  const input = root.querySelectorAll('input')[0]
  input.focus(); input.value = 'Bea'; input.setSelectionRange(1, 2); input.listeners.input()
  assert.equal(root.querySelectorAll('p')[0].textContent, 'Puntos 7: Bea')
  const current = root.querySelectorAll('input')[0]
  assert.equal(current.owner.activeElement, current)
  assert.equal(current.selectionStart, 1)
  assert.equal(current.selectionEnd, 2)
})
test('DSK-03: barras con valores negativos y decimales y líneas SVG', () => {
  const chart = {kind: 'chart' as const, title:'test', items:[{label:'a',value:-0.05},{label:'b',value:0.1}]}
  const bars = render({...chart,chartType:'barras'}).querySelectorAll('div').filter(el => el.className === 'bar-fill')
  assert.equal(bars.length, 2)
  for (const bar of bars) { assert.ok(parseFloat(bar.style.width) > 0); assert.ok(parseFloat(bar.style.left) >= 0) }
  const lines = render({...chart,chartType:'lineas'})
  assert.equal(lines.querySelectorAll('polyline').length, 1)
  assert.equal(lines.querySelectorAll('circle').length, 2)
})
test('DSK-05: movimiento mantiene velocidad por frame y escala el delta temporal', () => {
  const game: Extract<IsmaArtifact, { kind: 'game' }> = {
    kind: 'game', title: 'Movimiento', width: 100, height: 100, background: 'noche',
    player: { name: 'Nave', x: 50, y: 50, shape: 'nave', color: 'cyan', speed: 4, size: 6 },
    controls: 'flechas', entities: [], rules: [], lives: 3, winScore: 100,
  }
  const ui = renderGame(game)
  let prevented = false
  ui.windowListeners.keydown({ key: 'ArrowRight', preventDefault() { prevented = true } })
  ui.frame(0)
  ui.frame(1000 / 30)
  assert.equal(prevented, true)
  assert.deepEqual(ui.positions, [[54, 50], [62, 50]])
})

test('DSK-05: las reglas de colisión aplican la cantidad exacta de puntos', () => {
  const game: Extract<IsmaArtifact, { kind: 'game' }> = {
    kind: 'game', title: 'Puntuación', width: 100, height: 100, background: 'noche',
    player: { name: 'Nave', x: 22, y: 22, shape: 'nave', color: 'cyan', speed: 0, size: 10 },
    controls: 'flechas',
    entities: [{ name: 'Estrella', role: 'target', shape: 'estrella', color: 'gold', speed: 0, behavior: 'bounce', size: 10, count: 1 }],
    rules: [{ targetName: 'Estrella', effect: 'add-score', amount: 25 }], lives: 3, winScore: 25,
  }
  const ui = renderGame(game)
  ui.frame(0)
  assert.match(ui.root.querySelectorAll('span')[0].textContent, /Puntos: 25\/25.*¡Has ganado!/)

  const zero = renderGame({ ...game, rules: [{ targetName: 'Estrella', effect: 'add-score', amount: 0 }] })
  zero.frame(0)
  assert.match(zero.root.querySelectorAll('span')[0].textContent, /Puntos: 0\/25/)
  assert.doesNotMatch(zero.root.querySelectorAll('span')[0].textContent, /¡Has ganado!/)
})

test('WEB-03/SEC-11: el iframe opaco usa el relay limitado de Studio para multijugador', () => {
  const game: Extract<IsmaArtifact, { kind: 'game' }> = {
    kind: 'game', title: 'Red', width: 100, height: 100, background: 'noche',
    player: { name: 'Nave', x: 50, y: 50, shape: 'nave', color: 'cyan', speed: 4, size: 6 },
    controls: 'flechas', entities: [], rules: [], lives: 3, winScore: 100,
    multiplayer: { enabled: true, room: 'sala-prueba', maxPlayers: 4, mode: 'cooperativo' },
  }
  const requests: Array<{ type: string; requestId: string; payload: { action: string; room: string; playerId: string; playerToken?: string } }> = []
  const parent = { postMessage(message: unknown) { requests.push(message as typeof requests[number]) } }
  let randomValue = 0
  const ui = renderGame(game, { protocol: 'about:', parent, random: () => { randomValue += 0.1; return randomValue } })
  assert.equal(ui.intervals.length, 1)
  ui.intervals[0]()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].type, 'isma-multiplayer-request')
  assert.equal(requests[0].payload.action, 'sync')
  assert.equal(requests[0].payload.room, 'sala-prueba')
  ui.windowListeners.message({
    source: parent,
    data: { type: 'isma-multiplayer-response', requestId: requests[0].requestId, response: {
      playerToken: 'a'.repeat(64),
      players: [{ id: 'j-otra', name: 'Otra', x: 20, y: 30, score: 5, color: '#fff', shape: 'nave' }],
    } },
  })
  ui.intervals[0]()
  assert.equal(requests[1].payload.playerToken, 'a'.repeat(64))
  assert.equal(requests[1].payload.playerId, requests[0].payload.playerId)
  ui.windowListeners.message({
    source: parent,
    data: { type: 'isma-multiplayer-response', requestId: requests[1].requestId, response: {
      code: 'PLAYER_SESSION_INVALID', error: 'La sesión del jugador no es válida.',
    } },
  })
  ui.intervals[0]()
  assert.notEqual(requests[2].payload.playerId, requests[1].payload.playerId)
  assert.equal(requests[2].payload.playerToken, undefined)
  ui.frame(0)
  assert.match(ui.root.querySelectorAll('span')[0].textContent, /En red: 2/)
})

test('SEC-11: la API multijugador local lleva CSRF y nunca filtra el token a un servidor remoto', () => {
  const game: Extract<IsmaArtifact, { kind: 'game' }> = {
    kind: 'game', title: 'Token', width: 100, height: 100, background: 'noche',
    player: { name: 'Nave', x: 50, y: 50, shape: 'nave', color: 'cyan', speed: 4, size: 6 },
    controls: 'flechas', entities: [], rules: [], lives: 3, winScore: 100,
    multiplayer: { enabled: true, room: 'sala', maxPlayers: 4, mode: 'cooperativo' },
  }
  const local = renderGame(game, { protocol: 'http:', href: 'http://127.0.0.1:4321/' })
  local.intervals[0]()
  assert.equal(local.confirmationMessages.length, 0)
  assert.equal(local.fetchCalls.length, 1)
  assert.equal((local.fetchCalls[0].init.headers as Record<string, string>)['X-Isma-CSRF'], 'prueba')

  const remoteGame = { ...game, multiplayer: { ...game.multiplayer!, serverUrl: 'https://servidor.example/api/multiplayer' } }
  const remote = renderGame(remoteGame, {
    protocol: 'https:', href: 'https://aplicacion.example/', confirmExternal: () => true,
  })
  assert.equal(remote.confirmationMessages.length, 1)
  assert.match(remote.confirmationMessages[0], /servidor\.example/)
  remote.intervals[0]()
  assert.equal(remote.fetchCalls.length, 1)
  assert.equal((remote.fetchCalls[0].init.headers as Record<string, string>)['X-Isma-CSRF'], undefined)
  assert.equal(remote.fetchCalls[0].init.redirect, 'error')
  assert.equal(remote.fetchCalls[0].init.referrerPolicy, 'no-referrer')

  const denied = renderGame(remoteGame, { protocol: 'https:', href: 'https://aplicacion.example/' })
  assert.equal(denied.confirmationMessages.length, 1)
  assert.equal(denied.intervals.length, 0)
  assert.equal(denied.fetchCalls.length, 0)
  denied.frame(0)
  assert.match(denied.root.querySelectorAll('span')[0].textContent, /Conexión externa no autorizada/)
})

test('SEC-11: el cliente directo renueva su identidad tras caducar el token de jugador', async () => {
  const game: Extract<IsmaArtifact, { kind: 'game' }> = {
    kind: 'game', title: 'Recuperación', width: 100, height: 100, background: 'noche',
    player: { name: 'Nave', x: 50, y: 50, shape: 'nave', color: 'cyan', speed: 4, size: 6 },
    controls: 'flechas', entities: [], rules: [], lives: 3, winScore: 100,
    multiplayer: { enabled: true, room: 'sala', maxPlayers: 4, mode: 'cooperativo' },
  }
  const replies = [
    { ok: true, json: async () => ({ playerToken: 'b'.repeat(64), players: [] }) },
    { ok: false, status: 403, json: async () => ({ code: 'PLAYER_SESSION_INVALID' }) },
    { ok: true, json: async () => ({ playerToken: 'c'.repeat(64), players: [] }) },
  ]
  const ui = renderGame(game, {
    protocol: 'http:', href: 'http://127.0.0.1:4321/',
    fetchResponse: async () => {
      const response = replies.shift()
      assert.ok(response)
      return response
    },
    random: (() => { let value = 0; return () => { value += 0.1; return value } })(),
  })
  const waitForResponse = () => new Promise<void>(resolve => setImmediate(resolve))
  ui.intervals[0]()
  await waitForResponse()
  const initial = JSON.parse(ui.fetchCalls[0].init.body as string) as { playerId: string; playerToken?: string }
  assert.equal(initial.playerToken, undefined)
  ui.intervals[0]()
  await waitForResponse()
  const stale = JSON.parse(ui.fetchCalls[1].init.body as string) as { playerId: string; playerToken?: string }
  assert.equal(stale.playerId, initial.playerId)
  assert.equal(stale.playerToken, 'b'.repeat(64))
  ui.intervals[0]()
  const recovered = JSON.parse(ui.fetchCalls[2].init.body as string) as { playerId: string; playerToken?: string }
  assert.notEqual(recovered.playerId, stale.playerId)
  assert.equal(recovered.playerToken, undefined)
  await waitForResponse()
})

test('DSK-R3-01: contadores independientes y el foco permanece en el botón', () => {
  const root = render({ kind:'web', title:'botones', theme:'oscuro', accent:'red', elements:[
    {kind:'button', label:'A', action:{kind:'counter', label:'A'}},
    {kind:'button', label:'B', action:{kind:'counter', label:'B'}},
  ] })
  type Button = NodeStub & {onclick: () => void}
  const a = root.querySelectorAll('button')[0] as Button
  a.focus(); a.onclick()
  assert.equal(root.querySelectorAll('p')[0].textContent, 'A: 1')
  const b = root.querySelectorAll('button')[1] as Button
  b.focus(); b.onclick()
  assert.equal(root.querySelectorAll('p')[0].textContent, 'B: 1')
  const current = root.querySelectorAll('button')[1]
  assert.equal(current.owner.activeElement, current)
})


test('DSK-07: escritorio muestra todos los artefactos en orden y mantiene reactividad local', () => {
  const root=renderArtifacts([
    {kind:'web',title:'primero',theme:'oscuro',accent:'red',initialState:{nombre:'Ana'},elements:[{kind:'text',text:'Hola {nombre}'},{kind:'input',name:'nombre',label:'Nombre'}]},
    {kind:'chart',title:'segundo',chartType:'lineas',items:[{label:'a',value:1},{label:'b',value:2}]},
    {kind:'web',title:'tercero',theme:'oscuro',accent:'red',elements:[{kind:'text',text:'final'}]},
  ])
  assert.deepEqual(root.querySelectorAll('p').map(e=>e.textContent),['Hola Ana','final'])
  assert.equal(root.querySelectorAll('polyline').length,1)
  const input=root.querySelectorAll('input')[0];input.value='Bea';input.listeners.input()
  assert.deepEqual(root.querySelectorAll('p').map(e=>e.textContent),['Hola Bea','final'])
})

test('DSK-R2-01: temas claro y oscuro mantienen color-scheme independiente por página', () => {
  const root=renderArtifacts([
    {kind:'web',title:'claro',theme:'claro',accent:'red',elements:[{kind:'input',name:'x',label:'x'}]},
    {kind:'web',title:'oscuro',theme:'oscuro',accent:'blue',elements:[{kind:'input',name:'y',label:'y'}]},
  ])
  assert.equal(root.children[0].style.colorScheme,'light')
  assert.equal(root.children[1].style.colorScheme,'dark')
  assert.equal(root.children[0].style.color,'#0f172a')
  assert.equal(root.children[1].style.color,'#f8fafc')
})

test('DSK-02: interpolación distingue ñ de n y acepta tildes NFC y NFD', () => {
  const root=render({kind:'web',title:'Unicode',theme:'claro',accent:'red',initialState:{puntuacion:7,'año':2026,ano:4},elements:[
    {kind:'text',text:'{PUNTUACIÓN} {PUNTUACIO\u0301N} {AÑO} {AN\u0303O} {ano}'},
    {kind:'input',name:'puntuacion',label:'Puntuación'},
  ]})
  assert.equal(root.querySelectorAll('p')[0].textContent,'7 7 2026 2026 4')
  const input=root.querySelectorAll('input')[0];input.value='8';input.listeners.input()
  assert.equal(root.querySelectorAll('p')[0].textContent,'8 8 2026 2026 4')
})
