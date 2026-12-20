import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { findWindowsNpmCli, npmWindowsInvocation } from './npm-windows.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cliEntry = path.join(root, 'dist', 'src', 'cli.js')
const isTermux =
  process.platform === 'android' ||
  Boolean(process.env.TERMUX_VERSION) ||
  Boolean(process.env.PREFIX && process.env.PREFIX.startsWith('/data/data/com.termux/'))

function hasNewerSource(dir, builtAt) {
  if (!existsSync(dir)) return false
  return readdirSync(dir, { withFileTypes: true }).some((entry) => {
    const full = path.join(dir, entry.name)
    return entry.isDirectory() ? hasNewerSource(full, builtAt) : entry.isFile() && statSync(full).mtimeMs > builtAt
  })
}

if (!existsSync(cliEntry) || hasNewerSource(path.join(root, 'src'), statSync(cliEntry).mtimeMs)) {
  let command = 'npx'
  let args = ['tsc', '-p', 'tsconfig.isma.json']
  if (process.platform === 'win32') {
    let npmCli
    try { npmCli = findWindowsNpmCli() }
    catch (error) { console.error(`Error: ${error.message}`); process.exit(1) }
    const invocation = npmWindowsInvocation(npmCli, ['exec', '--', ...args])
    command = invocation.command
    args = invocation.args
  }
  const build = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    shell: false,
  })
  if ((build.status ?? 1) !== 0) {
    process.exit(build.status ?? 1)
  }
}

if (isTermux) {
  const prefix = process.env.PREFIX || '/data/data/com.termux/files/usr'
  if (!/^\/[A-Za-z0-9._\/-]+$/.test(prefix)) {
    console.error('Error: PREFIX no es una ruta segura para el shebang.')
    process.exit(1)
  }
  const binDir = path.join(prefix, 'bin')
  const ismaBin = path.join(binDir, 'isma')
  mkdirSync(binDir, { recursive: true })

  spawnSync('termux-fix-shebang', [cliEntry], { stdio: 'ignore' })
  const quotedEntry = "'" + cliEntry.replace(/'/g, "'\\''") + "'"
  const wrapper = `#!${prefix}/bin/sh\nexec node ${quotedEntry} "$@"\n`
  writeFileSync(ismaBin, wrapper, 'utf8')
  chmodSync(ismaBin, 0o755)
  console.log(`IsmaCode instalado en Termux: ${ismaBin}`)
  process.exit(0)
}

let command = 'npm'
let args = ['install', '--global', '--', root]
if (process.platform === 'win32') {
  let npmCli
  try { npmCli = findWindowsNpmCli() }
  catch (error) { console.error(`Error: ${error.message}`); process.exit(1) }
  const invocation = npmWindowsInvocation(npmCli, args)
  command = invocation.command
  args = invocation.args
}
const result = spawnSync(command, args, { stdio: 'inherit', shell: false })
process.exit(result.status ?? 1)
