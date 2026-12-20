import { chmod, copyFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { IsmaError } from './errors.js'
import { exportProgramToJavaScript } from './exporter.js'
import { loadProgramFileWithMap, mapProgramSourceError } from './modules.js'
import { parseProgram } from './parser.js'
import { validateProjectName } from './project.js'
import {
  fixTermuxShebang,
  isTermuxEnvironment,
  resolveShellShebang,
} from './termux.js'
import type { IsmaArtifact, Program } from './types.js'

export type DesktopTarget = 'escritorio' | 'ejecutable' | 'termux'

export interface DesktopBuildOptions {
  outDir?: string
  target?: DesktopTarget
  appName?: string
}

export interface DesktopBuildResult {
  appName: string
  outDir: string
  target: DesktopTarget
  mode: 'ui' | 'console'
  files: string[]
  seaConfigPath: string
  htmlPath: string
  entryPath: string
  termuxLauncherPath: string
}

// empaqueta la app para pc o termux en un html autocontenido y un lanzador .sh.
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
}

function quoteShellArgument(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function buildStandaloneDesktopHtml(options: {
  title: string
  source: string
  output: string[]
  artifacts?: IsmaArtifact[]
  exportedJs: string
}): string {
  const latestArtifact =
    options.artifacts && options.artifacts.length > 0
      ? options.artifacts[options.artifacts.length - 1]
      : null
  const pageTitle =
    latestArtifact && 'title' in latestArtifact && latestArtifact.title
      ? latestArtifact.title
      : options.title || 'Aplicación IsmaCode'

  const payload = safeJsonForScript({
    title: pageTitle,
    output: options.output,
    artifacts: options.artifacts ?? [],
  })

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="isma-csrf-token" content="__ISMA_CSRF_TOKEN__" />
  <title>${escapeHtml(pageTitle)} - IsmaCode</title>
  <style>
    :root { color-scheme: dark; --bg: #0b1020; --card: #131a2e; --border: #24304d; --text: #f8fafc; --muted: #94a3b8; --accent: #06b6d4; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--text); min-height: 100vh; display: flex; flex-direction: column; }
    header { display: flex; align-items: center; justify-content: space-between; padding: 14px 20px; border-bottom: 1px solid var(--border); background: var(--card); }
    header h1 { margin: 0; font-size: 16px; font-weight: 600; }
    header span { font-size: 12px; font-family: ui-monospace, SFMono-Regular, monospace; color: var(--muted); }
    main { flex: 1; width: 100%; max-width: 900px; margin: 0 auto; padding: 24px 20px; display: flex; flex-direction: column; gap: 16px; }
    .panel { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 20px; }
    .btn { background: var(--accent); color: #04131a; border: 0; border-radius: 8px; padding: 8px 14px; font-weight: 600; cursor: pointer; font-size: 13px; }
    .btn:hover { opacity: 0.92; }
    .console { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 13px; line-height: 1.65; white-space: pre-wrap; margin: 0; }
    canvas { display: block; width: 100%; height: auto; border-radius: 12px; border: 1px solid var(--border); touch-action: none; }
    .hud { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 13px; margin-bottom: 12px; }
    .touch-pad { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; margin-top: 12px; user-select: none; }
    .touch-btn { min-width: 56px; min-height: 44px; border-radius: 10px; border: 1px solid var(--border); background: #1e293b; color: var(--text); font-size: 15px; font-weight: 700; cursor: pointer; touch-action: manipulation; }
    .touch-btn:active { background: var(--accent); color: #04131a; }
    .grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }
    .stat-val { font-size: 26px; font-weight: 700; margin-top: 4px; color: var(--accent); }
    .bar-row { display: flex; align-items: center; gap: 12px; margin: 8px 0; font-size: 13px; }
    .bar-track { position: relative; flex: 1; height: 14px; background: #1e293b; border-radius: 999px; overflow: hidden; }
    .bar-fill { position: absolute; height: 100%; background: var(--accent); border-radius: 999px; }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(pageTitle)}</h1>
    <span>Compilado con IsmaCode 1.0.0 · PC y Termux</span>
  </header>
  <main id="app"></main>
  <script>
    const DATA = ${payload};
    const multiplayerCsrfToken = document.querySelector('meta[name="isma-csrf-token"]')?.content || '';
    const approvedMultiplayerOrigins = new Map();
    function requestExternalMultiplayerPermission(origin) {
      if (approvedMultiplayerOrigins.has(origin)) return approvedMultiplayerOrigins.get(origin);
      let approved = false;
      try {
        approved = typeof window.confirm === 'function' && window.confirm(
          'Esta partida enviará el estado de los jugadores (nombre, posición, puntuación, vidas y apariencia) a un servidor externo (' + origin + '). ¿Permitir la conexión?'
        );
      } catch {}
      approvedMultiplayerOrigins.set(origin, approved);
      return approved;
    }
    const root = document.getElementById('app');

    function renderConsole(lines) {
      const panel = document.createElement('section');
      panel.className = 'panel';
      const pre = document.createElement('pre');
      pre.className = 'console';
      pre.textContent = (lines && lines.length ? lines : ['Programa ejecutado sin salida.']).join('\\n');
      panel.appendChild(pre);
      root.appendChild(panel);
    }

    function renderWeb(page) {
      const state = Object.assign({}, page.initialState || {});
      const panel = document.createElement('section');
      panel.className = 'panel';
      if (page.accent) panel.style.setProperty('--accent', page.accent);
      const light = page.theme === 'claro';
      panel.style.colorScheme = light ? 'light' : 'dark';
      panel.style.color = light ? '#0f172a' : '#f8fafc';
      panel.style.background = light ? '#ffffff' : '#131a2e';
      panel.style.borderColor = light ? '#e2e8f0' : '#24304d';
      panel.style.setProperty('--text', light ? '#0f172a' : '#f8fafc');
      panel.style.setProperty('--card', light ? '#ffffff' : '#131a2e');
      panel.style.setProperty('--border', light ? '#e2e8f0' : '#24304d');
      function normalizeKey(value) {
        return String(value).normalize('NFD').replace(/([nN])\u0303|[\u0300-\u036f]/g, function(_match, enye) { return enye ? (enye === 'n' ? 'ñ' : 'Ñ') : ''; }).toLocaleLowerCase('es').replace(/\\s+/g, ' ').trim();
      }
      function interp(text) {
        return String(text).replace(/\\{([^{}]+)\\}/g, function(_, key) {
          const k = normalizeKey(key);
          return Object.prototype.hasOwnProperty.call(state, k) ? String(state[k]) : '{' + key + '}';
        });
      }
      let bannerText = '';
      const counters = new Map();
      function draw() {
        const focused = panel.contains(document.activeElement) ? document.activeElement : null;
        const focusKey = focused && focused.dataset.inputKey;
        const focusButton = focused && focused.dataset.buttonKey;
        const selectionStart = focused && focused.selectionStart;
        const selectionEnd = focused && focused.selectionEnd;
        panel.innerHTML = '';
        for (const [elementIndex, el] of (page.elements || []).entries()) {
          if (el.kind === 'hero') {
            const h = document.createElement('h2');
            h.textContent = interp(el.title);
            panel.appendChild(h);
            if (el.subtitle) {
              const p = document.createElement('p');
              p.style.color = 'var(--muted)';
              p.textContent = interp(el.subtitle);
              panel.appendChild(p);
            }
          } else if (el.kind === 'heading') {
            const h = document.createElement('h3');
            h.textContent = interp(el.text);
            panel.appendChild(h);
          } else if (el.kind === 'text') {
            const p = document.createElement('p');
            p.textContent = interp(el.text);
            panel.appendChild(p);
          } else if (el.kind === 'stat') {
            const box = document.createElement('div');
            box.className = 'panel';
            box.style.marginBottom = '10px';
            box.innerHTML = '<div style="font-size:12px;color:var(--muted)"></div><div class="stat-val"></div>';
            box.children[0].textContent = interp(el.label);
            box.children[1].textContent = interp(el.value);
            panel.appendChild(box);
          } else if (el.kind === 'card') {
            const box = document.createElement('div');
            box.className = 'panel';
            box.style.marginBottom = '10px';
            const t = document.createElement('strong');
            t.textContent = interp(el.title);
            const d = document.createElement('p');
            d.style.color = 'var(--muted)';
            d.textContent = interp(el.text);
            box.append(t, d);
            if (el.badge) { const badge = document.createElement('span'); badge.textContent = interp(el.badge); box.appendChild(badge); }
            panel.appendChild(box);
          } else if (el.kind === 'list') {
            const list = document.createElement('ul');
            for (const item of el.items) { const li = document.createElement('li'); li.textContent = interp(item); list.appendChild(li); }
            panel.appendChild(list);
          } else if (el.kind === 'input') {
            const label = document.createElement('label');
            label.textContent = interp(el.label);
            const input = document.createElement('input');
            const key = normalizeKey(el.name);
            input.dataset.inputKey = key;
            input.placeholder = interp(el.placeholder || '');
            input.value = Object.prototype.hasOwnProperty.call(state, key) ? String(state[key]) : '';
            input.addEventListener('input', function() { state[key] = input.value; draw(); });
            label.appendChild(input);
            panel.appendChild(label);
          } else if (el.kind === 'button') {
            const btn = document.createElement('button');
            btn.className = 'btn';
            btn.dataset.buttonKey = String(elementIndex);
            btn.style.marginRight = '8px';
            btn.style.marginBottom = '8px';
            btn.textContent = interp(el.label);
            btn.onclick = function() {
              const a = el.action;
              if (a.kind === 'mutate') {
                const target = normalizeKey(a.target);
                const cur = Number(state[target] || 0);
                if (a.mode === 'add') state[target] = cur + Number(a.value);
                else if (a.mode === 'sub') state[target] = cur - Number(a.value);
                else state[target] = a.value;
              } else if (a.kind === 'message') {
                bannerText = interp(a.text);
              } else if (a.kind === 'counter') {
                const count = (counters.get(elementIndex) || 0) + 1;
                counters.set(elementIndex, count);
                bannerText = a.label + ': ' + count;
              }
              draw();
            };
            panel.appendChild(btn);
          }
        }
        if (focusKey) {
          const replacement = Array.from(panel.querySelectorAll('input')).find(function(input) { return input.dataset.inputKey === focusKey; });
          if (replacement) { replacement.focus(); if (selectionStart !== null && selectionEnd !== null) replacement.setSelectionRange(selectionStart, selectionEnd); }
        }
        if (focusButton) {
          const replacement = Array.from(panel.querySelectorAll('button')).find(function(button) { return button.dataset.buttonKey === focusButton; });
          if (replacement) replacement.focus();
        }
        if (bannerText) {
          const msg = document.createElement('p');
          msg.style.color = 'var(--accent)';
          msg.textContent = bannerText;
          panel.appendChild(msg);
        }
      }
      draw();
      root.appendChild(panel);
    }

    function renderChart(chart) {
      const panel = document.createElement('section');
      panel.className = 'panel';
      const items = chart.items || [];
      let maxAbs = 0;
      for (const item of items) maxAbs = Math.max(maxAbs, Math.abs(Number(item.value) || 0));
      if (!maxAbs) maxAbs = 1;
      let min = 0, max = 0;
      for (const item of items) { const n = (Number(item.value) || 0) / maxAbs; min = Math.min(min, n); max = Math.max(max, n); }
      const span = max - min || 1;
      if (chart.chartType === 'lineas') {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', '0 0 600 240');
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', chart.title);
        svg.style.width = '100%';
        const points = items.map(function(item, i) {
          return { x: items.length < 2 ? 300 : 30 + 540 * i / (items.length - 1), y: 20 + 190 * (max - (Number(item.value) || 0) / maxAbs) / span };
        });
        const line = document.createElementNS(ns, 'polyline');
        line.setAttribute('points', points.map(function(p) { return p.x + ',' + p.y; }).join(' '));
        line.setAttribute('fill', 'none'); line.setAttribute('stroke', 'var(--accent)'); line.setAttribute('stroke-width', '3');
        svg.appendChild(line);
        points.forEach(function(point, i) {
          const circle = document.createElementNS(ns, 'circle'); circle.setAttribute('cx', point.x); circle.setAttribute('cy', point.y); circle.setAttribute('r', '4'); circle.setAttribute('fill', 'var(--accent)');
          const title = document.createElementNS(ns, 'title'); title.textContent = items[i].label + ': ' + items[i].value; circle.appendChild(title); svg.appendChild(circle);
        });
        panel.appendChild(svg);
      }
      for (const item of items) {
        const row = document.createElement('div');
        row.className = 'bar-row';
        const lbl = document.createElement('span');
        lbl.style.width = '110px';
        lbl.textContent = item.label;
        const track = document.createElement('div');
        track.className = 'bar-track';
        if (chart.chartType !== 'lineas') {
          const fill = document.createElement('div');
          fill.className = 'bar-fill';
          const zero = -min / span;
          const value = (Number(item.value) || 0) / maxAbs;
          const point = (value - min) / span;
          fill.style.left = (Math.min(zero, point) * 100) + '%';
          fill.style.width = (Math.abs(point - zero) * 100) + '%';
          track.appendChild(fill);
        }
        const val = document.createElement('strong');
        val.textContent = String(item.value);
        row.append(lbl, track, val);
        panel.appendChild(row);
      }
      root.appendChild(panel);
    }

    function renderGame(game) {
      const panel = document.createElement('section');
      panel.className = 'panel';
      const hud = document.createElement('div');
      hud.className = 'hud';
      const info = document.createElement('span');
      const resetBtn = document.createElement('button');
      resetBtn.className = 'btn';
      resetBtn.textContent = 'Reiniciar';
      hud.append(info, resetBtn);
      const canvas = document.createElement('canvas');
      canvas.width = game.width;
      canvas.height = game.height;
      const touchPad = document.createElement('div');
      touchPad.className = 'touch-pad';
      const padButtons = [
        ['←', 'arrowleft'],
        ...(game.controls === 'flechas-4' || game.controls === 'wasd' ? [['↑', 'arrowup'], ['↓', 'arrowdown']] : []),
        ['→', 'arrowright']
      ];
      if (game.controls === 'raton') touchPad.hidden = true;
      panel.append(hud, canvas, touchPad);
      root.appendChild(panel);
      const ctx = canvas.getContext('2d');
      const keys = new Set();
      window.addEventListener('keydown', function(e) { const key = e.key.toLowerCase(); if (key.startsWith('arrow') && game.controls !== 'raton') e.preventDefault(); keys.add(key); });
      window.addEventListener('keyup', function(e) { keys.delete(e.key.toLowerCase()); });

      for (const pair of padButtons) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'touch-btn';
        b.textContent = pair[0];
        const keyName = pair[1];
        const press = function(e) { e.preventDefault(); keys.add(keyName); };
        const release = function(e) { e.preventDefault(); keys.delete(keyName); };
        b.addEventListener('pointerdown', press);
        b.addEventListener('pointerup', release);
        b.addEventListener('pointercancel', release);
        b.addEventListener('pointerleave', release);
        touchPad.appendChild(b);
      }

      let pointerActive = false;
      function moveToPointer(e) {
        if (!playing || !player) return;
        const rect = canvas.getBoundingClientRect();
        const scaleX = game.width / Math.max(1, rect.width);
        const scaleY = game.height / Math.max(1, rect.height);
        player.x = (e.clientX - rect.left) * scaleX;
        if (game.controls === 'flechas-4' || game.controls === 'wasd' || game.controls === 'raton') {
          player.y = (e.clientY - rect.top) * scaleY;
        }
      }
      canvas.addEventListener('pointerdown', function(e) { pointerActive = true; moveToPointer(e); });
      canvas.addEventListener('pointermove', function(e) { if (pointerActive) moveToPointer(e); });
      window.addEventListener('pointerup', function() { pointerActive = false; });

      function bgFill(bg) {
        if (bg === 'cielo') return '#0284c7';
        if (bg === 'bosque') return '#14532d';
        if (bg === 'claro') return '#f1f5f9';
        if (bg === 'oscuro') return '#111827';
        return '#0b1026';
      }
      function drawShape(shape, x, y, size, color) {
        ctx.save();
        ctx.translate(x, y);
        ctx.fillStyle = color;
        if (shape === 'nave') {
          ctx.beginPath();
          ctx.moveTo(0, -size);
          ctx.lineTo(size * 0.85, size * 0.85);
          ctx.lineTo(0, size * 0.45);
          ctx.lineTo(-size * 0.85, size * 0.85);
          ctx.closePath();
          ctx.fill();
        } else if (shape === 'estrella') {
          ctx.beginPath();
          for (let i = 0; i < 10; i++) {
            const r = i % 2 === 0 ? size : size * 0.46;
            const a = (Math.PI / 5) * i - Math.PI / 2;
            if (i === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
            else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
          }
          ctx.closePath();
          ctx.fill();
        } else if (shape === 'roca') {
          ctx.beginPath();
          for (let i = 0; i < 8; i++) { const a = i * Math.PI / 4; const r = size * (i % 2 ? 0.72 : 0.95); if (!i) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r); else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r); }
          ctx.closePath(); ctx.fill();
        } else if (shape === 'moneda') {
          ctx.beginPath(); ctx.ellipse(0, 0, size * 0.62, size, 0, 0, Math.PI * 2); ctx.fill();
        } else if (shape === 'corazon') {
          ctx.beginPath(); ctx.moveTo(0, size * 0.9); ctx.bezierCurveTo(-size * 2, -size * 0.3, -size * 0.7, -size * 1.4, 0, -size * 0.55); ctx.bezierCurveTo(size * 0.7, -size * 1.4, size * 2, -size * 0.3, 0, size * 0.9); ctx.fill();
        } else if (shape === 'fantasma') {
          ctx.beginPath(); ctx.arc(0, 0, size * 0.8, Math.PI, 0); ctx.lineTo(size * 0.8, size); ctx.lineTo(size * 0.4, size * 0.65); ctx.lineTo(0, size); ctx.lineTo(-size * 0.4, size * 0.65); ctx.lineTo(-size * 0.8, size); ctx.closePath(); ctx.fill();
        } else if (shape === 'cuadrado') {
          ctx.fillRect(-size * 0.8, -size * 0.8, size * 1.6, size * 1.6);
        } else {
          ctx.beginPath();
          ctx.arc(0, 0, size * 0.85, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }

      let player, entities, score, lives, playing, banner = '';
      const isMp = Boolean(game.multiplayer && game.multiplayer.enabled);
      let multiplayerAccessDenied = false;
      const createMultiplayerPlayerId = function() { return 'j-' + Math.random().toString(36).slice(2, 8); };
      let mpId = createMultiplayerPlayerId();
      let mpPlayerToken = '';
      let remotePlayers = [];
      function resetMultiplayerIdentity() {
        mpId = createMultiplayerPlayerId();
        mpPlayerToken = '';
      }

      function spawn(spec, initial) {
        const margin = spec.size + 12;
        const x = margin + Math.random() * Math.max(20, game.width - margin * 2);
        const y = spec.behavior === 'fall'
          ? (initial ? -Math.random() * game.height * 0.85 : -spec.size - Math.random() * 40)
          : margin + Math.random() * Math.max(20, game.height - margin * 2);
        const a = Math.random() * Math.PI * 2;
        return Object.assign({}, spec, {
          x, y,
          vx: (spec.behavior === 'bounce' || spec.behavior === 'random') ? Math.cos(a) * spec.speed : 0,
          vy: spec.behavior === 'fall' ? spec.speed : ((spec.behavior === 'bounce' || spec.behavior === 'random') ? Math.sin(a) * spec.speed : 0),
          directionTime: 0
        });
      }

      function init() {
        player = Object.assign({}, game.player);
        score = 0;
        lives = game.lives;
        playing = score < game.winScore && lives > 0;
        banner = '';
        entities = [];
        for (const spec of game.entities) {
          for (let i = 0; i < spec.count; i++) entities.push(spawn(spec, true));
        }
      }
      resetBtn.onclick = init;
      init();

      const multiplayerEndpoint = (game.multiplayer && game.multiplayer.serverUrl) || '/api/multiplayer';
      const multiplayerRoom = (game.multiplayer && game.multiplayer.room) || 'sala-principal';
      let isLocalMultiplayerEndpoint = false;
      let multiplayerEndpointAllowed = true;
      if (location.protocol === 'http:' || location.protocol === 'https:') {
        try {
          const endpointUrl = new URL(multiplayerEndpoint, location.href);
          if (endpointUrl.protocol !== 'http:' && endpointUrl.protocol !== 'https:') {
            multiplayerEndpointAllowed = false;
            multiplayerAccessDenied = true;
          } else {
            isLocalMultiplayerEndpoint = endpointUrl.origin === location.origin && endpointUrl.pathname === '/api/multiplayer';
            if (endpointUrl.origin !== location.origin) {
              multiplayerEndpointAllowed = requestExternalMultiplayerPermission(endpointUrl.origin);
              multiplayerAccessDenied = !multiplayerEndpointAllowed;
            }
          }
        } catch {
          multiplayerEndpointAllowed = false;
          multiplayerAccessDenied = true;
        }
      }
      // el srcdoc queda en origen opaco por el sandbox; studio hace el post local
      // sin abrir cors ni relajar el sandbox.
      const useStudioRelay = location.protocol === 'about:' && window.parent !== window && multiplayerEndpoint === '/api/multiplayer';
      if (isMp && multiplayerEndpointAllowed && (/^https?:/.test(location.protocol) || useStudioRelay)) {
        const pendingSync = new Map();
        let syncSequence = 0;
        let directSyncInFlight = false;
        if (useStudioRelay) {
          window.addEventListener('message', function(event) {
            const data = event.data;
            if (event.source !== window.parent || !data || data.type !== 'isma-multiplayer-response' || typeof data.requestId !== 'string') return;
            const timeout = pendingSync.get(data.requestId);
            if (!timeout) return;
            clearTimeout(timeout);
            pendingSync.delete(data.requestId);
            if (data.response && data.response.code === 'PLAYER_SESSION_INVALID') {
              resetMultiplayerIdentity();
              return;
            }
            if (data.response && typeof data.response.playerToken === 'string') mpPlayerToken = data.response.playerToken;
            if (data.response && Array.isArray(data.response.players)) {
              remotePlayers = data.response.players.filter(function(p) { return p.id !== mpId; });
            }
          });
        }
        const sync = function() {
          if (!useStudioRelay && directSyncInFlight) return;
          const payload = {
            action: 'sync', room: multiplayerRoom, maxPlayers: game.multiplayer.maxPlayers || 4,
            playerId: mpId, playerToken: mpPlayerToken || undefined,
            name: player.name, x: Math.round(player.x), y: Math.round(player.y),
            score, lives, color: '#22c55e', shape: player.shape
          };
          if (useStudioRelay) {
            if (pendingSync.size) return;
            const requestId = mpId + '-' + (++syncSequence);
            const timeout = setTimeout(function() { pendingSync.delete(requestId); }, 4000);
            pendingSync.set(requestId, timeout);
            window.parent.postMessage({ type: 'isma-multiplayer-request', requestId, payload }, '*');
            return;
          }
          directSyncInFlight = true;
          const headers = { 'Content-Type': 'application/json' };
          if (isLocalMultiplayerEndpoint) headers['X-Isma-CSRF'] = multiplayerCsrfToken;
          fetch(multiplayerEndpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            redirect: 'error',
            referrerPolicy: 'no-referrer'
          }).then(function(r) {
            if (r.ok) return r.json();
            return r.status === 403 ? r.json().catch(function() { return null; }) : null;
          }).then(function(d) {
            if (d && d.code === 'PLAYER_SESSION_INVALID') {
              resetMultiplayerIdentity();
              return;
            }
            if (d && typeof d.playerToken === 'string') mpPlayerToken = d.playerToken;
            if (d && Array.isArray(d.players)) {
              remotePlayers = d.players.filter(function(p) { return p.id !== mpId; });
            }
          }).catch(function() {}).finally(function() { directSyncInFlight = false; });
        };
        const syncTimer = setInterval(sync, 500);
        window.addEventListener('pagehide', function() { clearInterval(syncTimer); }, { once: true });
      }

      let lastFrame = null;
      function loop(timestamp) {
        const delta = lastFrame === null ? 1 : Math.min(3, Math.max(0, (timestamp - lastFrame) / (1000 / 60)));
        lastFrame = timestamp;
        ctx.fillStyle = bgFill(game.background);
        ctx.fillRect(0, 0, game.width, game.height);
        if (playing) {
          if (keys.has('arrowleft') || keys.has('a')) player.x -= player.speed * delta;
          if (keys.has('arrowright') || keys.has('d')) player.x += player.speed * delta;
          if (game.controls === 'flechas-4' || game.controls === 'wasd') {
            if (keys.has('arrowup') || keys.has('w')) player.y -= player.speed * delta;
            if (keys.has('arrowdown') || keys.has('s')) player.y += player.speed * delta;
          }
          player.x = Math.max(player.size, Math.min(game.width - player.size, player.x));
          player.y = Math.max(player.size, Math.min(game.height - player.size, player.y));
          for (let i = 0; i < entities.length; i++) {
            const ent = entities[i];
            if (ent.behavior === 'bounce' || ent.behavior === 'random') {
              if (ent.behavior === 'random') { ent.directionTime -= delta; if (ent.directionTime <= 0) { const a = Math.random() * Math.PI * 2; ent.vx = Math.cos(a) * ent.speed; ent.vy = Math.sin(a) * ent.speed; ent.directionTime = 30 + Math.random() * 90; } }
              ent.x += ent.vx * delta; ent.y += ent.vy * delta;
              if (ent.x < ent.size || ent.x > game.width - ent.size) ent.vx *= -1;
              if (ent.y < ent.size || ent.y > game.height - ent.size) ent.vy *= -1;
            } else if (ent.behavior === 'chase') {
              const dx = player.x - ent.x, dy = player.y - ent.y, d = Math.hypot(dx, dy) || 1;
              ent.x += (dx / d) * ent.speed * 0.65 * delta; ent.y += (dy / d) * ent.speed * 0.65 * delta;
            } else if (ent.behavior === 'fall') {
              ent.y += ent.speed * delta;
              if (ent.y > game.height + ent.size) {
                ent.y = -ent.size;
                ent.x = 24 + Math.random() * (game.width - 48);
              }
            }
            if (Math.hypot(player.x - ent.x, player.y - ent.y) < player.size + ent.size * 0.85) {
              const rules = (game.rules || []).filter(function(r) {
                return String(r.targetName || '').toLowerCase() === String(ent.name || '').toLowerCase();
              });
              if (rules.length > 0) {
                for (const r of rules) {
                  if (r.effect === 'add-score') score += r.amount ?? 10;
                  else if (r.effect === 'sub-score') score = Math.max(0, score - (r.amount ?? 5));
                  else if (r.effect === 'sub-life') lives = Math.max(0, lives - (r.amount ?? 1));
                  else if (r.effect === 'add-life') lives += r.amount ?? 1;
                  else if (r.effect === 'message' && r.message) banner = r.message;
                }
              } else if (ent.role === 'target') {
                score += 10;
              } else {
                lives = Math.max(0, lives - 1);
              }
              const spec = game.entities.find(function(s) { return s.name === ent.name; });
              if (spec) entities[i] = spawn(spec, false);
              if (score >= game.winScore || lives <= 0) playing = false;
            }
          }
        }
        for (const ent of entities) drawShape(ent.shape, ent.x, ent.y, ent.size, ent.color);
        for (const rp of remotePlayers) {
          drawShape(rp.shape || player.shape, rp.x, rp.y, player.size, rp.color || '#22c55e');
          ctx.fillStyle = game.background === 'claro' ? '#0f172a' : '#f8fafc';
          ctx.font = '11px monospace';
          ctx.textAlign = 'center';
          ctx.fillText(rp.name + ' (' + rp.score + ')', rp.x, rp.y - player.size - 6);
        }
        drawShape(player.shape, player.x, player.y, player.size, player.color);
        info.textContent = 'Puntos: ' + score + '/' + game.winScore + ' · Vidas: ' + lives + (isMp ? (multiplayerAccessDenied ? ' · Conexión externa no autorizada' : ' · En red: ' + (1 + remotePlayers.length)) : '') + (banner ? ' · ' + banner : '') + (playing ? '' : (score >= game.winScore ? ' · ¡Has ganado!' : ' · Fin de partida'));
        requestAnimationFrame(loop);
      }
      requestAnimationFrame(loop);
    }

    if (!DATA.artifacts.length) renderConsole(DATA.output);
    for (const artifact of DATA.artifacts) {
      if (artifact.kind === 'web') renderWeb(artifact);
      else if (artifact.kind === 'game') renderGame(artifact);
      else if (artifact.kind === 'chart') renderChart(artifact);
    }
  </script>
</body>
</html>
`
}

type DesktopRuntimePayload = {
  program: Program
  sourceMap: Array<{ file: string | null; line: number }>
  dataMarker: string
}

async function copyDesktopRuntime(outDir: string): Promise<string[]> {
  const modules = ['runtime.js', 'jit.js', 'formatting.js', 'shared.js', 'text.js', 'errors.js']
  const sourceDirectory = path.dirname(fileURLToPath(import.meta.url))
  const runtimeDirectory = path.join(outDir, 'isma-runtime')
  await mkdir(runtimeDirectory, { recursive: true })
  const files = modules.map((name) => path.join(runtimeDirectory, name))
  await Promise.all(modules.map((name, index) =>
    copyFile(path.join(sourceDirectory, name), files[index]),
  ))
  const manifest = path.join(runtimeDirectory, 'package.json')
  await writeFile(manifest, '{"type":"module"}\n', 'utf8')
  return [...files, manifest]
}

function buildDesktopNodeEntry(
  mode: 'ui' | 'console',
  appName: string,
  exportedJs: string,
  html: string,
  runtimePayload?: DesktopRuntimePayload,
): string {
  if (mode === 'console') {
    return [
      '#!/usr/bin/env node',
      `'use strict';`,
      `// aplicación nativa de escritorio compilada con IsmaCode 1.0.0 (${appName})`,
      exportedJs,
      '',
    ].join('\n')
  }
  if (!runtimePayload) throw new Error('Falta el programa de ejecución del bundle de escritorio.')

  const encodedHtml = Buffer.from(html, 'utf8').toString('base64')
  const encodedProgram = Buffer.from(JSON.stringify(runtimePayload.program), 'utf8').toString('base64')
  const encodedSourceMap = Buffer.from(JSON.stringify(runtimePayload.sourceMap), 'utf8').toString('base64')
  return `#!/usr/bin/env node
'use strict';
// aplicación nativa compilada con IsmaCode 1.0.0 para PC y Termux (${appName})
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const headless = process.argv.includes('--sin-ventana') || process.argv.includes('--sin-navegador');
const portIndex = process.argv.indexOf('--puerto');
const rawPort = portIndex >= 0 ? process.argv[portIndex + 1] : undefined;
if (portIndex >= 0 && (typeof rawPort !== 'string' || !/^\\d+$/.test(rawPort) || !Number.isSafeInteger(Number(rawPort)) || Number(rawPort) > 65535)) {
  console.error('El puerto debe ser un entero entre 0 y 65535.');
  process.exit(1);
}
const requestedPort = portIndex >= 0 ? Number(rawPort) : 0;
const hostIndex = process.argv.indexOf('--host');
const listenHost = hostIndex >= 0 && process.argv[hostIndex + 1] ? process.argv[hostIndex + 1] : '127.0.0.1';

function applicationDirectory() {
  try { if (require('node:sea').isSea()) return path.dirname(process.execPath); } catch {}
  return __dirname;
}

async function startDesktopApplication() {
  const runtimePath = path.join(applicationDirectory(), 'isma-runtime', 'runtime.js');
  const { executeProgram } = await import(pathToFileURL(runtimePath).href);
  const program = JSON.parse(Buffer.from(${JSON.stringify(encodedProgram)}, 'base64').toString('utf8'));
  const sourceMap = JSON.parse(Buffer.from(${JSON.stringify(encodedSourceMap)}, 'base64').toString('utf8'));
  function formatProgramError(error) {
    const line = error && Number.isSafeInteger(error.line) ? error.line : 0;
    const location = line > 0 ? sourceMap[line - 1] : undefined;
    const message = error instanceof Error ? error.message : String(error);
    const hint = error && typeof error.hint === 'string' ? error.hint : '';
    if (!location) return message + (hint ? String.fromCharCode(10) + 'Sugerencia: ' + hint : '');
    const prefix = location.file
      ? 'En ' + location.file + ', línea ' + location.line + ': '
      : 'En la línea ' + location.line + ': ';
    return prefix + message + (hint ? String.fromCharCode(10) + 'Sugerencia: ' + hint : '');
  }
  let execution;
  try { execution = executeProgram(program, { maxTimeMs: 2000 }); }
  catch (error) { throw new Error(formatProgramError(error)); }

  const htmlTemplate = Buffer.from(${JSON.stringify(encodedHtml)}, 'base64').toString('utf8');
  const data = { title: ${JSON.stringify(appName)}, output: execution.output, artifacts: execution.artifacts };
  const dataJson = Array.from(JSON.stringify(data), function (character) {
    const code = character.charCodeAt(0);
    return character === '<' || character === '>' || character === '&' || code === 0x2028 || code === 0x2029
      ? String.fromCharCode(92) + 'u' + code.toString(16).padStart(4, '0')
      : character;
  }).join('');
  const dataLine = 'const DATA = ' + dataJson + ';';
  const dataMarker = ${JSON.stringify(runtimePayload.dataMarker)};
  if (!htmlTemplate.includes(dataMarker)) throw new Error('No se pudo preparar la vista de la aplicación.');
  const HTML = htmlTemplate.replace(dataMarker, dataLine);
  const crypto = require('node:crypto');
  const csrfToken = crypto.randomBytes(32).toString('hex');

function isTermux() {
  return process.platform === 'android'
    || Boolean(process.env.TERMUX_VERSION)
    || Boolean(process.env.PREFIX && process.env.PREFIX.includes('com.termux'));
}

function openDesktopWindow(url) {
  let parsedUrl;
  try { parsedUrl = new URL(url); } catch { return; }
  if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) return;
  const platform = process.platform;
  const candidates = isTermux()
    ? [
        ['termux-open-url', [url]],
        ['termux-open', [url]],
        ['am', ['start', '-a', 'android.intent.action.VIEW', '-d', url]],
        ['xdg-open', [url]],
      ]
    : platform === 'darwin'
      ? [['open', ['-a', 'Google Chrome', '--args', '--app=' + url]], ['open', [url]]]
      : platform === 'win32'
        ? [['rundll32.exe', ['url.dll,FileProtocolHandler', url]]]
        : [['google-chrome', ['--app=' + url]], ['chromium', ['--app=' + url]], ['xdg-open', [url]]];

  function tryCandidate(index) {
    if (index >= candidates.length) return;
    const [cmd, args] = candidates[index];
    try {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
      child.on('error', () => tryCandidate(index + 1));
      child.unref();
    } catch {
      tryCandidate(index + 1);
    }
  }

  tryCandidate(0);
}

const multiplayerRooms = new Map();
const ROOM_TTL_MS = 12000;
const MAX_ROOMS = 200;
const MAX_BODY_BYTES = 16384;
const MULTIPLAYER_SHAPES = new Set(['nave','estrella','roca','moneda','circulo','cuadrado','corazon','fantasma']);
function jsonResponse(req, res, status, payload, extraHeaders) {
  const body = JSON.stringify(payload);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }, extraHeaders || {}));
  res.end(req.method === 'HEAD' ? undefined : body);
}
function matchesPlayerToken(expected, submitted) {
  if (typeof expected !== 'string' || typeof submitted !== 'string' || !/^[a-f0-9]{64}$/.test(submitted)) return false;
  const expectedBytes = Buffer.from(expected, 'hex');
  const submittedBytes = Buffer.from(submitted, 'hex');
  return expectedBytes.length === submittedBytes.length && crypto.timingSafeEqual(expectedBytes, submittedBytes);
}
function sanitizeRoomId(raw) {
  if (typeof raw !== 'string') return '';
  const room = raw.trim().normalize('NFC').toLocaleLowerCase('es');
  return room.length <= 32 && /^[\\p{L}\\p{N}_ -]+$/u.test(room) ? room : '';
}
function pruneRooms(now) {
  for (const [roomId, room] of multiplayerRooms) {
    for (const [playerId, player] of room.players) {
      if (now - player.updatedAt > ROOM_TTL_MS) {
        room.players.delete(playerId);
        room.playerTokens.delete(playerId);
      }
    }
    if (room.players.size === 0) multiplayerRooms.delete(roomId);
  }
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.setTimeout(5000, () => req.destroy());
    req.on('data', chunk => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) { reject(Object.assign(new Error('La solicitud supera el límite de bytes.'), { status: 413 })); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('El cuerpo JSON no es válido.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
async function handleMultiplayer(req, res, url) {
  if (req.method === 'OPTIONS') { res.writeHead(204, { Allow: 'GET, HEAD, POST, OPTIONS', 'Cache-Control': 'no-store' }); res.end(); return; }
  if (req.method === 'GET' || req.method === 'HEAD') {
    const now = Date.now();
    pruneRooms(now);
    const requested = url.searchParams.get('sala') || url.searchParams.get('room');
    if (requested && !sanitizeRoomId(requested)) { jsonResponse(req, res, 400, { error: 'La sala no es válida.' }); return; }
    if (!requested) {
      jsonResponse(req, res, 200, { activeRooms: Array.from(multiplayerRooms.values()).map(room => ({ room: room.room, players: room.players.size, maxPlayers: room.maxPlayers })) });
      return;
    }
    const roomId = sanitizeRoomId(requested);
    const room = multiplayerRooms.get(roomId);
    jsonResponse(req, res, 200, { room: roomId, maxPlayers: room ? room.maxPlayers : 4, players: room ? Array.from(room.players.values()) : [], serverTime: now });
    return;
  }
  if (req.method !== 'POST') { jsonResponse(req, res, 405, { error: 'Método no permitido.' }, { Allow: 'GET, HEAD, POST, OPTIONS' }); return; }
  if (!/^application\\/json(?:\\s*;|\\s*$)/i.test(req.headers['content-type'] || '')) { req.resume(); jsonResponse(req, res, 415, { error: 'Se requiere Content-Type application/json.' }); return; }
  let validOrigin = false;
  try {
    const origin = req.headers.origin;
    const originUrl = new URL(origin);
    const requestUrl = new URL('http://' + (req.headers.host || ''));
    validOrigin = typeof origin === 'string' && originUrl.origin === origin && originUrl.origin === requestUrl.origin;
  } catch {}
  if (!validOrigin || req.headers['x-isma-csrf'] !== csrfToken) {
    jsonResponse(req, res, 403, { error: 'Origen o token CSRF no válido.' });
    return;
  }
  try {
    const payload = await readJsonBody(req);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) { jsonResponse(req, res, 400, { error: 'La solicitud multijugador debe ser un objeto JSON.' }); return; }
    const roomId = sanitizeRoomId(payload.room || payload.sala);
    const playerId = typeof payload.playerId === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(payload.playerId) ? payload.playerId : '';
    if (!roomId || !playerId) { jsonResponse(req, res, 400, { error: 'Se requiere una sala y un identificador de jugador válidos.' }); return; }
    const now = Date.now();
    pruneRooms(now);
    if (payload.action === 'leave') {
      const room = multiplayerRooms.get(roomId);
      if (!matchesPlayerToken(room && room.playerTokens.get(playerId), payload.playerToken)) {
        jsonResponse(req, res, 403, { code: 'PLAYER_SESSION_INVALID', error: 'La sesión del jugador no es válida.' });
        return;
      }
      room.players.delete(playerId);
      room.playerTokens.delete(playerId);
      if (!room.players.size) multiplayerRooms.delete(roomId);
      jsonResponse(req, res, 200, { ok: true, room: roomId });
      return;
    }
    if (payload.maxPlayers !== undefined && (!Number.isSafeInteger(payload.maxPlayers) || payload.maxPlayers < 2 || payload.maxPlayers > 8)) {
      jsonResponse(req, res, 400, { error: 'maxPlayers debe ser un entero entre 2 y 8.' });
      return;
    }
    let room = multiplayerRooms.get(roomId);
    if (!room && payload.playerToken !== undefined) {
      jsonResponse(req, res, 403, { code: 'PLAYER_SESSION_INVALID', error: 'La sesión del jugador no es válida.' });
      return;
    }
    if (!room) {
      if (multiplayerRooms.size >= MAX_ROOMS) {
        jsonResponse(req, res, 503, { error: 'El servidor alcanzó el límite de salas activas; inténtalo más tarde.' }, { 'Retry-After': String(Math.ceil(ROOM_TTL_MS / 1000)) });
        return;
      }
      room = { room: roomId, maxPlayers: payload.maxPlayers === undefined ? 4 : payload.maxPlayers, players: new Map(), playerTokens: new Map() };
      multiplayerRooms.set(roomId, room);
    }
    const isExistingPlayer = room.players.has(playerId);
    const existingToken = room.playerTokens.get(playerId);
    if (isExistingPlayer
      ? !matchesPlayerToken(existingToken, payload.playerToken)
      : payload.playerToken !== undefined) {
      jsonResponse(req, res, 403, { code: 'PLAYER_SESSION_INVALID', error: 'La sesión del jugador no es válida.' });
      return;
    }
    if (!isExistingPlayer && room.players.size >= room.maxPlayers) { jsonResponse(req, res, 409, { error: 'La sala está llena.' }); return; }
    const playerToken = existingToken || crypto.randomBytes(32).toString('hex');
    if (!existingToken) room.playerTokens.set(playerId, playerToken);
    const clamp = (value, min, max, fallback) => Math.min(max, Math.max(min, typeof value === 'number' && Number.isFinite(value) ? value : fallback));
    const color = typeof payload.color === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(payload.color.trim()) ? payload.color.trim() : '#22c55e';
    room.players.set(playerId, {
      id: playerId,
      name: typeof payload.name === 'string' ? payload.name.trim().slice(0, 24) || 'Jugador' : 'Jugador',
      x: clamp(payload.x, 0, 1000, 300), y: clamp(payload.y, 0, 800, 260),
      score: clamp(payload.score, 0, 1000000, 0), lives: clamp(payload.lives, 0, 50, 3),
      color, shape: typeof payload.shape === 'string' && MULTIPLAYER_SHAPES.has(payload.shape.trim()) ? payload.shape.trim() : 'nave', updatedAt: now,
    });
    jsonResponse(req, res, 200, { room: roomId, maxPlayers: room.maxPlayers, players: Array.from(room.players.values()), playerToken, serverTime: now });
  } catch (error) {
    const status = error && Number.isInteger(error.status) ? error.status : 400;
    jsonResponse(req, res, status, { error: error && error.message ? error.message : 'No se pudo procesar la solicitud.' });
  }
}
function allowedHost(req) {
  try {
    const raw = req.headers.host || '';
    const authority = new URL('http://' + raw);
    const serverAddress = server.address();
    const actualPort = typeof serverAddress === 'object' && serverAddress ? serverAddress.port : requestedPort;
    if (authority.host.toLowerCase() !== raw.toLowerCase() || Number(authority.port || 80) !== actualPort) return false;
    const received = authority.hostname.replace(/^\\[|\\]$/g, '').toLowerCase();
    const configured = listenHost.replace(/^\\[|\\]$/g, '').toLowerCase();
    const loopback = new Set(['localhost', '127.0.0.1', '::1']);
    if (configured === '0.0.0.0' || configured === '::') return loopback.has(received) || /^[0-9.]+$/.test(received) || /^[0-9a-f:]+$/i.test(received);
    if (loopback.has(configured)) return loopback.has(received);
    return received === configured;
  } catch { return false; }
}
const server = http.createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (!allowedHost(req)) { jsonResponse(req, res, 403, { error: 'Host no permitido.' }); return; }
  let url;
  try { url = new URL(req.url || '/', 'http://localhost'); }
  catch { jsonResponse(req, res, 400, { error: 'URL no válida.' }); return; }
  if (url.pathname === '/api/multiplayer') { void handleMultiplayer(req, res, url); return; }
  if (url.pathname !== '/' && url.pathname !== '/index.html') { jsonResponse(req, res, 404, { error: 'Ruta no disponible en la aplicación compilada.' }); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD') { jsonResponse(req, res, 405, { error: 'Método no permitido.' }, { Allow: 'GET, HEAD' }); return; }
  const nonce = require('node:crypto').randomBytes(16).toString('hex');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self' http: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  const html = HTML
    .replace('content="__ISMA_CSRF_TOKEN__"', 'content="' + csrfToken + '"')
    .replace('<script>', '<script nonce="' + nonce + '">');
  res.end(req.method === 'HEAD' ? undefined : html);
});
server.on('error', (error) => {
  process.stderr.write('No se pudo iniciar la aplicación: ' + error.message + '\\n');
  process.exitCode = 1;
});

server.listen(requestedPort, listenHost, () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : requestedPort;
  const displayHost = listenHost === '0.0.0.0' || listenHost === '::' ? '127.0.0.1' : listenHost;
  const url = 'http://' + (displayHost.includes(':') ? '[' + displayHost + ']' : displayHost) + ':' + port;
  process.stdout.write('Aplicación lista en ' + url + '\\n');
  if (!headless) openDesktopWindow(url);
});
}

startDesktopApplication().catch((error) => {
  const message = error && error.message ? error.message : String(error);
  process.stderr.write('No se pudo iniciar la aplicación: ' + message + String.fromCharCode(10));
  process.exitCode = 1;
});
`
}

const UI_INSTRUCTION_KINDS = new Set(['web-create', 'web-add', 'game-create', 'chart-create'])

/** mira las instrucciones alcanzables sin ejecutar el programa. */
export function detectDesktopMode(program: Program): 'ui' | 'console' {
  const functions = new Map(program.functions.map((definition) => [definition.name, definition]))
  const visited = new Set<string>()
  const pending = new Set<string>()
  let createsUi = false

  const scan = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const child of value) scan(child)
      return
    }
    const node = value as Record<string, unknown>
    if (typeof node.kind === 'string' && UI_INSTRUCTION_KINDS.has(node.kind)) createsUi = true
    if (node.kind === 'call' && typeof node.name === 'string') pending.add(node.name)
    for (const child of Object.values(node)) scan(child)
  }

  scan(program.instructions)
  while (pending.size > 0 && !createsUi) {
    const name = pending.values().next().value as string
    pending.delete(name)
    if (visited.has(name)) continue
    visited.add(name)
    const definition = functions.get(name)
    if (definition) scan(definition.body)
  }
  return createsUi ? 'ui' : 'console'
}

export async function compileDesktopBundle(
  filePath: string,
  options: DesktopBuildOptions = {},
): Promise<DesktopBuildResult> {
  const resolvedFile = path.resolve(filePath)
  if (path.extname(resolvedFile).toLocaleLowerCase('es') !== '.ic') {
    throw new IsmaError(
      'Solo se pueden compilar programas IsmaCode terminados en ".ic".',
    )
  }

  const target: DesktopTarget = options.target ?? 'escritorio'
  const fileBaseName = path.basename(resolvedFile, path.extname(resolvedFile))
  const safeBaseName = fileBaseName.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/g, '') || 'aplicacion'
  const appName = validateProjectName(options.appName ?? safeBaseName)
  let outDir = options.outDir
    ? path.resolve(options.outDir)
    : path.join(path.dirname(resolvedFile), 'dist-escritorio', appName)

  const loaded = await loadProgramFileWithMap(resolvedFile)
  let parsed: Program
  try {
    parsed = parseProgram(loaded.source)
  } catch (error) {
    throw mapProgramSourceError(error, loaded, resolvedFile)
  }
  // clasificamos por el ast; compilar no ejecuta el programa.
  // en modo ui incluimos el intérprete para que la app corra el programa al abrirse.
  const mode = detectDesktopMode(parsed)
  let exportedJs = ''
  if (mode === 'console') {
    try { exportedJs = exportProgramToJavaScript(parsed) }
    catch (error) { throw mapProgramSourceError(error, loaded, resolvedFile) }
  }

  const placeholder = mode === 'ui'
    ? `Inicia ${appName} para ejecutar el programa.`
    : `Ejecuta ${appName} para ver la salida del programa.`
  const placeholderData = { title: appName, output: [placeholder], artifacts: [] }
  const dataMarker = `const DATA = ${safeJsonForScript(placeholderData)};`
  const html = buildStandaloneDesktopHtml({
    title: appName,
    source: '',
    output: [placeholder],
    artifacts: [],
    exportedJs: '',
  })
  const sourceMap = loaded.sourceMap.map(({ file, line }) => {
    if (!file.startsWith('paquete ') && path.resolve(file) === resolvedFile)
      return { file: null, line }
    const displayFile = file.startsWith('paquete ')
      ? file
      : path.relative(path.dirname(resolvedFile), file).split(path.sep).join('/')
    return { file: displayFile || path.basename(file), line }
  })
  const runtimePayload: DesktopRuntimePayload | undefined = mode === 'ui'
    ? { program: parsed, sourceMap, dataMarker }
    : undefined
  const entrySource = buildDesktopNodeEntry(mode, appName, exportedJs, html, runtimePayload)

  await mkdir(outDir, { recursive: true })
  const runtimeFiles = mode === 'ui' ? await copyDesktopRuntime(outDir) : []

  const htmlPath = path.join(outDir, 'index.html')
  const entryPath = path.join(outDir, 'app.cjs')
  const seaConfigPath = path.join(outDir, 'sea-config.json')
  const seaBlobPath = path.join(outDir, `${appName}.blob`)
  const nativeBinaryPath = path.join(outDir, appName)
  const manifestPath = path.join(outDir, 'isma-desktop.json')
  const shLauncherPath = path.join(outDir, `${appName}.sh`)
  const termuxLauncherPath = path.join(outDir, `termux-${appName}.sh`)
  const cmdLauncherPath = path.join(outDir, `${appName}.cmd`)

  const seaConfig = {
    main: entryPath,
    output: seaBlobPath,
    useSnapshot: false,
    useCodeCache: true,
  }

  const desktopManifest = {
    name: appName,
    version: '1.0.0',
    compiler: 'IsmaCode 1.0.0',
    target,
    mode,
    entry: 'app.cjs',
    html: 'index.html',
    seaConfig: 'sea-config.json',
    runtimeDirectory: mode === 'ui' ? 'isma-runtime' : undefined,
    termuxLauncher: `termux-${appName}.sh`,
    termuxCommands: [`bash termux-${appName}.sh`, `node app.cjs`],
    nativeBuildCommands: [
      `node --experimental-sea-config ${quoteShellArgument(seaConfigPath)}`,
      `cp "$(command -v node)" ${quoteShellArgument(nativeBinaryPath)}`,
      `npx postject ${quoteShellArgument(nativeBinaryPath)} NODE_SEA_BLOB ${quoteShellArgument(seaBlobPath)} --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`,
    ],
  }

  const defaultShebang = resolveShellShebang({
    isTermux: target === 'termux' || isTermuxEnvironment(),
  })
  const termuxShebang = resolveShellShebang({ isTermux: true })
  const shLauncher = `${defaultShebang}\nset -euo pipefail\nDIR="$(cd "$(dirname "$0")" && pwd)"\nexec node "$DIR/app.cjs" "$@"\n`
  const termuxLauncher = `${termuxShebang}\nset -euo pipefail\nDIR="$(cd "$(dirname "$0")" && pwd)"\nexec node "$DIR/app.cjs" "$@"\n`
  const cmdLauncher = `@echo off\r\nnode "%~dp0app.cjs" %*\r\n`

  await Promise.all([
    writeFile(htmlPath, html, 'utf8'),
    writeFile(entryPath, entrySource, 'utf8'),
    writeFile(seaConfigPath, `${JSON.stringify(seaConfig, null, 2)}\n`, 'utf8'),
    writeFile(
      manifestPath,
      `${JSON.stringify(desktopManifest, null, 2)}\n`,
      'utf8',
    ),
    writeFile(shLauncherPath, shLauncher, 'utf8'),
    writeFile(termuxLauncherPath, termuxLauncher, 'utf8'),
    writeFile(cmdLauncherPath, cmdLauncher, 'utf8'),
  ])

  await chmod(entryPath, 0o755).catch(() => {})
  await chmod(shLauncherPath, 0o755).catch(() => {})
  await chmod(termuxLauncherPath, 0o755).catch(() => {})
  fixTermuxShebang(entryPath)

  return {
    appName,
    outDir,
    target,
    mode,
    files: [
      entryPath,
      htmlPath,
      seaConfigPath,
      manifestPath,
      shLauncherPath,
      termuxLauncherPath,
      cmdLauncherPath,
      ...runtimeFiles,
    ],
    seaConfigPath,
    htmlPath,
    entryPath,
    termuxLauncherPath,
  }
}
