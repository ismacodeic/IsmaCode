import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { IsmaError } from './errors.js'
import { exportProgramToJavaScript } from './exporter.js'
import { loadProgramFile } from './modules.js'
import { parseProgram } from './parser.js'
import { validateProjectName } from './project.js'
import { executeProgram } from './runtime.js'
import {
  fixTermuxShebang,
  isTermuxEnvironment,
  resolveShellShebang,
} from './termux.js'
import type { IsmaArtifact } from './types.js'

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

// empaquetador para pc y termux. genera un html autocontenido + lanzador .sh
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
    artifact: latestArtifact,
  })

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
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
    .bar-track { flex: 1; height: 14px; background: #1e293b; border-radius: 999px; overflow: hidden; }
    .bar-fill { height: 100%; background: var(--accent); border-radius: 999px; }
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
      if (page.accent) document.documentElement.style.setProperty('--accent', page.accent);
      if (page.theme === 'claro') {
        document.documentElement.style.setProperty('--bg', '#f8fafc');
        document.documentElement.style.setProperty('--card', '#ffffff');
        document.documentElement.style.setProperty('--border', '#e2e8f0');
        document.documentElement.style.setProperty('--text', '#0f172a');
      }
      function interp(text) {
        return String(text).replace(/\\{([^{}]+)\\}/g, function(_, key) {
          const k = key.trim().toLowerCase();
          return Object.prototype.hasOwnProperty.call(state, k) ? String(state[k]) : '{' + key + '}';
        });
      }
      let bannerText = '';
      function draw() {
        panel.innerHTML = '';
        for (const el of page.elements || []) {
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
            panel.appendChild(box);
          } else if (el.kind === 'button') {
            const btn = document.createElement('button');
            btn.className = 'btn';
            btn.style.marginRight = '8px';
            btn.style.marginBottom = '8px';
            btn.textContent = interp(el.label);
            btn.onclick = function() {
              const a = el.action;
              if (a.kind === 'mutate') {
                const cur = Number(state[a.target] || 0);
                if (a.mode === 'add') state[a.target] = cur + Number(a.value);
                else if (a.mode === 'sub') state[a.target] = cur - Number(a.value);
                else state[a.target] = a.value;
              } else if (a.kind === 'message') {
                bannerText = interp(a.text);
              } else if (a.kind === 'counter') {
                state._clics = Number(state._clics || 0) + 1;
                bannerText = a.label + ': ' + state._clics;
              }
              draw();
            };
            panel.appendChild(btn);
          }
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
      const maxVal = Math.max(1, ...(chart.items || []).map(function(i) { return Number(i.value) || 0; }));
      for (const item of chart.items || []) {
        const row = document.createElement('div');
        row.className = 'bar-row';
        const lbl = document.createElement('span');
        lbl.style.width = '110px';
        lbl.textContent = item.label;
        const track = document.createElement('div');
        track.className = 'bar-track';
        const fill = document.createElement('div');
        fill.className = 'bar-fill';
        fill.style.width = Math.round((item.value / maxVal) * 100) + '%';
        track.appendChild(fill);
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
      panel.append(hud, canvas, touchPad);
      root.appendChild(panel);
      const ctx = canvas.getContext('2d');
      const keys = new Set();
      window.addEventListener('keydown', function(e) { keys.add(e.key.toLowerCase()); });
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
      const mpId = 'j-' + Math.random().toString(36).slice(2, 8);
      let remotePlayers = [];

      function spawn(spec, initial) {
        const margin = spec.size + 12;
        const x = margin + Math.random() * Math.max(20, game.width - margin * 2);
        const y = spec.behavior === 'fall'
          ? (initial ? -Math.random() * game.height * 0.85 : -spec.size - Math.random() * 40)
          : margin + Math.random() * Math.max(20, game.height - margin * 2);
        const a = Math.random() * Math.PI * 2;
        return Object.assign({}, spec, {
          x, y,
          vx: spec.behavior === 'bounce' ? Math.cos(a) * spec.speed : 0,
          vy: spec.behavior === 'fall' ? spec.speed : (spec.behavior === 'bounce' ? Math.sin(a) * spec.speed : 0)
        });
      }

      function init() {
        player = Object.assign({}, game.player);
        score = 0;
        lives = game.lives;
        playing = true;
        banner = '';
        entities = [];
        for (const spec of game.entities) {
          for (let i = 0; i < spec.count; i++) entities.push(spawn(spec, true));
        }
      }
      resetBtn.onclick = init;
      init();

      if (isMp && /^https?:/.test(location.protocol)) {
        const endpoint = (game.multiplayer && game.multiplayer.serverUrl) || '/api/multiplayer';
        const room = (game.multiplayer && game.multiplayer.room) || 'sala-principal';
        setInterval(function() {
          fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'sync', room, maxPlayers: game.multiplayer.maxPlayers || 4,
              playerId: mpId, name: player.name, x: Math.round(player.x), y: Math.round(player.y),
              score, lives, color: '#22c55e', shape: player.shape
            })
          }).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
            if (d && Array.isArray(d.players)) {
              remotePlayers = d.players.filter(function(p) { return p.id !== mpId; });
            }
          }).catch(function() {});
        }, 500);
      }

      function loop() {
        ctx.fillStyle = bgFill(game.background);
        ctx.fillRect(0, 0, game.width, game.height);
        if (playing) {
          if (keys.has('arrowleft') || keys.has('a')) player.x -= player.speed;
          if (keys.has('arrowright') || keys.has('d')) player.x += player.speed;
          if (game.controls === 'flechas-4' || game.controls === 'wasd') {
            if (keys.has('arrowup') || keys.has('w')) player.y -= player.speed;
            if (keys.has('arrowdown') || keys.has('s')) player.y += player.speed;
          }
          player.x = Math.max(player.size, Math.min(game.width - player.size, player.x));
          player.y = Math.max(player.size, Math.min(game.height - player.size, player.y));
          for (let i = 0; i < entities.length; i++) {
            const ent = entities[i];
            if (ent.behavior === 'bounce') {
              ent.x += ent.vx; ent.y += ent.vy;
              if (ent.x < ent.size || ent.x > game.width - ent.size) ent.vx *= -1;
              if (ent.y < ent.size || ent.y > game.height - ent.size) ent.vy *= -1;
            } else if (ent.behavior === 'chase') {
              const dx = player.x - ent.x, dy = player.y - ent.y, d = Math.hypot(dx, dy) || 1;
              ent.x += (dx / d) * ent.speed * 0.65; ent.y += (dy / d) * ent.speed * 0.65;
            } else if (ent.behavior === 'fall') {
              ent.y += ent.speed;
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
                  if (r.effect === 'add-score') score += r.amount || 10;
                  else if (r.effect === 'sub-score') score = Math.max(0, score - (r.amount || 5));
                  else if (r.effect === 'sub-life') lives = Math.max(0, lives - (r.amount || 1));
                  else if (r.effect === 'add-life') lives += r.amount || 1;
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
          ctx.fillStyle = '#f8fafc';
          ctx.font = '11px monospace';
          ctx.textAlign = 'center';
          ctx.fillText(rp.name + ' (' + rp.score + ')', rp.x, rp.y - player.size - 6);
        }
        drawShape(player.shape, player.x, player.y, player.size, player.color);
        info.textContent = 'Puntos: ' + score + '/' + game.winScore + ' · Vidas: ' + lives + (isMp ? ' · En red: ' + (1 + remotePlayers.length) : '') + (banner ? ' · ' + banner : '') + (playing ? '' : (score >= game.winScore ? ' · ¡Has ganado!' : ' · Fin de partida'));
        requestAnimationFrame(loop);
      }
      requestAnimationFrame(loop);
    }

    if (DATA.artifact && DATA.artifact.kind === 'web') renderWeb(DATA.artifact);
    else if (DATA.artifact && DATA.artifact.kind === 'game') renderGame(DATA.artifact);
    else if (DATA.artifact && DATA.artifact.kind === 'chart') renderChart(DATA.artifact);
    else renderConsole(DATA.output);
  </script>
</body>
</html>
`
}

function buildDesktopNodeEntry(
  mode: 'ui' | 'console',
  appName: string,
  exportedJs: string,
  html: string,
): string {
  if (mode === 'console') {
    return [
      '#!/usr/bin/env node',
      `'use strict';`,
      `// Aplicación nativa de escritorio compilada con IsmaCode 1.0.0 (${appName})`,
      exportedJs,
      '',
    ].join('\n')
  }

  const encodedHtml = Buffer.from(html, 'utf8').toString('base64')
  return `#!/usr/bin/env node
'use strict';
// Aplicación nativa compilada con IsmaCode 1.0.0 para PC y Termux (${appName})
const http = require('node:http');
const { spawn } = require('node:child_process');

const HTML = Buffer.from(${JSON.stringify(encodedHtml)}, 'base64').toString('utf8');
const headless = process.argv.includes('--sin-ventana') || process.argv.includes('--sin-navegador');
const portIndex = process.argv.indexOf('--puerto');
const requestedPort = portIndex >= 0 ? Number(process.argv[portIndex + 1]) || 0 : 0;
const hostIndex = process.argv.indexOf('--host');
const listenHost = hostIndex >= 0 && process.argv[hostIndex + 1] ? process.argv[hostIndex + 1] : '127.0.0.1';

function isTermux() {
  return process.platform === 'android'
    || Boolean(process.env.TERMUX_VERSION)
    || Boolean(process.env.PREFIX && process.env.PREFIX.includes('com.termux'));
}

function openDesktopWindow(url) {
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
        ? [['cmd', ['/c', 'start', '', 'msedge', '--app=' + url]], ['cmd', ['/c', 'start', '', url]]]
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

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(HTML);
});

server.listen(requestedPort, listenHost, () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : requestedPort;
  const displayHost = listenHost === '0.0.0.0' ? '127.0.0.1' : listenHost;
  const url = 'http://' + displayHost + ':' + port;
  process.stdout.write('Aplicación lista en ' + url + '\\n');
  if (!headless) openDesktopWindow(url);
});
`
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
  let rawBaseName =
    options.appName ?? path.basename(resolvedFile, path.extname(resolvedFile))
  const appName = validateProjectName(rawBaseName)
  let outDir = options.outDir
    ? path.resolve(options.outDir)
    : path.join(path.dirname(resolvedFile), 'dist-escritorio', appName)

  let source = await loadProgramFile(resolvedFile)
  let parsed = parseProgram(source)
  const executed = executeProgram(parsed, { maxTimeMs: 2_000 })
  const exportedJs = exportProgramToJavaScript(parsed)
  const mode: 'ui' | 'console' =
    executed.artifacts && executed.artifacts.length > 0 ? 'ui' : 'console'

  const html = buildStandaloneDesktopHtml({
    title: appName,
    source,
    output: executed.output,
    artifacts: executed.artifacts,
    exportedJs,
  })
  const entrySource = buildDesktopNodeEntry(mode, appName, exportedJs, html)

  await mkdir(outDir, { recursive: true })

  const htmlPath = path.join(outDir, 'index.html')
  const entryPath = path.join(outDir, 'app.cjs')
  const seaConfigPath = path.join(outDir, 'sea-config.json')
  const manifestPath = path.join(outDir, 'isma-desktop.json')
  const shLauncherPath = path.join(outDir, `${appName}.sh`)
  const termuxLauncherPath = path.join(outDir, `termux-${appName}.sh`)
  const cmdLauncherPath = path.join(outDir, `${appName}.cmd`)

  const seaConfig = {
    main: 'app.cjs',
    output: `${appName}.blob`,
    disableExperimentalSEAWarning: true,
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
    termuxLauncher: `termux-${appName}.sh`,
    termuxCommands: [`bash termux-${appName}.sh`, `node app.cjs`],
    nativeBuildCommands: [
      `node --experimental-sea-config sea-config.json`,
      `cp "$(command -v node)" ${appName}`,
      `npx postject ${appName} NODE_SEA_BLOB ${appName}.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`,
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
    ],
    seaConfigPath,
    htmlPath,
    entryPath,
    termuxLauncherPath,
  }
}
