import { randomUUID } from 'node:crypto'
import {
  lstatSync,
  openSync,
  closeSync,
  fstatSync,
  readSync,
  constants,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { IsmaError } from './errors.js'
import type { IsmaFileSystem } from './types.js'

const MAX_FILE_SIZE = 1_000_000 // tope de 1 MB por archivo: alcanza para los ejemplos sin cargar archivos enormes.

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`)
}

function assertSafeRequestedPath(requestedPath: string): void {
  if (!requestedPath || /[\x00-\x1f\x7f]/.test(requestedPath)) {
    throw new Error('la ruta contiene caracteres no permitidos')
  }
  if (path.isAbsolute(requestedPath)) {
    throw new Error('la ruta sale de la carpeta del proyecto')
  }
}

function pathFromDirectoryDescriptor(fd: number, fallback: string, name: string): string {
  const parent = process.platform === 'linux' ? `/proc/self/fd/${fd}` : fallback
  return path.join(parent, name)
}

function openSafeDirectory(directory: string, root: string): number {
  const resolved = realpathSync(directory)
  if (resolved !== directory || !isInside(root, resolved))
    throw new Error('la carpeta de destino sale del proyecto o cambió durante la operación')
  const expected = lstatSync(resolved)
  if (expected.isSymbolicLink() || !expected.isDirectory())
    throw new Error('la carpeta de destino no es un directorio normal')
  const fd = openSync(resolved, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fstatSync(fd)
    if (!opened.isDirectory() || opened.dev !== expected.dev || opened.ino !== expected.ino)
      throw new Error('la carpeta de destino cambió durante la operación')
    if (process.platform === 'linux' && !isInside(root, realpathSync(`/proc/self/fd/${fd}`)))
      throw new Error('la carpeta abierta sale del proyecto')
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function createProjectFileSystem(
  directory: string,
  options: { allowSensitiveFiles?: boolean } = {},
): IsmaFileSystem {
  const root = realpathSync(directory)

  function assertNotSensitive(target: string): void {
    if (options.allowSensitiveFiles) return
    const parts = path.relative(root, target).split(path.sep)
    if (parts.some((part) => {
      const name = part.toLowerCase()
      return name.startsWith('.env') || name === '.git' || name === '.npmrc' || name === '.isma'
    })) throw new Error('la ruta apunta a archivos sensibles no permitidos')
  }

  function resolvePath(requestedPath: string): string {
    assertSafeRequestedPath(requestedPath)
    const resolved = path.resolve(root, requestedPath)
    if (!isInside(root, resolved) || resolved === root) {
      throw new Error('la ruta sale de la carpeta del proyecto')
    }
    assertNotSensitive(resolved)
    return resolved
  }

  return {
    readText(requestedPath) {
      const resolved = realpathSync(resolvePath(requestedPath))
      if (!isInside(root, resolved))
        throw new Error('la ruta sale de la carpeta del proyecto')
      assertNotSensitive(resolved)
      const before = lstatSync(resolved)
      if (before.isSymbolicLink() || !before.isFile()) throw new Error('la ruta no corresponde a un archivo normal')
      if (before.size > MAX_FILE_SIZE) throw new Error(`el archivo supera el límite de ${MAX_FILE_SIZE} bytes`)
      const parent = path.dirname(resolved)
      const directoryFd = openSafeDirectory(parent, root)
      let fd: number | undefined
      try {
        const anchoredPath = pathFromDirectoryDescriptor(directoryFd, parent, path.basename(resolved))
        fd = openSync(anchoredPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
        const stats = fstatSync(fd)
        if (stats.dev !== before.dev || stats.ino !== before.ino)
          throw new Error('el archivo cambió durante la lectura')
        if (stats.nlink > 1) throw new Error('los enlaces duros no están permitidos')
        if (!stats.isFile()) throw new Error('la ruta no corresponde a un archivo')
        if (stats.size > MAX_FILE_SIZE) throw new Error(`el archivo supera el límite de ${MAX_FILE_SIZE} bytes`)
        // también acota archivos que crezcan después del fstat.
        const buffer = Buffer.allocUnsafe(MAX_FILE_SIZE + 1)
        let length = 0
        while (length < buffer.length) {
          const count = readSync(fd, buffer, length, buffer.length - length, null)
          if (count === 0) break
          length += count
        }
        if (length > MAX_FILE_SIZE) throw new Error(`el archivo supera el límite de ${MAX_FILE_SIZE} bytes`)
        return buffer.toString('utf8', 0, length)
      } finally {
        if (fd !== undefined) closeSync(fd)
        closeSync(directoryFd)
      }
    },
    writeText(requestedPath, contents) {
      if (Buffer.byteLength(contents, 'utf8') > MAX_FILE_SIZE) {
        throw new Error(
          `el contenido supera el límite de ${MAX_FILE_SIZE} bytes`,
        )
      }
      let resolved = resolvePath(requestedPath)
      let parent: string
      try { parent = realpathSync(path.dirname(resolved)) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throw new IsmaError('La carpeta de destino no existe. Créala antes de escribir el archivo.')
        throw error
      }
      if (!isInside(root, parent))
        throw new Error('la ruta sale de la carpeta del proyecto')
      assertNotSensitive(parent)
      const directoryFd = openSafeDirectory(parent, root)
      const targetPath = pathFromDirectoryDescriptor(directoryFd, parent, path.basename(resolved))
      let existingIdentity: { dev: number; ino: number } | undefined
      let existing: ReturnType<typeof lstatSync> | undefined
      try { existing = lstatSync(targetPath) }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          closeSync(directoryFd)
          throw err
        }
      }
      if (existing) {
        try {
          if (existing.isSymbolicLink()) throw new Error('la ruta apunta a un enlace simbólico no permitido')
          if (!existing.isFile()) throw new Error('la ruta no corresponde a un archivo normal')
          if (existing.nlink > 1) throw new Error('los enlaces duros no están permitidos')
          let existingFd: number | undefined
          try {
            existingFd = openSync(targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
            const opened = fstatSync(existingFd)
            if (!opened.isFile() || opened.dev !== existing.dev || opened.ino !== existing.ino)
              throw new Error('el archivo cambió durante la escritura')
            if (opened.nlink > 1) throw new Error('los enlaces duros no están permitidos')
            existingIdentity = { dev: opened.dev, ino: opened.ino }
          } finally {
            if (existingFd !== undefined) closeSync(existingFd)
          }
        } catch (err) {
          closeSync(directoryFd)
          throw err
        }
      }
      const temporary = pathFromDirectoryDescriptor(directoryFd, parent, `.isma-${randomUUID()}.tmp`)
      let temporaryCreated = false
      let temporaryFd: number | undefined
      try {
        temporaryFd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
        temporaryCreated = true
        writeFileSync(temporaryFd, contents, { encoding: 'utf8' })
        closeSync(temporaryFd); temporaryFd = undefined
        const openedParent = process.platform === 'linux'
          ? realpathSync(`/proc/self/fd/${directoryFd}`)
          : realpathSync(parent)
        if (!isInside(root, openedParent)) throw new Error('la carpeta de destino cambió y sale del proyecto')
        const currentParentInfo = lstatSync(openedParent)
        const heldParentInfo = fstatSync(directoryFd)
        if (currentParentInfo.isSymbolicLink() || !currentParentInfo.isDirectory() ||
            currentParentInfo.dev !== heldParentInfo.dev || currentParentInfo.ino !== heldParentInfo.ino)
          throw new Error('la carpeta de destino cambió durante la escritura')
        let current
        try { current = lstatSync(targetPath) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        if (existingIdentity
          ? !current || current.isSymbolicLink() || current.dev !== existingIdentity.dev || current.ino !== existingIdentity.ino
          : Boolean(current))
          throw new Error('el archivo de destino cambió durante la escritura')
        renameSync(temporary, targetPath)
        temporaryCreated = false
      } finally {
        if (temporaryFd !== undefined) closeSync(temporaryFd)
        if (temporaryCreated) {
          try { unlinkSync(temporary) } catch {}
        }
        closeSync(directoryFd)
      }
    },
  }
}
