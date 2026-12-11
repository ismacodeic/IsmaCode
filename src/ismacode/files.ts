import { randomUUID } from 'node:crypto'
import {
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type { IsmaFileSystem } from './types.js'

const MAX_FILE_SIZE = 1_000_000 // 1 MB max por archivo, suficiente para los ejemplos y para q nadie pete la ram;

// esto lo puse pq un colega intento hacer ../../etc/passwd en una prueba xd
function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`)
}

function assertSafeRequestedPath(requestedPath: string): void {
  if (!requestedPath || requestedPath.includes('\0')) {
    throw new Error('la ruta contiene caracteres no permitidos')
  }
  if (path.isAbsolute(requestedPath)) {
    throw new Error('la ruta sale de la carpeta del proyecto')
  }
}

export function createProjectFileSystem(directory: string): IsmaFileSystem {
  const root = realpathSync(directory)

  function resolvePath(requestedPath: string): string {
    assertSafeRequestedPath(requestedPath)
    const resolved = path.resolve(root, requestedPath)
    if (!isInside(root, resolved) || resolved === root) {
      throw new Error('la ruta sale de la carpeta del proyecto')
    }
    return resolved
  }

  return {
    readText(requestedPath) {
      const resolved = realpathSync(resolvePath(requestedPath))
      if (!isInside(root, resolved))
        throw new Error('la ruta sale de la carpeta del proyecto')
      const stats = statSync(resolved)
      if (!stats.isFile())
        throw new Error('la ruta no corresponde a un archivo')
      if (stats.size > MAX_FILE_SIZE)
        throw new Error(`el archivo supera el límite de ${MAX_FILE_SIZE} bytes`)
      return readFileSync(resolved, 'utf8')
    },
    writeText(requestedPath, contents) {
      if (Buffer.byteLength(contents, 'utf8') > MAX_FILE_SIZE) {
        throw new Error(
          `el contenido supera el límite de ${MAX_FILE_SIZE} bytes`,
        )
      }
      let resolved = resolvePath(requestedPath)
      const parent = realpathSync(path.dirname(resolved))
      if (!isInside(root, parent))
        throw new Error('la ruta sale de la carpeta del proyecto')
      try {
        const existing = lstatSync(resolved)
        if (existing.isSymbolicLink()) {
          throw new Error('la ruta apunta a un enlace simbólico no permitido')
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
      }
      const temporary = path.join(parent, `.isma-${randomUUID()}.tmp`)
      try {
        writeFileSync(temporary, contents, { encoding: 'utf8', flag: 'wx' })
        renameSync(temporary, resolved)
      } catch (error) {
        try {
          unlinkSync(temporary)
        } catch {}
        throw error
      }
    },
  }
}
