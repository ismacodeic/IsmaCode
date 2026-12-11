import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { compileDesktopBundle } from '../src/ismacode/desktop.js'
import { startStudioServer } from '../src/ismacode/studio-server.js'
import {
  detectRuntimeEnvironment,
  diagnoseEnvironment,
  getBrowserOpenCandidates,
  getLocalNetworkUrls,
  isTermuxEnvironment,
  resolveShellShebang,
} from '../src/ismacode/termux.js'

test('detecta correctamente entornos Termux y genera candidatos de apertura Android', () => {
  const fakeTermuxEnv = {
    TERMUX_VERSION: '0.118.1',
    PREFIX: '/data/data/com.termux/files/usr',
    PATH: '/data/data/com.termux/files/usr/bin',
  }
  assert.equal(isTermuxEnvironment(fakeTermuxEnv, 'android'), true)
  assert.equal(isTermuxEnvironment({}, 'linux'), false)

  const envInfo = detectRuntimeEnvironment(fakeTermuxEnv, 'android')
  assert.equal(envInfo.isTermux, true)
  assert.equal(envInfo.prefix, '/data/data/com.termux/files/usr')
  assert.equal(envInfo.binDir, '/data/data/com.termux/files/usr/bin')

  const candidates = getBrowserOpenCandidates('http://127.0.0.1:3000', {
    isTermux: true,
  })
  assert.equal(candidates[0][0], 'termux-open-url')
  assert.equal(candidates[1][0], 'termux-open')
  assert.equal(candidates[2][0], 'am')

  assert.equal(
    resolveShellShebang({ isTermux: true, env: fakeTermuxEnv }),
    '#!/data/data/com.termux/files/usr/bin/bash',
  )
  assert.equal(resolveShellShebang({ isTermux: false }), '#!/usr/bin/env bash')

  const diagnosis = diagnoseEnvironment(fakeTermuxEnv, 'android')
  assert.ok(
    diagnosis.checks.some((c) => c.name === 'Prefijo Termux ($PREFIX)' && c.ok),
  )
  assert.ok(diagnosis.recommendations.some((r) => r.includes('isma estudio')))
})

test('compila un juego 2D con objetivo termux incluyendo lanzador Termux, termux-open-url y controles táctiles', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ismacode-termux-build-'))
  const gameFile = path.join(root, 'nave.ic')
  const outDir = path.join(root, 'paquete-termux')

  await writeFile(
    gameFile,
    [
      'Crea un juego llamado "Nave Termux" de 500 por 320 con fondo noche',
      '  Pon al jugador "Piloto" en 250, 260 con forma nave, color cyan y velocidad 6',
      '  Pon 2 objetivos "Estrella" que caigan desde arriba',
      '  Controla al jugador con las flechas en 4 direcciones',
      'Fin',
    ].join('\n'),
    'utf8',
  )

  const built = await compileDesktopBundle(gameFile, {
    outDir,
    target: 'termux',
  })
  assert.equal(built.target, 'termux')
  assert.equal(built.mode, 'ui')
  assert.ok(built.termuxLauncherPath.endsWith('termux-nave.sh'))

  const termuxLauncher = await readFile(built.termuxLauncherPath, 'utf8')
  assert.match(
    termuxLauncher,
    /^#!\/data\/data\/com\.termux\/files\/usr\/bin\/bash/,
  )

  const entrySource = await readFile(built.entryPath, 'utf8')
  assert.match(entrySource, /termux-open-url/)
  assert.match(entrySource, /android\.intent\.action\.VIEW/)

  const html = await readFile(built.htmlPath, 'utf8')
  assert.match(html, /touch-pad/)
  assert.match(html, /pointerdown/)
})

test('el servidor local de IsmaCode Estudio funciona sin Next.js (run, registro y multijugador)', async () => {
  const studio = await startStudioServer({ host: '127.0.0.1', port: 0 })
  try {
    const homeRes = await fetch(studio.url)
    assert.equal(homeRes.status, 200)
    const homeHtml = await homeRes.text()
    assert.match(homeHtml, /IsmaCode Estudio/)

    const runRes = await fetch(`${studio.url}/api/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'Dime "Hola Termux"',
        includeExport: true,
      }),
    })
    assert.equal(runRes.status, 200)
    const runData = (await runRes.json()) as {
      output: string[]
      exportedJs: string
    }
    assert.deepEqual(runData.output, ['Hola Termux'])
    assert.match(runData.exportedJs, /Hola Termux/)

    const regRes = await fetch(`${studio.url}/api/registry?q=matematicas`)
    assert.equal(regRes.status, 200)
    const regData = (await regRes.json()) as {
      packages: Array<{ name: string }>
    }
    assert.ok(regData.packages.some((p) => p.name === 'matematicas'))

    const mpPost = await fetch(`${studio.url}/api/multiplayer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        room: 'termux-sala',
        playerId: 'p1',
        name: 'Isma',
        x: 120,
        y: 200,
        score: 30,
      }),
    })
    assert.equal(mpPost.status, 200)
    const mpGet = await fetch(`${studio.url}/api/multiplayer?sala=termux-sala`)
    assert.equal(mpGet.status, 200)
    const mpData = (await mpGet.json()) as {
      players: Array<{ id: string; name: string }>
    }
    assert.equal(mpData.players.length, 1)
    assert.equal(mpData.players[0].name, 'Isma')
  } finally {
    await studio.close()
  }
})

test('la CLI soporta isma entorno y isma compilar --objetivo termux', async () => {
  const cli = path.resolve('dist/src/cli.js')
  const envResult = spawnSync(process.execPath, [cli, 'entorno'], {
    encoding: 'utf8',
  })
  assert.equal(envResult.status, 0, envResult.stderr)
  assert.match(envResult.stdout, /Diagnóstico de entorno/)

  const root = await mkdtemp(path.join(os.tmpdir(), 'ismacode-cli-termux-'))
  const file = path.join(root, 'hola.ic')
  const outDir = path.join(root, 'salida')
  await writeFile(file, 'Dime "Listo en Termux"\n', 'utf8')

  const compileResult = spawnSync(
    process.execPath,
    [cli, 'compilar', file, '--objetivo', 'termux', '--salida', outDir],
    { encoding: 'utf8' },
  )
  assert.equal(compileResult.status, 0, compileResult.stderr)
  assert.match(compileResult.stdout, /Objetivo: termux/)
  assert.match(compileResult.stdout, /Lanzador Termux:/)

  const versionResult = spawnSync(process.execPath, [cli, 'version'], {
    encoding: 'utf8',
  })
  assert.equal(versionResult.status, 0, versionResult.stderr)
  assert.equal(versionResult.stdout.trim(), 'IsmaCode 1.0.0')
})

test('detecta direcciones IPv4 locales para compartir isma estudio en Wi-Fi desde Termux', () => {
  const urls = getLocalNetworkUrls(3000, {
    lo: [
      {
        address: '127.0.0.1',
        netmask: '255.0.0.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: true,
        cidr: '127.0.0.1/8',
      },
    ],
    wlan0: [
      {
        address: '192.168.1.42',
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: 'aa:bb:cc:dd:ee:ff',
        internal: false,
        cidr: '192.168.1.42/24',
      },
    ],
  })
  assert.deepEqual(urls, ['http://192.168.1.42:3000'])
})
