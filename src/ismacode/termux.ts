import { accessSync, constants, statSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'

export interface RuntimeEnvironment {
  isTermux: boolean
  platform: NodeJS.Platform
  nodeVersion: string
  prefix: string | undefined
  termuxVersion: string | undefined
  binDir: string | undefined
  hasTermuxOpenUrl: boolean
  hasTermuxOpen: boolean
  hasTermuxClipboard: boolean
  hasTermuxFixShebang: boolean
  hasAndroidStorage: boolean
  hasGlobalIsma: boolean
}

export type BrowserCandidate = readonly [
  command: string,
  args: readonly string[],
]

// utilidades de android y termux; aquí van los fallbacks que no están en escritorio.
// ojo: termux-open-url puede no tener termux-api; si falla, probamos con am.

export function isTermuxEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'android') return true
  if (
    typeof env.TERMUX_VERSION === 'string' &&
    env.TERMUX_VERSION.trim().length > 0
  )
    return true
  if (typeof env.PREFIX === 'string' && env.PREFIX.startsWith('/data/data/com.termux/'))
    return true
  return false
}

export function getTermuxPrefix(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (isTermuxEnvironment(env, platform) && typeof env.PREFIX === 'string' && /^\/[A-Za-z0-9._\/-]+$/.test(env.PREFIX)) {
    return env.PREFIX.replace(/\/+$/, '') || '/data/data/com.termux/files/usr'
  }
  return '/data/data/com.termux/files/usr'
}

export function resolveShellShebang(
  options: {
    isTermux?: boolean
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    shell?: 'bash' | 'sh'
  } = {},
): string {
  const shell = options.shell ?? 'bash'
  const termux =
    options.isTermux ?? isTermuxEnvironment(options.env, options.platform)
  if (termux) {
    return `#!${getTermuxPrefix(options.env, options.platform)}/bin/${shell}`
  }
  return `#!/usr/bin/env ${shell}`
}

export function commandExists(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!command) return false
  if (path.isAbsolute(command)) {
    try {
      accessSync(command, constants.X_OK)
      return statSync(command).isFile()
    } catch {
      return false
    }
  }
  let pathValue = env.PATH ?? ''
  const separator = process.platform === 'win32' ? ';' : ':'
  const extensions =
    process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const dir of pathValue.split(separator)) {
    if (!dir) continue
    for (const ext of extensions) {
      try {
        const target = path.join(dir, `${command}${ext}`)
        accessSync(target, constants.X_OK)
        if (statSync(target).isFile()) return true
      } catch {}
    }
  }
  return false
}

function pathExists(targetPath: string): boolean {
  try {
    accessSync(targetPath, constants.F_OK)
    return true
  } catch {
    return false
  }
}

export function detectRuntimeEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): RuntimeEnvironment {
  const termux = isTermuxEnvironment(env, platform)
  const prefix = termux ? getTermuxPrefix(env, platform) : env.PREFIX
  const home = env.HOME || os.homedir()

  return {
    isTermux: termux,
    platform,
    nodeVersion: process.version,
    prefix,
    termuxVersion: env.TERMUX_VERSION,
    binDir: termux ? path.join(getTermuxPrefix(env, platform), 'bin') : undefined,
    hasTermuxOpenUrl: commandExists('termux-open-url', env),
    hasTermuxOpen: commandExists('termux-open', env),
    hasTermuxClipboard: commandExists('termux-clipboard-set', env),
    hasTermuxFixShebang: commandExists('termux-fix-shebang', env),
    hasAndroidStorage: termux ? pathExists(path.join(home, 'storage')) : false,
    hasGlobalIsma: commandExists('isma', env),
  }
}

export function getBrowserOpenCandidates(
  url: string,
  options: {
    isTermux?: boolean
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
  } = {},
): BrowserCandidate[] {
  if (/[\x00-\x20\x7f]/.test(url)) return []
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return []
  } catch {
    return []
  }
  const platform = options.platform ?? process.platform
  const termux = options.isTermux ?? isTermuxEnvironment(options.env, platform)

  if (termux) {
    return [
      ['termux-open-url', [url]],
      ['termux-open', [url]],
      ['am', ['start', '-a', 'android.intent.action.VIEW', '-d', url]],
      [
        '/system/bin/am',
        ['start', '-a', 'android.intent.action.VIEW', '-d', url],
      ],
      ['xdg-open', [url]],
    ]
  }
  if (platform === 'darwin') {
    return [
      ['open', ['-a', 'Google Chrome', '--args', `--app=${url}`]],
      ['open', [url]],
    ]
  }
  if (platform === 'win32') {
    return [['rundll32.exe', ['url.dll,FileProtocolHandler', url]]]
  }
  return [
    ['google-chrome', [`--app=${url}`]],
    ['chromium', [`--app=${url}`]],
    ['xdg-open', [url]],
  ]
}

export async function openUrlInBrowser(
  url: string,
  options: {
    isTermux?: boolean
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    startupTimeoutMs?: number
  } = {},
): Promise<{ opened: boolean; command?: string }> {
  const candidates = getBrowserOpenCandidates(url, options)
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const startupTimeoutMs = Math.max(50, Math.min(options.startupTimeoutMs ?? 750, 2_000))

  for (const [cmd, args] of candidates) {
    if (platform !== 'win32' && !commandExists(cmd, env)) continue
    const opened = await new Promise<boolean>((resolve) => {
      let spawned = false
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const finish = (success: boolean) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve(success)
      }
      try {
        const child = spawn(cmd, [...args], { detached: true, stdio: 'ignore', env })
        child.once('error', () => finish(false))
        child.once('spawn', () => {
          spawned = true
          // algunas aplicaciones de escritorio se quedan abiertas; basta
          // con confirmar que el proceso arrancó antes de soltarlo.
          timer = setTimeout(() => {
            child.unref()
            finish(true)
          }, startupTimeoutMs)
          timer.unref()
        })
        child.once('exit', (code) => finish(spawned && code === 0))
      } catch {
        finish(false)
      }
    })
    if (opened) return { opened: true, command: cmd }
  }

  return { opened: false }
}

export function getLocalNetworkUrls(
  port: number,
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string[] {
  const urls: string[] = []
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal && entry.address) {
        urls.push(`http://${entry.address}:${port}`)
      }
    }
  }
  return Array.from(new Set(urls))
}

export function fixTermuxShebang(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isTermuxEnvironment(env) || !commandExists('termux-fix-shebang', env))
    return false
  const result = spawnSync('termux-fix-shebang', [filePath], {
    stdio: 'ignore',
    env,
  })
  return result.status === 0
}

export interface EnvironmentDiagnosis {
  environment: RuntimeEnvironment
  checks: Array<{
    name: string
    ok: boolean
    detail: string
  }>
  recommendations: string[]
}

export function diagnoseEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): EnvironmentDiagnosis {
  const info = detectRuntimeEnvironment(env, platform)
  const majorNode = Number.parseInt(
    info.nodeVersion.replace(/^v/, '').split('.')[0] ?? '0',
    10,
  )
  const checks: EnvironmentDiagnosis['checks'] = [
    {
      name: 'Entorno detectado',
      ok: true,
      detail: info.isTermux
        ? `Termux en Android${info.termuxVersion ? ` (${info.termuxVersion})` : ''}`
        : `${info.platform} (escritorio)`,
    },
    {
      name: 'Node.js >= 20',
      ok: majorNode >= 20,
      detail: info.nodeVersion,
    },
    {
      name: 'Comando global "isma"',
      ok: info.hasGlobalIsma,
      detail: info.hasGlobalIsma
        ? 'Disponible en PATH'
        : 'No instalado globalmente aún',
    },
  ]

  const recommendations: string[] = []

  if (majorNode < 20) {
    recommendations.push(
      info.isTermux
        ? 'Actualiza Node.js en Termux con: pkg update && pkg install nodejs-lts'
        : 'Instala Node.js 20 o superior para ejecutar todas las funciones de IsmaCode.',
    )
  }

  if (info.isTermux) {
    checks.push(
      {
        name: 'Prefijo Termux ($PREFIX)',
        ok: Boolean(info.prefix),
        detail: info.prefix ?? 'No definido',
      },
      {
        name: 'Abrir navegador desde Termux',
        ok: info.hasTermuxOpenUrl || info.hasTermuxOpen,
        detail: info.hasTermuxOpenUrl
          ? 'termux-open-url disponible'
          : info.hasTermuxOpen
            ? 'termux-open disponible'
            : 'Instala termux-tools (pkg install termux-tools)',
      },
      {
        name: 'Almacenamiento compartido (~/storage)',
        ok: info.hasAndroidStorage,
        detail: info.hasAndroidStorage
          ? 'Enlazado y listo para guardar proyectos y descargas'
          : 'Opcional: ejecuta "termux-setup-storage" para compartir archivos con Android',
      },
    )

    if (!info.hasGlobalIsma) {
      recommendations.push(
        'Instala el comando global en Termux con: bash scripts/install-termux.sh',
      )
    }
    if (!info.hasTermuxOpenUrl && !info.hasTermuxOpen) {
      recommendations.push('Instala termux-tools con: pkg install termux-tools')
    }
    recommendations.push(
      'Inicia el estudio web local sin Next.js con: isma estudio',
    )
    recommendations.push(
      'Abre cualquier web o juego .ic directo en el navegador de Android con: isma abrir archivo.ic',
    )
  } else if (!info.hasGlobalIsma) {
    recommendations.push(
      'Instala el comando global con: node scripts/install-local.mjs',
    )
  }

  return { environment: info, checks, recommendations }
}
