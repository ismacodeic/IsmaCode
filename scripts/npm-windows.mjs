import { existsSync } from 'node:fs'
import path from 'node:path'

// llamamos npm-cli.js con node para saltarnos cmd.exe y el lío de ejecutar .cmd con spawn.
export function findWindowsNpmCli(nodePath = process.execPath, env = process.env) {
  const candidates = [
    env.npm_execpath && path.basename(env.npm_execpath).toLowerCase() === 'npm-cli.js' ? env.npm_execpath : undefined,
    path.join(path.dirname(nodePath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    env.APPDATA ? path.join(env.APPDATA, 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js') : undefined,
  ]
  const cli = candidates.find(candidate => candidate && existsSync(candidate))
  if (!cli) throw new Error('No se encuentra npm-cli.js. Instala npm junto a Node.js y vuelve a intentarlo.')
  return cli
}

export function npmWindowsInvocation(npmCli, args) {
  return { command: process.execPath, args: [npmCli, ...args], options: { shell: false } }
}
