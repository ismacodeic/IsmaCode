import http from 'node:http'
import { buildStandaloneDesktopHtml } from './desktop.js'
import { executePlaygroundRequest } from '../web/playground.js'
import {
  getRegistryPackage,
  listRegistryPackages,
  publishToRegistry,
} from './registry.js'

interface NetworkPlayerState {
  id: string
  name: string
  x: number
  y: number
  score: number
  lives: number
  color: string
  shape: string
  updatedAt: number
}

interface RoomRecord {
  room: string
  maxPlayers: number
  players: Map<string, NetworkPlayerState>
}

export interface StudioServerOptions {
  host?: string
  port?: number
  initialSource?: string
  initialTitle?: string
  mode?: 'studio' | 'preview'
}

export interface StartedStudioServer {
  server: http.Server
  url: string
  host: string
  port: number
  close: () => Promise<void>
}

// servidor local de isma estudio (hecho a pelo con node:http para q corra en termux sin instalar nextjs ni nada)
const ROOM_TTL_MS = 12_000
const MAX_ROOMS = 200
const MAX_BODY_BYTES = 256_000

const sanitizeRoomId = (raw: any): string => {
  if (typeof raw !== 'string') return ''
  return raw
    .trim()
    .toLocaleLowerCase('es')
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
}

function sanitizePlayerId(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '')
    .slice(0, 40)
}

function clampNumber(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const num =
    typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(max, Math.max(min, num))
}
function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(
          new Error('El cuerpo de la solicitud supera el límite permitido.'),
        )
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw.trim()) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('La solicitud no contiene JSON válido.'))
      }
    })
    req.on('error', reject)
  })
}
function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function safeJsonScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
}

const DEFAULT_STUDIO_SOURCE = `Me llamo Ismael
puntos es 100
Dime "¡Hola desde IsmaCode en Termux y PC, {mi nombre}!"
Dime "Puntos iniciales: {puntos}"
`

export function buildStudioHtml(
  initialSource?: string,
  initialTitle?: string,
): string {
  const bootstrap = safeJsonScript({
    initialSource: initialSource ?? DEFAULT_STUDIO_SOURCE,
    initialTitle: initialTitle ?? 'IsmaCode Estudio Local',
  })

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0" />
  <title>${escapeHtml(initialTitle ?? 'IsmaCode Estudio')} - PC y Termux</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0a0f1d;
      --surface: #121a2d;
      --surface-2: #18233c;
      --border: #263455;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #06b6d4;
      --accent-fg: #03151c;
      --danger: #f43f5e;
      --ok: #22c55e;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--text); min-height: 100vh; display: flex; flex-direction: column; }
    header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--border); background: var(--surface); }
    header h1 { margin: 0; font-size: 16px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
    .badge { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 11px; padding: 3px 8px; border-radius: 999px; background: var(--surface-2); color: var(--accent); border: 1px solid var(--border); }
    .tabs { display: flex; gap: 6px; padding: 10px 16px 0; border-bottom: 1px solid var(--border); background: var(--surface); overflow-x: auto; }
    .tab { border: 0; background: transparent; color: var(--muted); padding: 9px 14px; font-size: 13px; font-weight: 600; cursor: pointer; border-bottom: 2px solid transparent; white-space: nowrap; }
    .tab.active { color: var(--text); border-bottom-color: var(--accent); }
    main { flex: 1; width: 100%; max-width: 1120px; margin: 0 auto; padding: 14px; display: flex; flex-direction: column; gap: 14px; }
    .layout { display: grid; gap: 14px; grid-template-columns: 1fr; }
    @media (min-width: 860px) { .layout { grid-template-columns: 1.05fr 0.95fr; } }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .btn { background: var(--accent); color: var(--accent-fg); border: 0; border-radius: 8px; padding: 8px 12px; font-size: 13px; font-weight: 600; cursor: pointer; }
    .btn.secondary { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); }
    .btn:active { transform: scale(0.98); }
    textarea, input { width: 100%; background: #070b15; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 13px; line-height: 1.55; }
    textarea { min-height: 240px; resize: vertical; }
    pre { margin: 0; background: #070b15; border: 1px solid var(--border); border-radius: 8px; padding: 12px; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12.5px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; overflow-x: auto; }
    .error { color: var(--danger); }
    .ok { color: var(--ok); }
    .muted { color: var(--muted); font-size: 12.5px; }
    .preview-frame { width: 100%; min-height: 360px; border: 1px solid var(--border); border-radius: 10px; background: #0b1020; }
    .pkg-grid { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); }
    .pkg-card { background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 6px; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <header>
    <h1>IsmaCode 1.0.0 Estudio <span class="badge">PC + Termux</span></h1>
    <span class="muted">Servidor local Node.js · sin dependencias externas</span>
  </header>
  <nav class="tabs" aria-label="Secciones de IsmaCode Estudio">
    <button class="tab active" data-tab="editor">Editor y Vista previa</button>
    <button class="tab" data-tab="traza">Traza paso a paso</button>
    <button class="tab" data-tab="exportar">Exportar JS</button>
    <button class="tab" data-tab="registro">Registro de paquetes</button>
  </nav>
  <main>
    <section id="panel-editor" class="layout">
      <div class="card">
        <div class="toolbar">
          <button class="btn" id="btn-run">Ejecutar</button>
          <button class="btn secondary" id="btn-trace">Explicar</button>
          <button class="btn secondary" id="btn-download">Descargar HTML</button>
        </div>
        <div class="toolbar">
          <button class="btn secondary" data-example="natural">Natural</button>
          <button class="btn secondary" data-example="web">Web</button>
          <button class="btn secondary" data-example="juego">Juego 2D</button>
          <button class="btn secondary" data-example="grafico">Gráfico</button>
        </div>
        <textarea id="source" spellcheck="false" aria-label="Código IsmaCode"></textarea>
      </div>
      <div class="card">
        <strong>Salida y vista previa</strong>
        <pre id="output">Pulsa 'Ejecutar' para ver el resultado.</pre>
        <iframe id="preview" class="preview-frame hidden" title="Vista previa interactiva de IsmaCode"></iframe>
      </div>
    </section>

    <section id="panel-traza" class="card hidden">
      <strong>Traza de ejecución paso a paso</strong>
      <pre id="trace-output">Pulsa 'Explicar' en el editor para generar la traza.</pre>
    </section>

    <section id="panel-exportar" class="card hidden">
      <strong>JavaScript generado</strong>
      <pre id="export-output">Ejecuta un programa para ver su código JavaScript.</pre>
    </section>

    <section id="panel-registro" class="card hidden">
      <div class="toolbar">
        <input id="pkg-search" placeholder="Buscar paquetes (ej. matematicas, texto, juegos)..." aria-label="Buscar paquetes" />
        <button class="btn" id="btn-search">Buscar</button>
      </div>
      <div id="pkg-list" class="pkg-grid"></div>
    </section>
  </main>

  <script>
    const BOOT = ${bootstrap};
    const EXAMPLES = {
      natural: 'Me llamo Ismael\\nnota es 95\\nSi nota está entre 90 y 100:\\n  Dime "¡Sobresaliente, {mi nombre}! Nota: {nota}"\\nDe lo contrario:\\n  Dime "Sigue practicando"\\nFin\\n',
      web: 'puntos es 10\\nCrea una página web llamada "Panel Termux" con tema oscuro y color cyan\\n  Pon un título "Control en vivo"\\n  Pon un dato "Puntos" con valor "{puntos}"\\n  Pon un botón "+5 puntos" que suba puntos en 5\\nFin\\n',
      juego: 'Crea un juego llamado "Atrapa Estrellas" de 540 por 340 con fondo noche\\n  Pon al jugador "Nave" en 270, 290 con forma nave, color cyan y velocidad 7\\n  Pon 3 objetivos "Estrella" que caigan desde arriba con forma estrella, color dorado y velocidad 3\\n  Controla al jugador con las flechas\\n  Cuando el jugador toque "Estrella" suma 10 puntos\\n  Empieza con 3 vidas y gana al llegar a 100 puntos\\nFin\\n',
      grafico: 'Crea un gráfico de barras llamado "Uso por plataforma" con datos Termux: 95, Linux: 90, Windows: 88, macOS: 85\\n'
    };

    const sourceEl = document.getElementById('source');
    const outputEl = document.getElementById('output');
    const previewEl = document.getElementById('preview');
    const traceEl = document.getElementById('trace-output');
    const exportEl = document.getElementById('export-output');
    const pkgListEl = document.getElementById('pkg-list');
    const pkgSearchEl = document.getElementById('pkg-search');
    let latestDesktopHtml = '';

    sourceEl.value = BOOT.initialSource;

    function selectTab(name) {
      document.querySelectorAll('.tab').forEach(function(btn) {
        btn.classList.toggle('active', btn.dataset.tab === name);
      });
      ['editor', 'traza', 'exportar', 'registro'].forEach(function(id) {
        document.getElementById('panel-' + id).classList.toggle('hidden', id !== name);
      });
      if (name === 'registro') loadPackages();
    }

    document.querySelectorAll('.tab').forEach(function(btn) {
      btn.addEventListener('click', function() { selectTab(btn.dataset.tab); });
    });

    document.querySelectorAll('[data-example]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        sourceEl.value = EXAMPLES[btn.dataset.example] || BOOT.initialSource;
        runCode(false);
      });
    });

    async function runCode(withTrace) {
      outputEl.className = '';
      outputEl.textContent = 'Ejecutando...';
      try {
        const res = await fetch('/api/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source: sourceEl.value, trace: Boolean(withTrace), includeExport: true })
        });
        const data = await res.json();
        if (!res.ok) {
          outputEl.className = 'error';
          outputEl.textContent = data.error || 'Error al ejecutar.';
          previewEl.classList.add('hidden');
          return;
        }
        const lines = Array.isArray(data.output) && data.output.length ? data.output.slice() : ['Programa ejecutado correctamente.'];
        if (Array.isArray(data.tests) && data.tests.length > 0) {
          const passed = data.tests.filter(function(t) { return t.passed; }).length;
          lines.push('', 'Pruebas: ' + passed + '/' + data.tests.length + ' superadas.');
          for (const t of data.tests) {
            lines.push((t.passed ? '✓ ' : '✗ ') + t.name + (t.message ? ' - ' + t.message : ''));
          }
        }
        outputEl.textContent = lines.join('\\n');
        exportEl.textContent = data.exportedJs || '// Sin código exportado';
        latestDesktopHtml = data.desktopHtml || '';
        if (data.artifacts && data.artifacts.length > 0 && latestDesktopHtml) {
          previewEl.srcdoc = latestDesktopHtml;
          previewEl.classList.remove('hidden');
        } else {
          previewEl.classList.add('hidden');
        }
        if (withTrace && Array.isArray(data.trace)) {
          traceEl.textContent = data.trace.map(function(ev, idx) {
            return (idx + 1) + '. [línea ' + (ev.line || 0) + '] ' + ev.kind + (ev.text ? ': ' + ev.text : '');
          }).join('\\n') || 'Sin eventos de traza.';
          selectTab('traza');
        }
      } catch (err) {
        outputEl.className = 'error';
        outputEl.textContent = 'No se pudo conectar con el servidor local: ' + String(err);
      }
    }

    async function loadPackages() {
      const q = encodeURIComponent(pkgSearchEl.value.trim());
      const res = await fetch('/api/registry' + (q ? '?q=' + q : ''));
      const data = await res.json();
      const pkgs = Array.isArray(data.packages) ? data.packages : [];
      pkgListEl.innerHTML = '';
      if (!pkgs.length) {
        pkgListEl.innerHTML = '<p class="muted">No se encontraron paquetes.</p>';
        return;
      }
      for (const pkg of pkgs) {
        const card = document.createElement('div');
        card.className = 'pkg-card';
        const title = document.createElement('strong');
        title.textContent = pkg.name + '@' + pkg.version;
        const desc = document.createElement('span');
        desc.className = 'muted';
        desc.textContent = pkg.description || 'Paquete IsmaCode';
        const useBtn = document.createElement('button');
        useBtn.className = 'btn secondary';
        useBtn.textContent = 'Usar en editor';
        useBtn.onclick = function() {
          sourceEl.value = 'Usa el paquete ' + pkg.name + '\\n' + sourceEl.value;
          selectTab('editor');
        };
        card.append(title, desc, useBtn);
        pkgListEl.appendChild(card);
      }
    }

    document.getElementById('btn-run').addEventListener('click', function() { runCode(false); });
    document.getElementById('btn-trace').addEventListener('click', function() { runCode(true); });
    document.getElementById('btn-search').addEventListener('click', loadPackages);
    document.getElementById('btn-download').addEventListener('click', function() {
      if (!latestDesktopHtml) return;
      const blob = new Blob([latestDesktopHtml], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'app-ismacode.html';
      a.click();
      URL.revokeObjectURL(url);
    });
  </script>
</body>
</html>
`
}

export async function startStudioServer(
  options: StudioServerOptions = {},
): Promise<StartedStudioServer> {
  let host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const mode = options.mode ?? 'studio'
  const rooms = new Map<string, RoomRecord>()

  function pruneStalePlayers(now: number): void {
    for (const [roomId, room] of rooms.entries()) {
      for (const [playerId, player] of room.players.entries()) {
        if (now - player.updatedAt > ROOM_TTL_MS) {
          room.players.delete(playerId)
        }
      }
      if (room.players.size === 0) rooms.delete(roomId)
    }
  }

  let previewHtml: string | undefined
  if (mode === 'preview' && options.initialSource !== undefined) {
    const executed = executePlaygroundRequest({
      source: options.initialSource,
      includeExport: true,
    })
    if (executed.status === 200 && 'output' in executed.body) {
      previewHtml =
        executed.body.desktopHtml ??
        buildStandaloneDesktopHtml({
          title: options.initialTitle ?? 'Aplicación IsmaCode',
          source: options.initialSource,
          output: executed.body.output,
          artifacts: executed.body.artifacts,
          exportedJs: executed.body.exportedJs ?? '',
        })
    } else {
      const errorMessage =
        'error' in executed.body
          ? executed.body.error
          : 'No se pudo ejecutar el archivo.'
      previewHtml = buildStandaloneDesktopHtml({
        title: options.initialTitle ?? 'Error IsmaCode',
        source: options.initialSource,
        output: [errorMessage],
        exportedJs: '',
      })
    }
  }

  const studioHtml = buildStudioHtml(
    options.initialSource,
    options.initialTitle,
  )

  const server = http.createServer(async (req, res) => {
    const url = new URL(
      req.url ?? '/',
      `http://${host === '0.0.0.0' ? '127.0.0.1' : host}`,
    )

    if (url.pathname === '/' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(mode === 'preview' && previewHtml ? previewHtml : studioHtml)
      return
    }

    if (url.pathname === '/api/run' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req)
        const result = executePlaygroundRequest(body)
        sendJson(res, result.status, result.body)
      } catch (error) {
        sendJson(res, 400, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    if (url.pathname === '/api/registry' && req.method === 'GET') {
      const nombre = url.searchParams.get('nombre')
      const version = url.searchParams.get('version') ?? undefined
      if (nombre) {
        const pkg = getRegistryPackage(nombre, version)
        if (!pkg) {
          sendJson(res, 404, {
            error: `No existe el paquete '${nombre}' en el registro.`,
          })
          return
        }
        sendJson(res, 200, { package: pkg })
        return
      }
      const q = url.searchParams.get('q') ?? undefined
      sendJson(res, 200, { packages: listRegistryPackages(q) })
      return
    }

    if (url.pathname === '/api/registry' && req.method === 'POST') {
      try {
        const body = (await readJsonBody(req)) as Record<string, unknown>
        const published = publishToRegistry({
          name: typeof body.name === 'string' ? body.name : '',
          version: typeof body.version === 'string' ? body.version : '',
          entry: typeof body.entry === 'string' ? body.entry : undefined,
          description:
            typeof body.description === 'string' ? body.description : undefined,
          author: typeof body.author === 'string' ? body.author : undefined,
          source: typeof body.source === 'string' ? body.source : '',
        })
        sendJson(res, 201, { package: published })
      } catch (error) {
        sendJson(res, 400, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    if (url.pathname === '/api/multiplayer' && req.method === 'GET') {
      const now = Date.now()
      pruneStalePlayers(now)
      const roomId = sanitizeRoomId(
        url.searchParams.get('sala') ?? url.searchParams.get('room'),
      )
      if (!roomId) {
        sendJson(res, 200, {
          activeRooms: Array.from(rooms.values()).map((r) => ({
            room: r.room,
            players: r.players.size,
            maxPlayers: r.maxPlayers,
          })),
        })
        return
      }
      let room = rooms.get(roomId)
      sendJson(res, 200, {
        room: roomId,
        maxPlayers: room?.maxPlayers ?? 4,
        players: room ? Array.from(room.players.values()) : [],
        serverTime: now,
      })
      return
    }

    if (url.pathname === '/api/multiplayer' && req.method === 'POST') {
      const now = Date.now()
      pruneStalePlayers(now)
      try {
        const payload = (await readJsonBody(req)) as Record<string, unknown>
        const roomId = sanitizeRoomId(payload.room ?? payload.sala)
        const playerId = sanitizePlayerId(payload.playerId)
        let action =
          typeof payload.action === 'string' ? payload.action : 'sync'
        if (!roomId || !playerId) {
          sendJson(res, 400, {
            error:
              'Se requiere una sala y un identificador de jugador válidos.',
          })
          return
        }
        if (action === 'leave') {
          const existing = rooms.get(roomId)
          if (existing) {
            existing.players.delete(playerId)
            if (existing.players.size === 0) rooms.delete(roomId)
          }
          sendJson(res, 200, { ok: true, room: roomId })
          return
        }
        let room = rooms.get(roomId)
        if (!room) {
          if (rooms.size >= MAX_ROOMS) {
            const oldestKey = rooms.keys().next().value
            if (oldestKey) rooms.delete(oldestKey)
          }
          room = {
            room: roomId,
            maxPlayers: clampNumber(payload.maxPlayers, 2, 8, 4),
            players: new Map(),
          }
          rooms.set(roomId, room)
        }
        if (
          !room.players.has(playerId) &&
          room.players.size >= room.maxPlayers
        ) {
          sendJson(res, 409, { error: `La sala '${roomId}' está llena.` })
          return
        }
        room.players.set(playerId, {
          id: playerId,
          name:
            typeof payload.name === 'string'
              ? payload.name.trim().slice(0, 24) || 'Jugador'
              : 'Jugador',
          x: clampNumber(payload.x, 0, 1000, 300),
          y: clampNumber(payload.y, 0, 800, 260),
          score: clampNumber(payload.score, 0, 1_000_000, 0),
          lives: clampNumber(payload.lives, 0, 50, 3),
          color:
            typeof payload.color === 'string' &&
            /^#[0-9a-f]{3,8}$/i.test(payload.color.trim())
              ? payload.color.trim()
              : '#22c55e',
          shape:
            typeof payload.shape === 'string'
              ? payload.shape.trim().slice(0, 16)
              : 'nave',
          updatedAt: now,
        })
        sendJson(res, 200, {
          room: roomId,
          maxPlayers: room.maxPlayers,
          players: Array.from(room.players.values()),
          serverTime: now,
        })
      } catch (error) {
        sendJson(res, 400, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    sendJson(res, 404, { error: 'Ruta no encontrada.' })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })

  const address = server.address()
  const actualPort =
    typeof address === 'object' && address ? address.port : port
  let displayHost = host === '0.0.0.0' ? '127.0.0.1' : host

  return {
    server,
    host,
    port: actualPort,
    url: `http://${displayHost}:${actualPort}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
