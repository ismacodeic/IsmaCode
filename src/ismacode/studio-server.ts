import http from 'node:http'
import { watch, type FSWatcher } from 'node:fs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { IsmaError } from './errors.js'
import type { ExecutionResult, TraceEvent } from './types.js'
import { buildStandaloneDesktopHtml } from './desktop.js'
import { loadProgramFile } from './modules.js'
import { presentTraceEvent } from '../web/trace-presentation.js'
import type { PlaygroundResponse, PlaygroundSuccess } from '../web/playground.js'
import {
  createRegistryStore,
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
  playerTokens: Map<string, string>
}

export interface StudioServerOptions {
  host?: string
  port?: number
  initialSource?: string
  initialTitle?: string
  initialResult?: ExecutionResult
  /** archivo fuente que debe recargar la vista previa al editarse. */
  previewFile?: string
  mode?: 'studio' | 'preview'
  // hosts extra permitidos solo para un proxy inverso de confianza.
  allowedHosts?: readonly string[]
  // si escucha fuera de loopback, exige autenticación basic o bearer.
  accessToken?: string
}

export interface StartedStudioServer {
  server: http.Server
  url: string
  host: string
  port: number
  close: () => Promise<void>
}

// servidor de isma estudio con node:http, sin framework extra y compatible con termux.
const ROOM_TTL_MS = 12_000
const MAX_ROOMS = 200
const MAX_BODY_BYTES = 256_000
const MAX_MULTIPLAYER_BODY_BYTES = 16_384
const MAX_RUN_RESPONSE_BYTES = 1_000_000
const MULTIPLAYER_SHAPES = new Set(['nave', 'estrella', 'roca', 'moneda', 'circulo', 'cuadrado', 'corazon', 'fantasma'])
const REGISTRY_RATE_WINDOW_MS = 10_000
const MULTIPLAYER_RATE_WINDOW_MS = 10_000
const MULTIPLAYER_RATE_PER_CLIENT = 60
const MULTIPLAYER_RATE_TOTAL = 1_000
const MULTIPLAYER_RATE_MAX_CLIENTS = 1_024
const REGISTRY_RATE_PER_CLIENT = 20
const REGISTRY_RATE_TOTAL = 100
const REGISTRY_MAX_CLIENTS = 1024
const MAX_RUN_WORKERS = 4
const MAX_PREVIEW_RELOAD_CLIENTS = 32
const RUN_WORKER_TIMEOUT_MS = 5_000
class RequestBodyTooLarge extends Error {}
class WorkerRequestError extends Error {
  constructor(readonly status: number, readonly payload: unknown) { super('Worker no disponible') }
}

const sanitizeRoomId = (raw: unknown): string => {
  if (typeof raw !== 'string') return ''
  const normalized = raw.trim().normalize('NFC').toLocaleLowerCase('es')
  return normalized.length <= 32 && /^[\p{L}\p{N}_ -]+$/u.test(normalized) ? normalized : ''
}

function sanitizePlayerId(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return /^[a-zA-Z0-9_-]{1,40}$/.test(raw) ? raw : ''
}

function matchesPlayerToken(expected: string | undefined, submitted: unknown): boolean {
  if (!expected || typeof submitted !== 'string' || !/^[a-f0-9]{64}$/.test(submitted)) return false
  const expectedBytes = Buffer.from(expected, 'hex')
  const submittedBytes = Buffer.from(submitted, 'hex')
  return expectedBytes.length === submittedBytes.length && timingSafeEqual(expectedBytes, submittedBytes)
}

function isLoopbackListenAddress(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (normalized === 'localhost') return true
  const version = isIP(normalized)
  if (version === 4) return normalized.startsWith('127.')
  if (version === 6) return normalized === '::1' || normalized === '0:0:0:0:0:0:0:1'
  return false
}

function matchesAccessToken(expected: string, supplied: string): boolean {
  const expectedBytes = Buffer.from(expected, 'utf8')
  const suppliedBytes = Buffer.from(supplied, 'utf8')
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes)
}

function hasStudioAuthorization(req: http.IncomingMessage, expected: string): boolean {
  const authorization = req.headers.authorization
  if (typeof authorization !== 'string') return false
  const bearer = authorization.match(/^Bearer\s+(.+)$/i)
  if (bearer) return matchesAccessToken(expected, bearer[1])
  const basic = authorization.match(/^Basic\s+([A-Za-z0-9+/]+={0,2})$/i)
  if (!basic) return false
  const decoded = Buffer.from(basic[1], 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  return colon >= 0 && decoded.slice(0, colon) === 'isma' && matchesAccessToken(expected, decoded.slice(colon + 1))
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
function readJsonBody(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let tooLarge = false
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return
      total += chunk.length
      if (total > maxBytes) {
        tooLarge = true
        chunks.length = 0
        reject(new RequestBodyTooLarge('El cuerpo de la solicitud supera el límite permitido.'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) return
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw.trim()) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new SyntaxError('La solicitud no contiene JSON válido.'))
      }
    })
    req.on('error', reject)
  })
}
function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  maxBytes?: number,
): void {
  let body = JSON.stringify(payload)
  if (maxBytes !== undefined && Buffer.byteLength(body, 'utf8') > maxBytes) {
    status = 502
    body = JSON.stringify({ error: 'La respuesta superó el límite seguro.' })
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}
function sendAuthenticationRequired(res: http.ServerResponse): void {
  const body = JSON.stringify({ error: 'Se requiere autenticación para usar Studio.' })
  res.writeHead(401, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'WWW-Authenticate': 'Basic realm="IsmaCode Studio", charset="UTF-8"',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

function sendRequestError(res: http.ServerResponse, error: unknown): void {
  if (res.destroyed || res.writableEnded) return
  if (error instanceof WorkerRequestError) sendJson(res, error.status, error.payload)
  else if (error instanceof RequestBodyTooLarge) sendJson(res, 413, { error: error.message })
  else if (error instanceof SyntaxError) sendJson(res, 400, { error: 'El cuerpo JSON no es válido.' })
  else if (error instanceof IsmaError) sendJson(res, 400, { error: error.message })
  else sendJson(res, 500, { error: 'Ha ocurrido un error interno.' })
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
  csrfToken?: string,
  cspNonce?: string,
): string {
  const nonce = cspNonce && /^[a-f0-9]+$/.test(cspNonce) ? cspNonce : undefined
  const bootstrap = safeJsonScript({
    initialSource: initialSource ?? DEFAULT_STUDIO_SOURCE,
    initialTitle: initialTitle ?? 'IsmaCode Estudio Local',
    csrfToken,
    cspNonce: nonce,
  })

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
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
  <nav class="tabs" role="tablist" aria-label="Secciones de IsmaCode Estudio">
    <button class="tab active" data-tab="editor" id="tab-editor" role="tab" aria-controls="panel-editor" aria-selected="true">Editor y Vista previa</button>
    <button class="tab" data-tab="traza" id="tab-traza" role="tab" aria-controls="panel-traza" aria-selected="false">Traza paso a paso</button>
    <button class="tab" data-tab="exportar" id="tab-exportar" role="tab" aria-controls="panel-exportar" aria-selected="false">Exportar JS</button>
    <button class="tab" data-tab="registro" id="tab-registro" role="tab" aria-controls="panel-registro" aria-selected="false">Registro de paquetes</button>
  </nav>
  <main>
    <section role="tabpanel" aria-labelledby="tab-editor" id="panel-editor" class="layout">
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
        <pre id="output" aria-live="polite">Pulsa 'Ejecutar' para ver el resultado.</pre>
        <iframe id="preview" sandbox="allow-scripts" class="preview-frame hidden" title="Vista previa interactiva de IsmaCode"></iframe>
      </div>
    </section>

    <section role="tabpanel" aria-labelledby="tab-traza" id="panel-traza" class="card hidden">
      <strong>Traza de ejecución paso a paso</strong>
      <pre id="trace-output" aria-live="polite">Pulsa 'Explicar' en el editor para generar la traza.</pre>
    </section>

    <section role="tabpanel" aria-labelledby="tab-exportar" id="panel-exportar" class="card hidden">
      <strong>JavaScript generado</strong>
      <pre id="export-output">Ejecuta un programa para ver su código JavaScript.</pre>
    </section>

    <section role="tabpanel" aria-labelledby="tab-registro" id="panel-registro" class="card hidden">
      <div class="toolbar">
        <input id="pkg-search" placeholder="Buscar paquetes (ej. matematicas, texto, juegos)..." aria-label="Buscar paquetes" />
        <button class="btn" id="btn-search">Buscar</button>
      </div>
      <div id="pkg-list" class="pkg-grid" aria-live="polite"></div>
    </section>
  </main>

  <script${nonce ? ` nonce="${nonce}"` : ''}>
    const BOOT = ${bootstrap};
    const EXAMPLES = {
      natural: 'Me llamo Ismael\\nnota es 95\\nSi nota está entre 90 y 100:\\n  Dime "¡Sobresaliente, {mi nombre}! Nota: {nota}"\\nDe lo contrario:\\n  Dime "Sigue practicando"\\nFin\\n',
      web: 'puntos es 10\\nCrea una página web llamada "Panel Termux" con tema oscuro y color cyan\\n  Pon un título "Control en vivo"\\n  Pon un dato "Puntos" con valor "{puntos}"\\n  Pon un botón "+5 puntos" que suba puntos en 5\\nFin\\n',
      juego: 'Crea un juego llamado "Atrapa Estrellas" de 540 por 340 con fondo noche\\n  Pon al jugador "Nave" en 270, 290 con forma nave, color cyan y velocidad 7\\n  Pon 3 objetivos "Estrella" que caigan desde arriba con forma estrella, color dorado y velocidad 3\\n  Controla al jugador con las flechas\\n  Cuando el jugador toque "Estrella" suma 10 puntos\\n  Empieza con 3 vidas y gana al llegar a 100 puntos\\nFin\\n',
      grafico: 'Crea un gráfico de barras llamado "Uso por plataforma" con datos Termux: 95, Linux: 90, Windows: 88, macOS: 85\\n'
    };

    const runBtn = document.getElementById('btn-run');
    const traceBtn = document.getElementById('btn-trace');
    const sourceEl = document.getElementById('source');
    const outputEl = document.getElementById('output');
    const previewEl = document.getElementById('preview');
    const traceEl = document.getElementById('trace-output');
    const exportEl = document.getElementById('export-output');
    const pkgListEl = document.getElementById('pkg-list');
    const pkgSearchEl = document.getElementById('pkg-search');
    let latestDesktopHtml = '';
    let hasLivePreview = false;
    let runController = null;
    let previewRefreshTimer = null;
    let packageRequest = 0;
    let lastMultiplayerRelay = 0;

    // el iframe tiene origen opaco (sandbox sin allow-same-origin); su windowproxy
    // solo puede pedir sincronización. studio hace el post con el token csrf
    // de esta sesión; no abrimos cors al origen "null".
    window.addEventListener('message', function(event) {
      const data = event.data;
      if (event.source !== previewEl.contentWindow || !data || data.type !== 'isma-multiplayer-request' ||
          typeof data.requestId !== 'string' || data.requestId.length > 128 || !data.payload ||
          typeof data.payload !== 'object' || Array.isArray(data.payload)) return;
      if (data.payload.action !== 'sync' && data.payload.action !== 'leave') return;
      const now = Date.now();
      if (now - lastMultiplayerRelay < 250) return;
      lastMultiplayerRelay = now;
      const source = event.source;
      fetch('/api/multiplayer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Isma-CSRF': BOOT.csrfToken },
        body: JSON.stringify(data.payload)
      }).then(async function(response) {
        try { return await response.json(); }
        catch { return { error: 'Respuesta multijugador no válida.' }; }
      }).catch(function() { return { error: 'No se pudo conectar con el servicio multijugador.' }; })
        .then(function(response) {
          if (source === previewEl.contentWindow) source.postMessage({
            type: 'isma-multiplayer-response', requestId: data.requestId, response
          }, '*');
        });
    });

    sourceEl.value = BOOT.initialSource;

    function selectTab(name) {
      document.querySelectorAll('.tab').forEach(function(btn) {
        btn.classList.toggle('active', btn.dataset.tab === name);
        btn.setAttribute('aria-selected', String(btn.dataset.tab === name));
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
      if (previewRefreshTimer) { clearTimeout(previewRefreshTimer); previewRefreshTimer = null; }
      if (runController) runController.abort();
      const controller = new AbortController();
      runController = controller;
      runBtn.disabled = true;
      traceBtn.disabled = true;
      outputEl.className = '';
      outputEl.textContent = 'Ejecutando...';
      try {
        const res = await fetch('/api/run', {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json', 'X-Isma-CSRF': BOOT.csrfToken },
          body: JSON.stringify({ source: sourceEl.value, trace: Boolean(withTrace), includeExport: true })
        });
        const data = await res.json();
        if (controller.signal.aborted) return;
        if (withTrace && Array.isArray(data.trace)) {
          const presented = Array.isArray(data.tracePresentation) ? data.tracePresentation : [];
          traceEl.textContent = presented.map(function(ev, idx) {
            const line = ev.line ? ' · línea ' + ev.line : '';
            const depth = Math.max(0, Math.min(12, Number(ev.callDepth) || 0));
            const indent = '  '.repeat(depth);
            const changes = Array.isArray(ev.memoryChanges) ? ev.memoryChanges.map(function(change) {
              function valueText(value) {
                try {
                  const text = JSON.stringify(value);
                  return text && text.length > 500 ? text.slice(0, 500) + '…' : (text || 'sin valor');
                } catch { return '…'; }
              }
              return change.name + ': ' + (change.existsBefore ? valueText(change.valueBefore) : 'sin definir') +
                ' → ' + (change.existsAfter ? valueText(change.valueAfter) : 'eliminado');
            }) : [];
            return (idx + 1) + '. ' + indent + '[' + ev.category + '] ' + ev.title + line + '\\n   ' + ev.detail +
              (changes.length ? '\\n   Memoria: ' + changes.join('; ') : '');
          }).join('\\n\\n') || 'Sin eventos de traza.';
          if (data.traceTruncated) traceEl.textContent += String.fromCharCode(10, 10) + 'La traza se ha recortado por superar su límite seguro.';
          selectTab('traza');
        }
        if (!res.ok) {
          latestDesktopHtml = '';
          hasLivePreview = false;
          previewEl.srcdoc = '';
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
        if (data.responseTruncated) lines.push('', 'La respuesta se redujo para respetar el límite de seguridad.');
        else {
          if (data.outputTruncated) lines.push('', 'La salida se ha recortado por superar su límite.');
          if (data.testsTruncated) lines.push('', 'La lista de pruebas se ha recortado por superar su límite.');
          if (data.artifactsOmitted || data.desktopHtmlOmitted) lines.push('', 'La vista previa se omitió por superar su límite.');
        }
        outputEl.textContent = lines.join('\\n');
        exportEl.textContent = data.exportedJsOmitted ? '// código exportado omitido: supera el límite de tamaño.' : (data.exportedJs || '// sin código exportado');
        latestDesktopHtml = data.desktopHtml || '';
        hasLivePreview = Array.isArray(data.artifacts) && data.artifacts.length > 0 && Boolean(latestDesktopHtml);
        if (hasLivePreview) {
          previewEl.srcdoc = BOOT.cspNonce
            ? latestDesktopHtml.replace('<script>', '<script nonce="' + BOOT.cspNonce + '">')
            : latestDesktopHtml;
          previewEl.classList.remove('hidden');
        } else {
          previewEl.srcdoc = '';
          previewEl.classList.add('hidden');
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        latestDesktopHtml = '';
        hasLivePreview = false;
        previewEl.srcdoc = '';
        previewEl.classList.add('hidden');
        outputEl.className = 'error';
        outputEl.textContent = 'No se pudo conectar con el servidor local: ' + String(err);
      } finally {
        if (runController === controller) {
          runController = null;
          runBtn.disabled = false;
          traceBtn.disabled = false;
        }
      }
    }

    sourceEl.addEventListener('input', function() {
      if (!hasLivePreview && !runController) return;
      if (previewRefreshTimer) clearTimeout(previewRefreshTimer);
      previewRefreshTimer = setTimeout(function() {
        previewRefreshTimer = null;
        if (hasLivePreview || runController) runCode(false);
      }, 600);
    });

    async function loadPackages() {
      const request = ++packageRequest;
      const q = encodeURIComponent(pkgSearchEl.value.trim());
      pkgListEl.className = 'pkg-grid';
      pkgListEl.textContent = 'Buscando paquetes...';
      try {
        const res = await fetch('/api/registry' + (q ? '?q=' + q : ''));
        if (!res.ok) throw new Error('El registro respondió con error ' + res.status + '.');
        const data = await res.json();
        if (request !== packageRequest) return;
        if (!data || !Array.isArray(data.packages)) throw new Error('La respuesta del registro no es válida.');
        const pkgs = data.packages;
        pkgListEl.textContent = '';
        if (!pkgs.length) {
          pkgListEl.textContent = 'No se encontraron paquetes.';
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
      } catch (error) {
        if (request !== packageRequest) return;
        pkgListEl.className = 'error';
        pkgListEl.textContent = 'No se pudo consultar el registro. Comprueba la conexión e inténtalo de nuevo.';
      }
    }

    document.getElementById('btn-run').addEventListener('click', function() { runCode(false); });
    document.getElementById('btn-trace').addEventListener('click', function() { runCode(true); });
    document.getElementById('btn-search').addEventListener('click', loadPackages);
    document.getElementById('btn-download').addEventListener('click', function() {
      if (!latestDesktopHtml) { outputEl.className = 'error'; outputEl.textContent = 'Ejecuta un programa con vista previa disponible antes de descargar el HTML.'; return; }
      const blob = new Blob([latestDesktopHtml], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'app-ismacode.html';
      a.click();
      setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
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
  const previewFile = mode === 'preview' && options.previewFile
    ? path.resolve(options.previewFile)
    : undefined
  const accessToken = options.accessToken
  if (accessToken !== undefined && !/^[A-Za-z0-9._~-]{32,256}$/.test(accessToken))
    throw new IsmaError('El token de acceso debe tener entre 32 y 256 caracteres seguros.')
  if (!isLoopbackListenAddress(host) && !accessToken)
    throw new IsmaError('Para escuchar fuera de loopback, define ISMA_STUDIO_ACCESS_TOKEN con un secreto de al menos 32 caracteres.')
  const csrfToken = randomBytes(32).toString('hex')
  const rooms = new Map<string, RoomRecord>()
  const registry = createRegistryStore({
    validatePublication: async (source, context) => {
      if (!(context instanceof http.ServerResponse)) throw new Error('Contexto de validación no válido.')
      const result = await runIsolated({ kind: 'validate', source }, context)
      if (!result || context.destroyed) throw new WorkerRequestError(499, { error: 'Solicitud cancelada.' })
      if (result.status === 400) throw new IsmaError((result.body as { error: string }).error)
      if (result.status !== 200) throw new WorkerRequestError(result.status, result.body)
    },
  })
  const runWorkers = new Set<Worker>()
  let closing = false
  const registryClients = new Map<string, { count: number; resetAt: number }>()
  let registryTotal = { count: 0, resetAt: 0 }
  const multiplayerClients = new Map<string, { count: number; resetAt: number }>()
  let multiplayerTotal = { count: 0, resetAt: 0 }

  type WorkerReply = { status: number; body: unknown }
  async function runIsolated(data: unknown, res?: http.ServerResponse): Promise<WorkerReply | null> {
    if (res?.destroyed || closing) return null
    if (runWorkers.size >= MAX_RUN_WORKERS)
      return { status: 503, body: { error: 'El servidor está ocupado; inténtalo de nuevo.' } }
    const worker = new Worker(new URL('./studio-worker.js', import.meta.url), {
      // ojo: --input-type solo sirve con eval o stdin, no con un archivo worker.
      execArgv: process.execArgv.filter((arg, index, args) =>
        arg !== '--input-type' && !arg.startsWith('--input-type=') && args[index - 1] !== '--input-type'),
      workerData: data,
      resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 4 },
    })
    runWorkers.add(worker)
    return new Promise<WorkerReply | null>((resolve) => {
      let done = false
      const finish = (result: WorkerReply | null): void => {
        if (done) return
        done = true
        clearTimeout(timeout)
        res?.off('close', onClose)
        const cleanup = () => { runWorkers.delete(worker); resolve(result) }
        void worker.terminate().then(cleanup, cleanup)
      }
      const onClose = () => finish(null)
      const timeout = setTimeout(() => finish({ status: 504, body: { error: 'La operación superó el tiempo máximo.' } }), RUN_WORKER_TIMEOUT_MS)
      res?.once('close', onClose)
      worker.once('message', (result: WorkerReply) => finish(result))
      worker.once('error', () => finish({ status: 500, body: { error: 'No se pudo completar la operación aislada.' } }))
      worker.once('exit', () => finish({ status: 500, body: { error: 'La operación aislada terminó inesperadamente.' } }))
    })
  }

  function limitRegistryPost(client: string, now: number): number {
    if (now >= registryTotal.resetAt) registryTotal = { count: 0, resetAt: now + REGISTRY_RATE_WINDOW_MS }
    let bucket = registryClients.get(client)
    if (bucket && now >= bucket.resetAt) { registryClients.delete(client); bucket = undefined }
    if (!bucket) {
      if (registryClients.size >= REGISTRY_MAX_CLIENTS) {
        for (const [key, entry] of registryClients) if (now >= entry.resetAt) registryClients.delete(key)
      }
      if (registryClients.size >= REGISTRY_MAX_CLIENTS) return Math.max(1, Math.ceil((registryTotal.resetAt - now) / 1000))
      bucket = { count: 0, resetAt: now + REGISTRY_RATE_WINDOW_MS }
      registryClients.set(client, bucket)
    }
    if (bucket.count >= REGISTRY_RATE_PER_CLIENT || registryTotal.count >= REGISTRY_RATE_TOTAL) {
      const resetAt = bucket.count >= REGISTRY_RATE_PER_CLIENT ? bucket.resetAt : registryTotal.resetAt
      return Math.max(1, Math.ceil((resetAt - now) / 1000))
    }
    bucket.count++
    registryTotal.count++
    return 0
  }

  function limitMultiplayerRequest(client: string, now: number): number {
    if (now >= multiplayerTotal.resetAt) multiplayerTotal = { count: 0, resetAt: now + MULTIPLAYER_RATE_WINDOW_MS }
    let bucket = multiplayerClients.get(client)
    if (bucket && now >= bucket.resetAt) { multiplayerClients.delete(client); bucket = undefined }
    if (!bucket) {
      if (multiplayerClients.size >= MULTIPLAYER_RATE_MAX_CLIENTS) {
        for (const [key, entry] of multiplayerClients) if (now >= entry.resetAt) multiplayerClients.delete(key)
      }
      if (multiplayerClients.size >= MULTIPLAYER_RATE_MAX_CLIENTS)
        return Math.max(1, Math.ceil((multiplayerTotal.resetAt - now) / 1000))
      bucket = { count: 0, resetAt: now + MULTIPLAYER_RATE_WINDOW_MS }
      multiplayerClients.set(client, bucket)
    }
    if (bucket.count >= MULTIPLAYER_RATE_PER_CLIENT || multiplayerTotal.count >= MULTIPLAYER_RATE_TOTAL) {
      const resetAt = bucket.count >= MULTIPLAYER_RATE_PER_CLIENT ? bucket.resetAt : multiplayerTotal.resetAt
      return Math.max(1, Math.ceil((resetAt - now) / 1000))
    }
    bucket.count++
    multiplayerTotal.count++
    return 0
  }

  function pruneStalePlayers(now: number): void {
    for (const [roomId, room] of rooms.entries()) {
      for (const [playerId, player] of room.players.entries()) {
        if (now - player.updatedAt > ROOM_TTL_MS) {
          room.players.delete(playerId)
          room.playerTokens.delete(playerId)
        }
      }
      if (room.players.size === 0) rooms.delete(roomId)
    }
  }

  let previewHtml: string | undefined = mode === 'preview' && options.initialSource === undefined
    ? '<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>Vista previa</title></head><body><p>Sin código para mostrar.</p></body></html>'
    : undefined
  const previewClients = new Set<http.ServerResponse>()
  let previewWatcher: FSWatcher | undefined
  let previewReloadTimer: ReturnType<typeof setTimeout> | undefined
  let previewReloading = false
  let previewReloadPending = false
  if (mode === 'preview' && options.initialResult) {
    previewHtml = buildStandaloneDesktopHtml({ title: options.initialTitle ?? 'Aplicación IsmaCode', source: options.initialSource ?? '', output: options.initialResult.output, artifacts: options.initialResult.artifacts, exportedJs: '' })
  } else if (mode === 'preview' && options.initialSource !== undefined) {
    const executed = await runIsolated({
      kind: 'run',
      body: { source: options.initialSource, includeExport: true },
      packages: registry.list(),
    }) as PlaygroundResponse | null
    if (executed?.status === 200 && 'output' in executed.body) {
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
        executed && 'error' in executed.body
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

  async function refreshPreview(): Promise<void> {
    if (!previewFile || closing) return
    if (previewReloading) {
      previewReloadPending = true
      return
    }
    previewReloading = true
    try {
      do {
        previewReloadPending = false
        let source = ''
        let nextHtml: string
        try {
          source = await loadProgramFile(previewFile)
          const result = await runIsolated({
            kind: 'run',
            body: { source, includeExport: true },
            packages: registry.list(),
          })
          if (result?.status === 200 && result.body && typeof result.body === 'object' &&
              !Array.isArray(result.body) && 'output' in result.body) {
            const body = result.body as PlaygroundSuccess
            nextHtml = body.desktopHtml ?? buildStandaloneDesktopHtml({
              title: options.initialTitle ?? 'Aplicación IsmaCode',
              source,
              output: body.output,
              artifacts: body.artifacts,
              exportedJs: body.exportedJs ?? '',
            })
          } else {
            const body = result?.body as { error?: unknown } | undefined
            const message = typeof body?.error === 'string'
              ? body.error
              : 'No se pudo ejecutar el archivo actualizado.'
            nextHtml = buildStandaloneDesktopHtml({
              title: options.initialTitle ?? 'Error IsmaCode', source, output: [message], exportedJs: '',
            })
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          nextHtml = buildStandaloneDesktopHtml({
            title: options.initialTitle ?? 'Error IsmaCode', source, output: [message], exportedJs: '',
          })
        }
        if (closing) return
        previewHtml = nextHtml
        for (const client of previewClients) {
          if (client.destroyed) {
            previewClients.delete(client)
            continue
          }
          try { client.write('event: reload\ndata: actualizado\n\n') }
          catch { previewClients.delete(client) }
        }
      } while (previewReloadPending && !closing)
    } finally {
      previewReloading = false
    }
  }

  if (previewFile) {
    try {
      previewWatcher = watch(path.dirname(previewFile), { persistent: false }, (_event, filename) => {
        if (filename && filename.toString() !== path.basename(previewFile)) return
        if (previewReloadTimer) clearTimeout(previewReloadTimer)
        previewReloadTimer = setTimeout(() => {
          previewReloadTimer = undefined
          void refreshPreview()
        }, 100)
      })
      previewWatcher.on('error', () => {
        previewWatcher?.close()
        previewWatcher = undefined
      })
    } catch {
      throw new IsmaError('No se pudo vigilar el archivo de la vista previa.')
    }
  }

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const cspNonce = randomBytes(24).toString('hex')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${cspNonce}'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`)
    const requestHost = req.headers.host ?? ''
    let hostAllowed = options.allowedHosts?.some((value) => value.toLowerCase() === requestHost.toLowerCase()) ?? false
    try {
      const authority = new URL(`http://${requestHost}`)
      const bound = server.address()
      const actualPort = typeof bound === 'object' && bound ? bound.port : port
      const hostname = authority.hostname.replace(/^\[|\]$/g, '').toLowerCase()
      const configured = host.replace(/^\[|\]$/g, '').toLowerCase()
      const loopback = configured === '127.0.0.1' || configured === '::1' || configured === 'localhost'
      const allowedName = loopback
        ? hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
        : configured === '0.0.0.0' || configured === '::'
          ? isIP(hostname) !== 0 || hostname === 'localhost'
          : hostname === configured
      if (authority.host === requestHost.toLowerCase() && Number(authority.port || 80) === actualPort && allowedName) hostAllowed = true
    } catch {}
    if (!hostAllowed) {
      sendJson(res, 403, { error: 'Host no permitido.' })
      return
    }
    if (accessToken && !hasStudioAuthorization(req, accessToken)) {
      sendAuthenticationRequired(res)
      return
    }
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      sendJson(res, 400, { error: 'URL no válida.' })
      return
    }

    const allowedMethods: Record<string, string> = {
      '/': 'GET, HEAD, OPTIONS',
      '/api/run': 'POST, OPTIONS',
      '/api/registry': 'GET, HEAD, POST, OPTIONS',
      '/api/multiplayer': 'GET, HEAD, POST, OPTIONS',
      ...(previewFile ? { '/api/preview/events': 'GET, OPTIONS' } : {}),
    }
    if (req.method === 'OPTIONS' && allowedMethods[url.pathname] && !(mode === 'preview' && url.pathname === '/api/run')) {
      res.writeHead(204, { Allow: allowedMethods[url.pathname], 'Cache-Control': 'no-store' })
      res.end()
      return
    }

    if (mode === 'preview' && (url.pathname === '/api/run' || (url.pathname === '/api/registry' && req.method === 'POST'))) {
      sendJson(res, 403, { error: 'Esta operación no está disponible en vista previa.' })
      return
    }

    if (url.pathname === '/api/preview/events' && req.method === 'GET' && previewFile) {
      if (previewClients.size >= MAX_PREVIEW_RELOAD_CLIENTS) {
        res.setHeader('Retry-After', '5')
        sendJson(res, 503, { error: 'Hay demasiados clientes conectados a la recarga de vista previa.' })
        return
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      res.write('retry: 2000\n\n')
      previewClients.add(res)
      res.on('close', () => previewClients.delete(res))
      return
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] ?? '')) {
        sendJson(res, 415, { error: 'Se requiere Content-Type application/json.' })
        return
      }
      const origin = req.headers.origin
      if (origin) {
        let valid = false
        try {
          const parsed = new URL(origin)
          valid = (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            parsed.origin === origin && parsed.host === req.headers.host
        } catch {}
        if (!valid) {
          sendJson(res, 403, { error: 'Origen no permitido.' })
          return
        }
      }
      if ((origin || req.headers['sec-fetch-site']) && req.headers['x-isma-csrf'] !== csrfToken) {
        sendJson(res, 403, { error: 'Token CSRF no válido.' })
        return
      }
    }

    if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      if (mode === 'preview' && previewHtml) {
        let html = previewHtml.replace(/<script>/g, `<script nonce="${cspNonce}">`)
        if (previewFile) {
          html = html.replace('</body>', `<script nonce="${cspNonce}">const previewEvents = new EventSource('/api/preview/events'); previewEvents.addEventListener('reload', () => window.location.reload());</script></body>`)
        }
        res.end(html)
      } else {
        res.end(buildStudioHtml(options.initialSource, options.initialTitle, csrfToken, cspNonce))
      }
      return
    }

    if (url.pathname === '/api/run' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req)
        let result = await runIsolated({ kind: 'run', body, packages: registry.list() }, res)
        if (result && result.body && typeof result.body === 'object' && !Array.isArray(result.body)) {
          const payload = result.body as Record<string, unknown>
          if (Array.isArray(payload.trace)) {
            result = {
              ...result,
              body: {
                ...payload,
                tracePresentation: payload.trace.map(event => presentTraceEvent(event as TraceEvent)),
              },
            }
          }
        }
        if (result && !res.destroyed) sendJson(res, result.status, result.body, MAX_RUN_RESPONSE_BYTES)
      } catch (error) {
        sendRequestError(res, error)
      }
      return
    }

    if (url.pathname === '/api/registry' && (req.method === 'GET' || req.method === 'HEAD')) {
      const nombre = url.searchParams.get('nombre')
      const version = url.searchParams.get('version') ?? undefined
      if (nombre) {
        const pkg = registry.get(nombre, version)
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
      sendJson(res, 200, { packages: registry.list(q) })
      return
    }

    if (url.pathname === '/api/registry' && req.method === 'POST') {
      const retryAfter = limitRegistryPost(req.socket.remoteAddress ?? 'desconocido', Date.now())
      if (retryAfter) {
        req.resume()
        res.setHeader('Retry-After', String(retryAfter))
        sendJson(res, 429, { error: 'Demasiadas solicitudes al registro. Inténtalo más tarde.' })
        return
      }
      try {
        const raw = await readJsonBody(req)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
          throw new IsmaError('La solicitud no contiene datos válidos del paquete.')
        const body = raw as Record<string, unknown>
        const published = await registry.publishAsync({
          name: typeof body.name === 'string' ? body.name : '',
          version: typeof body.version === 'string' ? body.version : '',
          entry: typeof body.entry === 'string' ? body.entry : undefined,
          description:
            typeof body.description === 'string' ? body.description : undefined,
          author: typeof body.author === 'string' ? body.author : undefined,
          source: typeof body.source === 'string' ? body.source : '',
          dependencies: body.dependencies as Record<string, string> | undefined,
          tags: Array.isArray(body.tags) ? body.tags : undefined,
        }, res)
        if (!res.destroyed) sendJson(res, 201, { package: published })
      } catch (error) {
        sendRequestError(res, error)
      }
      return
    }

    if (url.pathname === '/api/multiplayer' && (req.method === 'GET' || req.method === 'HEAD' || req.method === 'POST')) {
      const retryAfter = limitMultiplayerRequest(req.socket.remoteAddress ?? 'desconocido', Date.now())
      if (retryAfter) {
        if (req.method === 'POST') req.resume()
        res.setHeader('Retry-After', String(retryAfter))
        sendJson(res, 429, { error: 'Demasiadas solicitudes multijugador. Inténtalo más tarde.' })
        return
      }
    }

    if (url.pathname === '/api/multiplayer' && (req.method === 'GET' || req.method === 'HEAD')) {
      const now = Date.now()
      pruneStalePlayers(now)
      const requestedRoom = url.searchParams.get('sala') ?? url.searchParams.get('room')
      const roomId = sanitizeRoomId(requestedRoom)
      if (requestedRoom !== null && !roomId) {
        sendJson(res, 400, { error: 'El identificador de sala no es válido.' })
        return
      }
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
        const raw = await readJsonBody(req, MAX_MULTIPLAYER_BODY_BYTES)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
          throw new IsmaError('La solicitud multijugador debe ser un objeto JSON válido.')
        const payload = raw as Record<string, unknown>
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
          if (!matchesPlayerToken(existing?.playerTokens.get(playerId), payload.playerToken)) {
            sendJson(res, 403, { code: 'PLAYER_SESSION_INVALID', error: 'La sesión del jugador no es válida.' })
            return
          }
          existing!.players.delete(playerId)
          existing!.playerTokens.delete(playerId)
          if (existing!.players.size === 0) rooms.delete(roomId)
          sendJson(res, 200, { ok: true, room: roomId })
          return
        }
        if (payload.maxPlayers !== undefined &&
            (!Number.isSafeInteger(payload.maxPlayers) || (payload.maxPlayers as number) < 2 || (payload.maxPlayers as number) > 8)) {
          sendJson(res, 400, { error: 'maxPlayers debe ser un entero entre 2 y 8.' })
          return
        }
        let room = rooms.get(roomId)
        if (!room && payload.playerToken !== undefined) {
          sendJson(res, 403, { code: 'PLAYER_SESSION_INVALID', error: 'La sesión del jugador no es válida.' })
          return
        }
        if (!room) {
          if (rooms.size >= MAX_ROOMS) {
            res.setHeader('Retry-After', String(Math.ceil(ROOM_TTL_MS / 1000)))
            sendJson(res, 503, { error: 'El servidor alcanzó el límite de salas activas; inténtalo más tarde.' })
            return
          }
          room = {
            room: roomId,
            maxPlayers: clampNumber(payload.maxPlayers, 2, 8, 4),
            players: new Map(),
            playerTokens: new Map(),
          }
          rooms.set(roomId, room)
        }
        const isExistingPlayer = room.players.has(playerId)
        const existingToken = room.playerTokens.get(playerId)
        if (isExistingPlayer
          ? !matchesPlayerToken(existingToken, payload.playerToken)
          : payload.playerToken !== undefined) {
          sendJson(res, 403, { code: 'PLAYER_SESSION_INVALID', error: 'La sesión del jugador no es válida.' })
          return
        }
        if (!isExistingPlayer && room.players.size >= room.maxPlayers) {
          sendJson(res, 409, { error: `La sala '${roomId}' está llena.` })
          return
        }
        const playerToken = existingToken ?? randomBytes(32).toString('hex')
        if (!existingToken) room.playerTokens.set(playerId, playerToken)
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
            /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(payload.color.trim())
              ? payload.color.trim()
              : '#22c55e',
          shape:
            typeof payload.shape === 'string' && MULTIPLAYER_SHAPES.has(payload.shape.trim())
              ? payload.shape.trim()
              : 'nave',
          updatedAt: now,
        })
        sendJson(res, 200, {
          room: roomId,
          maxPlayers: room.maxPlayers,
          players: Array.from(room.players.values()),
          playerToken,
          serverTime: now,
        })
      } catch (error) {
        sendRequestError(res, error)
      }
      return
    }

    sendJson(res, 404, { error: 'Ruta no encontrada.' })
  }
  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (res.headersSent) res.destroy()
      else sendJson(res, 500, { error: 'Ha ocurrido un error interno.' })
    })
  })
  server.requestTimeout = 15_000
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 2_000
  server.maxHeadersCount = 64

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })

  const address = server.address()
  const actualPort =
    typeof address === 'object' && address ? address.port : port
  let displayHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : isIP(host) === 6 ? `[${host}]` : host

  return {
    server,
    host,
    port: actualPort,
    url: `http://${displayHost}:${actualPort}`,
    close: async () => {
      closing = true
      previewWatcher?.close()
      if (previewReloadTimer) clearTimeout(previewReloadTimer)
      for (const client of previewClients) client.end()
      previewClients.clear()
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()))
      server.closeAllConnections()
      await Promise.all([...runWorkers].map((worker) => worker.terminate()))
      await stopped
    },
  }
}
