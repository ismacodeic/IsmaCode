import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cliEntry = path.join(root, 'dist', 'src', 'cli.js')
const isTermux =
  process.platform === 'android' ||
  Boolean(process.env.TERMUX_VERSION) ||
  Boolean(process.env.PREFIX && process.env.PREFIX.includes('com.termux'))

if (!existsSync(cliEntry)) {
  const tscCommand = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const build = spawnSync(tscCommand, ['tsc', '-p', 'tsconfig.isma.json'], {
    cwd: root,
    stdio: 'inherit',
  })
  if ((build.status ?? 1) !== 0) {
    process.exit(build.status ?? 1)
  }
}

if (isTermux) {
  const prefix = process.env.PREFIX || '/data/data/com.termux/files/usr'
  const binDir = path.join(prefix, 'bin')
  const ismaBin = path.join(binDir, 'isma')
  mkdirSync(binDir, { recursive: true })

  spawnSync('termux-fix-shebang', [cliEntry], { stdio: 'ignore' })
  const wrapper = `#!${prefix}/bin/sh\nexec node ${JSON.stringify(cliEntry)} "$@"\n`
  writeFileSync(ismaBin, wrapper, 'utf8')
  chmodSync(ismaBin, 0o755)
  console.log(`IsmaCode instalado en Termux: ${ismaBin}`)
  process.exit(0)
}

const packageManager = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const result = spawnSync(packageManager, ['install', '--global', root], { stdio: 'inherit' })
process.exit(result.status ?? 1)
