import { cp, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, unlink } from 'node:fs/promises'
import { constants } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { IsmaError } from './errors.js'
import { validateProjectName, type IsmaManifest } from './project.js'
import { computeIntegrity, type RegistryPackage } from './registry.js'

// el registro apunta a localhost por defecto; otro servidor va en ISMA_REGISTRY_URL.
export const DEFAULT_REGISTRY_URL =
  process.env.ISMA_REGISTRY_URL || 'http://localhost:3000/api/registry'

interface LockEntry {
  version: string
  source: string
  registry?: string
  integrity?: string
}

export interface RemoteRegistryOptions {
  registryUrl?: string
  fetchImpl?: typeof fetch
  allowInsecureLocalhost?: boolean
  /** plazo total de red, incluida la lectura del cuerpo (por defecto, 10 segundos). */
  timeoutMs?: number
  /** exige que los paquetes coincidan con isma.lock y no modifica el archivo. */
  frozenLockfile?: boolean
}

function registrySignal(options: RemoteRegistryOptions): AbortSignal {
  const timeout = options.timeoutMs ?? 10_000
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 120_000)
    throw new IsmaError('El plazo del registro debe estar entre 1 y 120000 milisegundos.')
  return AbortSignal.timeout(timeout)
}

async function assertNotSymlink(file: string): Promise<void> {
  try {
    const info = await lstat(file)
    if (info.isSymbolicLink()) throw new IsmaError('La ruta contiene un enlace simbólico no permitido.')
    if (!info.isFile()) throw new IsmaError('La ruta no corresponde a un archivo normal.')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
  }
}

async function ensureSafeDirectories(root: string, components: readonly string[]): Promise<string> {
  let current = root
  for (const component of components) {
    if (!component || component === '.' || component === '..') throw new IsmaError('La ruta del paquete no es válida.')
    current = path.join(current, component)
    try { await mkdir(current) }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error }
    const info = await lstat(current)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new IsmaError('La carpeta del paquete contiene un enlace simbólico o no es válida.')
  }
  return current
}

type FileIdentity = { dev: number; ino: number }
type StagedFileReplacement = {
  file: string
  temporary: string
  backup: string
  original?: FileIdentity
  backedUp: boolean
  installed: boolean
}

type StagedPackageReplacement = {
  destination: string
  stagingDirectory?: string
  remove?: boolean
  original?: FileIdentity
  backup?: string
  backedUp: boolean
  installed: boolean
}

async function stageFileReplacement(file: string, contents: string): Promise<StagedFileReplacement> {
  let original: FileIdentity | undefined
  let existingMode: number | undefined
  try {
    const info = await lstat(file)
    if (info.isSymbolicLink() || !info.isFile()) throw new IsmaError('La ruta de destino no es un archivo regular seguro.')
    original = { dev: info.dev, ino: info.ino }
    existingMode = info.mode & 0o777
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
  }
  const token = randomUUID()
  const temporary = path.join(path.dirname(file), `.isma-${token}.tmp`)
  const backup = path.join(path.dirname(file), `.isma-${token}.bak`)
  let created = false
  try {
    const handle = await open(temporary, 'wx', existingMode ?? 0o666)
    created = true
    try {
      if (existingMode !== undefined) await handle.chmod(existingMode)
      await handle.writeFile(contents, 'utf8')
    } finally { await handle.close() }
    return { file, temporary, backup, original, backedUp: false, installed: false }
  } catch (error) {
    if (created) await unlink(temporary).catch(() => {})
    throw error
  }
}

async function writeStagedFile(file: string, contents: string): Promise<void> {
  const handle = await open(file, 'wx', 0o644)
  try { await handle.writeFile(contents, 'utf8') }
  finally { await handle.close() }
}

async function assertFileReplacementUnchanged(change: StagedFileReplacement): Promise<void> {
  let current
  try { current = await lstat(change.file) }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
  }
  if (!change.original) {
    if (current) throw new IsmaError('Un archivo de instalación apareció durante la operación.')
    return
  }
  if (!current || current.isSymbolicLink() || !current.isFile() ||
      current.dev !== change.original.dev || current.ino !== change.original.ino)
    throw new IsmaError('Un archivo del proyecto cambió durante la instalación.')
}

async function inspectInstallDirectory(directory: string): Promise<FileIdentity | undefined> {
  try {
    const info = await lstat(directory)
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new IsmaError('La carpeta de instalación no es un directorio seguro.')
    return { dev: info.dev, ino: info.ino }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    throw error
  }
}

async function assertNoSymlinkInExistingPath(root: string, parts: readonly string[]): Promise<void> {
  let current = root
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i])
    let info
    try { info = await lstat(current) }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
      throw error
    }
    if (info.isSymbolicLink() || (i < parts.length - 1 && !info.isDirectory()) ||
        (i === parts.length - 1 && !info.isFile()))
      throw new IsmaError('La instalación anterior contiene un enlace simbólico o una ruta incompatible.')
  }
}

async function commitInstallTransaction(
  packagesDirectory: string,
  packageChanges: StagedPackageReplacement[],
  fileChanges: StagedFileReplacement[],
): Promise<void> {
  const backupDirectory = await mkdtemp(path.join(packagesDirectory, '.isma-backup-'))
  let preserveBackups = false
  try {
    for (const [index, change] of packageChanges.entries()) {
      const currentPackage = await inspectInstallDirectory(change.destination)
      if (change.original && (!currentPackage || currentPackage.dev !== change.original.dev || currentPackage.ino !== change.original.ino))
        throw new IsmaError('El paquete instalado cambió durante la operación.')
      if (!change.original && currentPackage)
        throw new IsmaError('El paquete apareció durante la operación de instalación.')
      if (change.original) {
        change.backup = path.join(backupDirectory, `package-${index}`)
        await rename(change.destination, change.backup)
        change.backedUp = true
      }
      if (change.remove) continue
      if (!change.stagingDirectory)
        throw new IsmaError('Falta la carpeta temporal de instalación del paquete.')
      await rename(change.stagingDirectory, change.destination)
      change.installed = true
    }

    for (const change of fileChanges) {
      await assertFileReplacementUnchanged(change)
      if (change.original) {
        await rename(change.file, change.backup)
        change.backedUp = true
      }
      await rename(change.temporary, change.file)
      change.installed = true
    }
  } catch (error) {
    const rollbackErrors: string[] = []
    for (const change of [...fileChanges].reverse()) {
      try {
        if (change.installed) await unlink(change.file)
        if (change.backedUp) await rename(change.backup, change.file)
      } catch { rollbackErrors.push(path.basename(change.file)) }
    }
    for (const change of [...packageChanges].reverse()) {
      try {
        if (change.installed) await rm(change.destination, { recursive: true, force: true })
        if (change.backedUp && change.backup) await rename(change.backup, change.destination)
      } catch { rollbackErrors.push(path.basename(change.destination)) }
    }
    if (rollbackErrors.length) {
      preserveBackups = true
      throw new IsmaError(`La instalación falló y no se pudo revertir por completo (${rollbackErrors.join(', ')}); se conserva la copia de seguridad '${backupDirectory}'.`)
    }
    throw error
  } finally {
    for (const change of fileChanges) {
      await unlink(change.temporary).catch(() => {})
      if (!preserveBackups && change.backedUp) await unlink(change.backup).catch(() => {})
    }
    if (!preserveBackups) await rm(backupDirectory, { recursive: true, force: true }).catch(() => {})
  }
}

async function validateStagedPackageTree(root: string): Promise<void> {
  const pending = [root]
  let entries = 0
  let files = 0
  let bytes = 0
  while (pending.length) {
    const directory = pending.pop()!
    for (const name of await readdir(directory)) {
      if (++entries > MAX_LOCAL_PACKAGE_FILES) throw new IsmaError('El paquete local contiene demasiados archivos y carpetas.')
      const file = path.join(directory, name)
      const info = await lstat(file)
      if (info.isSymbolicLink()) throw new IsmaError('El paquete local contiene un enlace simbólico no permitido.')
      if (info.isDirectory()) { pending.push(file); continue }
      if (!info.isFile() || info.nlink > 1) throw new IsmaError('El paquete local contiene un archivo no regular o un enlace duro no permitido.')
      if (++files > MAX_LOCAL_PACKAGE_FILES) throw new IsmaError('El paquete local contiene demasiados archivos.')
      bytes += info.size
      if (bytes > MAX_LOCAL_PACKAGE_BYTES) throw new IsmaError('El paquete local supera el límite seguro de tamaño.')
    }
  }
}

async function readManifest(file: string): Promise<IsmaManifest> {
  let raw: string
  try {
    raw = await readLocalTextBounded(file, MAX_PROJECT_MANIFEST_BYTES, 'El manifiesto del proyecto')
  } catch (error) {
    if (error instanceof IsmaError) throw error
    throw new IsmaError(`No encuentro el archivo de proyecto '${file}'.`)
  }
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new IsmaError(`El archivo '${file}' no contiene JSON válido.`)
  }
  if (!value || typeof value !== 'object')
    throw new IsmaError(`El archivo '${file}' no describe un proyecto válido.`)
  const manifest = value as Partial<IsmaManifest>
  if (
    typeof manifest.name !== 'string' ||
    typeof manifest.version !== 'string' ||
    typeof manifest.entry !== 'string'
  ) {
    throw new IsmaError(
      `El archivo '${file}' debe incluir name, version y entry.`,
    )
  }
  validateProjectName(manifest.name)
  if (!REMOTE_SEMVER.test(manifest.version))
    throw new IsmaError(`La versión de '${file}' debe tener formato semántico (por ejemplo 1.0.0).`)
  if (manifest.dependencies !== undefined &&
      (!manifest.dependencies || typeof manifest.dependencies !== 'object' ||
       Array.isArray(manifest.dependencies) || Object.keys(manifest.dependencies).length > MAX_PACKAGE_DEPENDENCIES ||
       Object.values(manifest.dependencies).some((dependency) => typeof dependency !== 'string' || dependency.length > 512 || /[\x00-\x1f\x7f]/.test(dependency)))) {
    throw new IsmaError(`Las dependencias de '${file}' deben ser un objeto de cadenas válido.`)
  }
  const dependencies: Record<string, string> = {}
  for (const [dependencyName, dependencySpec] of Object.entries(manifest.dependencies ?? {})) {
    if (validateProjectName(dependencyName) !== dependencyName)
      throw new IsmaError(`El nombre de dependencia '${dependencyName}' debe ser válido y estar en minúsculas.`)
    dependencies[dependencyName] = dependencySpec
  }
  return {
    name: manifest.name,
    version: manifest.version,
    entry: manifest.entry,
    dependencies,
  }
}

async function readLockFile(projectDirectory: string): Promise<Record<string, LockEntry>> {
  let raw: string
  try { raw = await readLocalTextBounded(path.join(projectDirectory, 'isma.lock'), MAX_PROJECT_LOCK_BYTES, 'El archivo isma.lock') }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return {}
    if (error instanceof IsmaError) throw error
    throw new IsmaError('No se puede leer el archivo isma.lock.')
  }
  let parsed: unknown
  try { parsed = JSON.parse(raw) }
  catch { throw new IsmaError('El archivo isma.lock no contiene JSON válido.') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      !('packages' in parsed) || (parsed as { version?: unknown }).version !== 1 ||
      !parsed.packages || typeof parsed.packages !== 'object' || Array.isArray(parsed.packages))
    throw new IsmaError('El archivo isma.lock no contiene paquetes válidos.')
  const packages: Record<string, LockEntry> = {}
  for (const [name, value] of Object.entries(parsed.packages)) {
    if (validateProjectName(name) !== name || !value || typeof value !== 'object' || Array.isArray(value))
      throw new IsmaError('El archivo isma.lock contiene una entrada no válida.')
    const entry = value as Partial<LockEntry>
    if (typeof entry.version !== 'string' || !REMOTE_SEMVER.test(entry.version) ||
        typeof entry.source !== 'string' || entry.source.length > 4096 || /[\x00-\x1f\x7f]/.test(entry.source) ||
        (entry.registry !== undefined && (typeof entry.registry !== 'string' || entry.registry.length > 4096)) ||
        (entry.integrity !== undefined && (typeof entry.integrity !== 'string' || !/^sha256-[a-f0-9]{64}$/.test(entry.integrity))))
      throw new IsmaError(`La entrada '${name}' de isma.lock no es válida.`)
    packages[name] = {
      version: entry.version,
      source: entry.source,
      ...(entry.registry === undefined ? {} : { registry: entry.registry }),
      ...(entry.integrity === undefined ? {} : { integrity: entry.integrity }),
    }
  }
  return packages
}

function lockFileContents(
  existingPackages: Record<string, LockEntry>,
  updates: Record<string, LockEntry>,
  removals: readonly string[] = [],
): string {
  const packages = { ...existingPackages }
  for (const name of removals) delete packages[name]
  Object.assign(packages, updates)
  const lock = { version: 1, packages }
  return `${JSON.stringify(lock, null, 2)}\n`
}

function assertSafeHttpUrl(rawUrl: string, allowInsecureLocalhost = false): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new IsmaError(
      'La dirección del registro no es una URL válida.',
    )
  }
  if (parsed.username || parsed.password) throw new IsmaError('La URL del registro no puede contener credenciales.')
  if (parsed.protocol === 'http:' && (!allowInsecureLocalhost || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname))) {
    throw new IsmaError('El registro debe usar HTTPS; HTTP local requiere autorización explícita.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new IsmaError(
      'El registro remoto solo acepta direcciones http:// o https://.',
    )
  }
  return parsed
}

const MAX_REMOTE_RESPONSE_BYTES = 256_000
const MAX_REMOTE_SOURCE_LENGTH = 50_000
const MAX_PUBLISH_SOURCE_BYTES = MAX_REMOTE_SOURCE_LENGTH * 4
const MAX_PROJECT_MANIFEST_BYTES = 64_000
const MAX_PROJECT_LOCK_BYTES = 1_000_000
const MAX_LOCAL_PACKAGE_FILES = 10_000
const MAX_LOCAL_PACKAGE_BYTES = 16_000_000
const MAX_REMOTE_INSTALL_PACKAGES = 128
const MAX_REMOTE_INSTALL_BYTES = 16_000_000
const MAX_PACKAGE_DEPENDENCIES = 64
const REMOTE_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

type ResolvedRemotePackage = {
  name: string
  version: string
  entry: string
  source: string
  integrity: string
  dependencies: Record<string, string>
  registry: string
}

function normalizeRemoteDependencies(value: unknown, packageName: string): Record<string, string> {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new IsmaError(`Las dependencias de '${packageName}' no son un objeto válido.`)
  const entries = Object.entries(value)
  if (entries.length > MAX_PACKAGE_DEPENDENCIES)
    throw new IsmaError(`El paquete '${packageName}' supera el límite de ${MAX_PACKAGE_DEPENDENCIES} dependencias.`)
  const dependencies: Record<string, string> = {}
  for (const [rawName, rawSpec] of entries) {
    const name = validateProjectName(rawName)
    if (name !== rawName || typeof rawSpec !== 'string')
      throw new IsmaError(`La dependencia '${rawName}' de '${packageName}' no tiene nombre o versión válidos.`)
    const version = rawSpec.trim().replace(/^registry:/i, '')
    if (!REMOTE_SEMVER.test(version))
      throw new IsmaError(`La dependencia '${name}' de '${packageName}' debe fijar una versión exacta.`)
    dependencies[name] = version
  }
  return Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b, 'en')))
}

const projectInstallQueues = new Map<string, Promise<void>>()

async function withProjectInstallLock<T>(projectRoot: string, action: () => Promise<T>): Promise<T> {
  const previous = projectInstallQueues.get(projectRoot)
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  projectInstallQueues.set(projectRoot, current)
  if (previous) await previous
  try { return await action() }
  finally {
    release()
    if (projectInstallQueues.get(projectRoot) === current) projectInstallQueues.delete(projectRoot)
  }
}

async function readLocalTextBounded(file: string, maxBytes: number, label: string): Promise<string> {
  const before = await lstat(file)
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1)
    throw new IsmaError(`${label} no es un archivo regular seguro.`)
  if (before.size > maxBytes)
    throw new IsmaError(`${label} supera el límite seguro de ${maxBytes} bytes.`)
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino)
      throw new IsmaError(`${label} cambió o dejó de ser un archivo regular seguro.`)
    if (opened.size > maxBytes)
      throw new IsmaError(`${label} supera el límite seguro de ${maxBytes} bytes.`)
    const buffer = Buffer.allocUnsafe(maxBytes + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length > maxBytes)
      throw new IsmaError(`${label} supera el límite seguro de ${maxBytes} bytes.`)
    return buffer.toString('utf8', 0, length)
  } finally {
    await handle.close()
  }
}

async function readSafePublicationSource(projectDirectory: string, entry: string): Promise<string> {
  if (path.isAbsolute(entry) || path.win32.isAbsolute(entry) || /[\x00-\x1f\x7f\\:]/.test(entry))
    throw new IsmaError('La entrada del paquete debe ser una ruta relativa segura.')
  const parts = entry.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..' || /^\.env/i.test(part) || ['.git', '.npmrc', '.isma', 'node_modules'].includes(part.toLowerCase())))
    throw new IsmaError('La entrada del paquete no puede salir del proyecto ni acceder a archivos protegidos.')
  const root = await realpath(projectDirectory)
  let current = root
  let expectedFile: { dev: number; ino: number } | undefined
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === '.') continue
    current = path.join(current, parts[i])
    let info
    try { info = await lstat(current) }
    catch { throw new IsmaError('No se encuentra la entrada del paquete.') }
    if (info.isSymbolicLink() || (i < parts.length - 1 && !info.isDirectory()))
      throw new IsmaError('La entrada del paquete contiene un enlace simbólico o carpeta no válida.')
    if (i === parts.length - 1) expectedFile = { dev: info.dev, ino: info.ino }
  }
  let resolved: string
  try { resolved = await realpath(current) }
  catch { throw new IsmaError('No se puede resolver la entrada del paquete.') }
  const relative = path.relative(root, resolved)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new IsmaError('La entrada del paquete sale de su proyecto.')
  let handle
  try { handle = await open(current, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)) }
  catch { throw new IsmaError('No se puede abrir de forma segura la entrada del paquete.') }
  try {
    const info = await handle.stat()
    if (!expectedFile || info.dev !== expectedFile.dev || info.ino !== expectedFile.ino ||
        !info.isFile() || info.nlink !== 1 || info.size > MAX_PUBLISH_SOURCE_BYTES)
      throw new IsmaError('La entrada del paquete no es un archivo seguro o supera el límite permitido.')
    const buffer = Buffer.allocUnsafe(MAX_PUBLISH_SOURCE_BYTES + 1)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size > MAX_PUBLISH_SOURCE_BYTES) throw new IsmaError('El código del paquete supera el límite permitido.')
    const source = buffer.subarray(0, size).toString('utf8')
    if (source.length > MAX_REMOTE_SOURCE_LENGTH) throw new IsmaError('El código del paquete supera el límite permitido.')
    return source
  } finally { await handle.close() }
}

async function readRegistryJson(response: Response): Promise<unknown> {
  const size = Number(response.headers.get('content-length'))
  if (Number.isFinite(size) && size > MAX_REMOTE_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {})
    throw new IsmaError('La respuesta del registro supera el límite seguro de bytes.')
  }
  if (!response.body) throw new IsmaError('La respuesta del registro no contiene JSON válido.')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const result = await reader.read()
      if (result.done) break
      total += result.value.byteLength
      if (total > MAX_REMOTE_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {})
        throw new IsmaError('La respuesta del registro supera el límite seguro de bytes.')
      }
      chunks.push(result.value)
    }
  } catch (error) {
    if (error instanceof IsmaError) throw error
    throw new IsmaError('No se pudo leer la respuesta del registro remoto o se agotó el tiempo de espera.')
  } finally {
    reader.releaseLock()
  }
  let value: unknown
  try { value = JSON.parse(Buffer.concat(chunks, total).toString('utf8')) }
  catch { throw new IsmaError('La respuesta del registro remoto no contiene JSON válido.') }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new IsmaError('La respuesta del registro remoto no contiene un objeto válido.')
  return value
}

export function isRemotePackageSpec(spec: string): boolean {
  const trimmed = spec.trim()
  if (!trimmed) return false
  if (/^https?:\/\//i.test(trimmed)) return true
  if (
    trimmed.startsWith('.') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~') ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    return false
  }
  return /^[a-z0-9][a-z0-9-]{0,63}(?:@\d+\.\d+\.\d+)?$/i.test(trimmed)
}

async function installLocalPackageUnlocked(
  source: string,
  projectDirectory: string,
): Promise<{ name: string; version: string }> {
  const projectRoot = await realpath(projectDirectory)
  const sourceDirectory = await realpath(path.resolve(projectRoot, source))
  const projectManifestPath = path.join(projectRoot, 'isma.json')
  const packageManifest = await readManifest(path.join(sourceDirectory, 'isma.json'))
  if (path.extname(packageManifest.entry).toLocaleLowerCase('es') !== '.ic' ||
      path.isAbsolute(packageManifest.entry) || path.win32.isAbsolute(packageManifest.entry) ||
      /[\x00-\x1f\x7f\\:]/.test(packageManifest.entry) ||
      packageManifest.entry.split('/').some(part => !part || part === '..')) {
    throw new IsmaError(
      `La entrada del paquete '${packageManifest.name}' debe ser un archivo .ic relativo y seguro.`,
    )
  }
  const projectManifest = await readManifest(projectManifestPath)
  const existingLockPackages = await readLockFile(projectRoot)
  const packagesDirectory = path.join(projectRoot, '.isma', 'paquetes')
  const destination = path.join(packagesDirectory, packageManifest.name)
  const destinationRelative = path.relative(sourceDirectory, destination)
  if (sourceDirectory === projectRoot ||
      (!destinationRelative.startsWith(`..${path.sep}`) && destinationRelative !== '..' && !path.isAbsolute(destinationRelative))) {
    throw new IsmaError('Un proyecto no puede instalarse a sí mismo.')
  }
  await assertNotSymlink(projectManifestPath)
  await assertNotSymlink(path.join(projectRoot, 'isma.lock'))
  await ensureSafeDirectories(projectRoot, ['.isma', 'paquetes'])
  const expectedPackage = await inspectInstallDirectory(destination)
  const staging = await mkdtemp(path.join(packagesDirectory, '.isma-stage-'))
  const fileChanges: StagedFileReplacement[] = []
  try {
    let entries = 0
    let files = 0
    let bytes = 0
    await cp(sourceDirectory, staging, {
      recursive: true,
      force: true,
      filter: async (item) => {
        const relative = path.relative(sourceDirectory, item)
        if (!relative) return true
        const parts = relative.split(path.sep)
        if (parts.some(part => {
          const lower = part.toLowerCase()
          return lower === '.isma' || lower === '.git' || lower === 'node_modules' || lower === '.npmrc' || /^\.env(?:\.|$)/i.test(part)
        })) return false
        const info = await lstat(item)
        if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1))
          throw new IsmaError('El paquete local contiene un enlace simbólico o duro no permitido.')
        if (!info.isDirectory() && !info.isFile())
          throw new IsmaError('El paquete local contiene un archivo especial no permitido.')
        if (++entries > MAX_LOCAL_PACKAGE_FILES)
          throw new IsmaError('El paquete local contiene demasiados archivos y carpetas.')
        if (info.isFile()) {
          if (++files > MAX_LOCAL_PACKAGE_FILES || info.size > MAX_LOCAL_PACKAGE_BYTES - bytes)
            throw new IsmaError('El paquete local supera el límite seguro de archivos o tamaño.')
          bytes += info.size
        }
        try {
          const target = await lstat(path.join(destination, relative))
          if (target.isSymbolicLink() || (target.isFile() && target.nlink !== 1) ||
              (info.isDirectory() ? !target.isDirectory() : !target.isFile()))
            throw new IsmaError('La ruta de destino contiene un enlace o archivo no permitido.')
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
        }
        return true
      },
    })
    await validateStagedPackageTree(staging)
    try {
      const entry = await lstat(path.join(staging, packageManifest.entry))
      if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink > 1)
        throw new Error('entrada inválida')
    } catch {
      throw new IsmaError(`La entrada '${packageManifest.entry}' del paquete local no existe o no es un archivo seguro.`)
    }

    projectManifest.dependencies[packageManifest.name] = `local:${path.relative(projectRoot, sourceDirectory)}`
    fileChanges.push(await stageFileReplacement(projectManifestPath, `${JSON.stringify(projectManifest, null, 2)}\n`))
    const lockText = lockFileContents(existingLockPackages, {
      [packageManifest.name]: {
        version: packageManifest.version,
        source: path.relative(projectRoot, sourceDirectory).split(path.sep).join('/'),
      },
    })
    fileChanges.push(await stageFileReplacement(path.join(projectRoot, 'isma.lock'), lockText))
    await commitInstallTransaction(packagesDirectory, [{
      destination,
      stagingDirectory: staging,
      original: expectedPackage,
      backedUp: false,
      installed: false,
    }], fileChanges)
    return { name: packageManifest.name, version: packageManifest.version }
  } finally {
    await rm(staging, { recursive: true, force: true })
    for (const change of fileChanges) await unlink(change.temporary).catch(() => {})
  }
}

export async function installLocalPackage(
  source: string,
  projectDirectory = process.cwd(),
): Promise<{ name: string; version: string }> {
  const projectRoot = await realpath(projectDirectory)
  return withProjectInstallLock(projectRoot, () => installLocalPackageUnlocked(source, projectRoot))
}

async function installRemotePackageUnlocked(
  spec: string,
  projectDirectory = process.cwd(),
  options: RemoteRegistryOptions = {},
): Promise<{
  name: string
  version: string
  integrity: string
  registry: string
}> {
  const fetchFn = options.fetchImpl ?? fetch
  const signal = registrySignal(options)
  const projectRoot = await realpath(projectDirectory)
  const projectManifestPath = path.join(projectRoot, 'isma.json')
  const projectManifest = await readManifest(projectManifestPath)
  const existingLockPackages = await readLockFile(projectRoot)

  const trimmed = spec.trim()
  let requestBase: URL
  let registryBase: string
  let requestedName: string | undefined
  let requestedVersion: string | undefined
  let directTarget: URL | undefined

  const cleanRequestBase = (url: URL): URL => {
    const base = new URL(url)
    base.hash = ''
    base.searchParams.delete('nombre')
    base.searchParams.delete('version')
    return base
  }
  const registryId = (entry: LockEntry | undefined): string | undefined => {
    if (!entry) return undefined
    try {
      const parsed = new URL(entry.registry ?? entry.source)
      return `${parsed.origin}${parsed.pathname}`
    } catch { return undefined }
  }
  const lockedVersion = (name: string): string | undefined => {
    const entry = existingLockPackages[name]
    if (entry && registryId(entry) === registryBase && REMOTE_SEMVER.test(entry.version)) return entry.version
    return undefined
  }
  const urlFor = (name?: string, version?: string): URL => {
    const url = new URL(requestBase)
    if (name) url.searchParams.set('nombre', name)
    if (version) url.searchParams.set('version', version)
    return url
  }

  if (/^https?:\/\//i.test(trimmed)) {
    directTarget = assertSafeHttpUrl(trimmed, options.allowInsecureLocalhost)
    registryBase = `${directTarget.origin}${directTarget.pathname}`
    const queryName = directTarget.searchParams.get('nombre')
    requestedName = queryName ? validateProjectName(queryName) : undefined
    requestedVersion = directTarget.searchParams.get('version') ?? undefined
    requestBase = cleanRequestBase(directTarget)
  } else {
    const separator = trimmed.lastIndexOf('@')
    const rawName = separator > 0 ? trimmed.slice(0, separator) : trimmed
    const rawVersion = separator > 0 ? trimmed.slice(separator + 1) : undefined
    requestedName = validateProjectName(rawName)
    requestedVersion = rawVersion || undefined
    if (requestedVersion && !REMOTE_SEMVER.test(requestedVersion))
      throw new IsmaError(`La versión '${requestedVersion}' no tiene formato semántico válido (ejemplo: 1.0.0).`)
    const base = assertSafeHttpUrl(options.registryUrl ?? DEFAULT_REGISTRY_URL, options.allowInsecureLocalhost)
    registryBase = `${base.origin}${base.pathname}`
    requestBase = cleanRequestBase(base)
  }

  if (requestedVersion && !REMOTE_SEMVER.test(requestedVersion))
    throw new IsmaError(`La versión '${requestedVersion}' no tiene formato semántico válido (ejemplo: 1.0.0).`)
  if (!requestedVersion && requestedName) {
    requestedVersion = lockedVersion(requestedName)
    const declared = projectManifest.dependencies[requestedName]?.trim().match(/^registry:(\d+\.\d+\.\d+)$/i)?.[1]
    if (!requestedVersion && declared && REMOTE_SEMVER.test(declared)) requestedVersion = declared
  }
  const rootTarget = directTarget
    ? new URL(directTarget)
    : urlFor(requestedName, requestedVersion)
  if (requestedName) rootTarget.searchParams.set('nombre', requestedName)
  if (requestedVersion) rootTarget.searchParams.set('version', requestedVersion)
  rootTarget.hash = ''

  const resolved = new Map<string, ResolvedRemotePackage>()
  const ordered: ResolvedRemotePackage[] = []
  const visiting: string[] = []
  let totalSourceBytes = 0

  async function fetchPackage(
    targetUrl: URL,
    expectedName?: string,
    expectedVersion?: string,
  ): Promise<ResolvedRemotePackage> {
    let response: Response
    try {
      response = await fetchFn(targetUrl.toString(), {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal,
      })
    } catch {
      throw new IsmaError(`No se pudo conectar con el registro remoto (${targetUrl.origin}); comprueba la red y el tiempo de espera.`)
    }

    if (!response.ok) {
      let message = `El registro remoto respondió con código ${response.status}.`
      try {
        const payload = await readRegistryJson(response) as { error?: unknown }
        if (typeof payload.error === 'string' && payload.error) message = payload.error
      } catch {}
      throw new IsmaError(message)
    }

    const payload = await readRegistryJson(response)
    const container = payload as Record<string, unknown>
    const rawPackage = Object.hasOwn(container, 'package') ? container.package : payload
    if (!rawPackage || typeof rawPackage !== 'object' || Array.isArray(rawPackage))
      throw new IsmaError('El paquete remoto no incluye name, version, entry y source.')
    const pkg = rawPackage as Record<string, unknown>
    if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string' ||
        typeof pkg.entry !== 'string' || typeof pkg.source !== 'string')
      throw new IsmaError('El paquete remoto no incluye name, version, entry y source.')
    if (pkg.source.length > MAX_REMOTE_SOURCE_LENGTH)
      throw new IsmaError('El código del paquete remoto supera el límite seguro de tamaño.')

    const name = validateProjectName(pkg.name)
    const version = pkg.version
    if (expectedName && name !== expectedName)
      throw new IsmaError('El nombre del paquete remoto no coincide con el solicitado.')
    if (expectedVersion && version !== expectedVersion)
      throw new IsmaError('La versión del paquete remoto no coincide con la solicitada.')
    if (!REMOTE_SEMVER.test(version))
      throw new IsmaError(`La versión '${version}' del paquete remoto no es válida.`)
    const entry = pkg.entry
    if (path.extname(entry).toLocaleLowerCase('es') !== '.ic' ||
        entry.split('/').some((part: string) => !part || part === '.' || part === '..') ||
        /[\x00-\x1f\x7f\\:]/.test(entry) ||
        path.isAbsolute(entry) || path.win32.isAbsolute(entry))
      throw new IsmaError(`La entrada '${entry}' del paquete remoto debe ser un archivo .ic relativo.`)

    const dependencies = normalizeRemoteDependencies(pkg.dependencies, name)
    const computedIntegrity = computeIntegrity(pkg.source, dependencies)
    if (typeof pkg.integrity !== 'string' || !/^sha256-[a-f0-9]{64}$/.test(pkg.integrity))
      throw new IsmaError(`El paquete remoto '${name}' no incluye una integridad SHA-256 válida.`)
    if (pkg.integrity !== computedIntegrity)
      throw new IsmaError(`La verificación de integridad falló para el paquete '${name}'.`)

    const locked = existingLockPackages[name]
    if (options.frozenLockfile &&
        (!locked || registryId(locked) !== registryBase || locked.version !== version ||
         locked.integrity !== computedIntegrity))
      throw new IsmaError(`El paquete '${name}@${version}' no coincide con la versión e integridad fijadas en isma.lock.`)

    if (locked && registryId(locked) === registryBase) {
      if (locked.version !== version && !expectedVersion)
        throw new IsmaError(`La versión del paquete '${name}' no coincide con isma.lock; solicita la versión nueva explícitamente.`)
      if (locked.version === version && locked.integrity && locked.integrity !== computedIntegrity)
        throw new IsmaError(`La integridad del paquete '${name}' no coincide con isma.lock.`)
    }
    return { name, version, entry, source: pkg.source, integrity: computedIntegrity, dependencies, registry: registryBase }
  }

  async function resolvePackage(
    targetUrl: URL,
    expectedName: string | undefined,
    expectedVersion: string | undefined,
    stack: readonly string[],
  ): Promise<ResolvedRemotePackage> {
    if (expectedName && stack.includes(expectedName))
      throw new IsmaError(`Los paquetes forman un ciclo: ${[...stack, expectedName].join(' → ')}.`)
    if (expectedName && expectedVersion && stack.length > 0) {
      const declared = projectManifest.dependencies[expectedName]
      const declaredVersion = declared?.trim().match(/^registry:(.+)$/i)?.[1]
      if (declared !== undefined && (!declaredVersion || !REMOTE_SEMVER.test(declaredVersion) || declaredVersion !== expectedVersion))
        throw new IsmaError(`La dependencia transitiva '${expectedName}' entra en conflicto con la dependencia directa declarada en el proyecto.`)
    }
    if (expectedName) {
      const alreadyResolved = resolved.get(expectedName)
      if (alreadyResolved) {
        if (expectedVersion && alreadyResolved.version !== expectedVersion)
          throw new IsmaError(`El árbol requiere dos versiones de '${expectedName}' (${alreadyResolved.version} y ${expectedVersion}); usa una única versión compatible.`)
        return alreadyResolved
      }
    }
    if (resolved.size + visiting.length >= MAX_REMOTE_INSTALL_PACKAGES)
      throw new IsmaError(`El árbol supera el límite de ${MAX_REMOTE_INSTALL_PACKAGES} paquetes.`)

    const pkg = await fetchPackage(targetUrl, expectedName, expectedVersion)
    if (stack.includes(pkg.name))
      throw new IsmaError(`Los paquetes forman un ciclo: ${[...stack, pkg.name].join(' → ')}.`)
    const alreadyResolved = resolved.get(pkg.name)
    if (alreadyResolved) {
      if (alreadyResolved.version !== pkg.version)
        throw new IsmaError(`El árbol requiere dos versiones de '${pkg.name}' (${alreadyResolved.version} y ${pkg.version}); usa una única versión compatible.`)
      return alreadyResolved
    }

    visiting.push(pkg.name)
    try {
      totalSourceBytes += Buffer.byteLength(pkg.source, 'utf8')
      if (totalSourceBytes > MAX_REMOTE_INSTALL_BYTES)
        throw new IsmaError(`El árbol supera el límite seguro de ${MAX_REMOTE_INSTALL_BYTES} bytes.`)
      for (const [dependencyName, dependencyVersion] of Object.entries(pkg.dependencies)) {
        const dependencyTarget = new URL(requestBase)
        dependencyTarget.searchParams.set('nombre', dependencyName)
        dependencyTarget.searchParams.set('version', dependencyVersion)
        await resolvePackage(dependencyTarget, dependencyName, dependencyVersion, [...stack, pkg.name])
      }
      resolved.set(pkg.name, pkg)
      ordered.push(pkg)
      return pkg
    } finally {
      visiting.pop()
    }
  }

  const root = await resolvePackage(rootTarget, requestedName, requestedVersion, [])
  const existingRoot = existingLockPackages[root.name]
  if (!requestedVersion && existingRoot && registryId(existingRoot) === registryBase &&
      existingRoot.version !== root.version)
    throw new IsmaError(`La versión del paquete '${root.name}' no coincide con isma.lock; solicita la versión nueva explícitamente.`)

  await assertNotSymlink(projectManifestPath)
  const lockPath = path.join(projectRoot, 'isma.lock')
  await assertNotSymlink(lockPath)
  const packagesDirectory = await ensureSafeDirectories(projectRoot, ['.isma', 'paquetes'])
  const stagingRoot = await mkdtemp(path.join(packagesDirectory, '.isma-stage-'))
  const packageChanges: StagedPackageReplacement[] = []
  const fileChanges: StagedFileReplacement[] = []
  try {
    for (const pkg of ordered) {
      const destination = path.join(packagesDirectory, pkg.name)
      const original = await inspectInstallDirectory(destination)
      const entryParts = pkg.entry.split('/')
      await assertNoSymlinkInExistingPath(destination, ['isma.json'])
      await assertNoSymlinkInExistingPath(destination, entryParts)

      const stagingDirectory = path.join(stagingRoot, pkg.name)
      await mkdir(stagingDirectory)
      const installedManifest: IsmaManifest = {
        name: pkg.name,
        version: pkg.version,
        entry: pkg.entry,
        dependencies: Object.fromEntries(Object.entries(pkg.dependencies).map(([name, version]) => [name, `registry:${version}`])),
      }
      await writeStagedFile(path.join(stagingDirectory, 'isma.json'), `${JSON.stringify(installedManifest, null, 2)}\n`)
      const entryName = entryParts.pop()!
      const entryParent = await ensureSafeDirectories(stagingDirectory, entryParts)
      await writeStagedFile(path.join(entryParent, entryName), pkg.source)
      await validateStagedPackageTree(stagingDirectory)
      packageChanges.push({ destination, stagingDirectory, original, backedUp: false, installed: false })
    }

  if (options.frozenLockfile) {
    if (projectManifest.dependencies[root.name] !== `registry:${root.version}`)
      throw new IsmaError(`El manifiesto debe fijar '${root.name}' en registry:${root.version} para instalar con --frozen-lockfile.`)
  } else {
    projectManifest.dependencies[root.name] = `registry:${root.version}`
  }
  const lockUpdates: Record<string, LockEntry> = {}
  for (const pkg of ordered) {
    lockUpdates[pkg.name] = {
      version: pkg.version,
      source: pkg.registry,
      registry: pkg.registry,
      integrity: pkg.integrity,
    }
  }
  if (!options.frozenLockfile) {
    fileChanges.push(await stageFileReplacement(projectManifestPath, `${JSON.stringify(projectManifest, null, 2)}\n`))
    fileChanges.push(await stageFileReplacement(lockPath, lockFileContents(existingLockPackages, lockUpdates)))
  }
  await commitInstallTransaction(packagesDirectory, packageChanges, fileChanges)
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
    for (const change of fileChanges) await unlink(change.temporary).catch(() => {})
  }

  return { name: root.name, version: root.version, integrity: root.integrity, registry: root.registry }
}

export async function installRemotePackage(
  spec: string,
  projectDirectory = process.cwd(),
  options: RemoteRegistryOptions = {},
): Promise<{ name: string; version: string; integrity: string; registry: string }> {
  const projectRoot = await realpath(projectDirectory)
  return withProjectInstallLock(projectRoot, () => installRemotePackageUnlocked(spec, projectRoot, options))
}

export async function uninstallPackage(
  name: string,
  projectDirectory = process.cwd(),
): Promise<{ name: string; removed: string[] }> {
  const projectRoot = await realpath(projectDirectory)
  return withProjectInstallLock(projectRoot, async () => {
    const packageName = validateProjectName(name)
    const projectManifestPath = path.join(projectRoot, 'isma.json')
    const projectManifest = await readManifest(projectManifestPath)
    if (!Object.hasOwn(projectManifest.dependencies, packageName))
      throw new IsmaError(`El paquete '${packageName}' no está declarado como dependencia directa del proyecto.`)

    const lockPath = path.join(projectRoot, 'isma.lock')
    await assertNotSymlink(projectManifestPath)
    await assertNotSymlink(lockPath)
    const existingLockPackages = await readLockFile(projectRoot)
    const packagesDirectory = await ensureSafeDirectories(projectRoot, ['.isma', 'paquetes'])

    const reachableFrom = async (roots: readonly string[]): Promise<Set<string>> => {
      const reachable = new Set<string>()
      const pending = [...roots]
      while (pending.length) {
        const dependencyName = validateProjectName(pending.pop()!)
        if (reachable.has(dependencyName)) continue
        reachable.add(dependencyName)
        const directory = path.join(packagesDirectory, dependencyName)
        let info
        try { info = await lstat(directory) }
        catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue
          throw error
        }
        if (info.isSymbolicLink() || !info.isDirectory())
          throw new IsmaError(`La carpeta instalada de '${dependencyName}' no es segura.`)
        const manifest = await readManifest(path.join(directory, 'isma.json'))
        if (manifest.name !== dependencyName)
          throw new IsmaError(`El manifiesto instalado de '${dependencyName}' tiene otro nombre.`)
        pending.push(...Object.keys(manifest.dependencies))
      }
      return reachable
    }

    const previouslyReachable = await reachableFrom(Object.keys(projectManifest.dependencies))
    delete projectManifest.dependencies[packageName]
    const stillReachable = await reachableFrom(Object.keys(projectManifest.dependencies))
    const removed = [...previouslyReachable]
      .filter((dependency) => !stillReachable.has(dependency))
      .sort((left, right) => left.localeCompare(right, 'en'))

    const packageChanges: StagedPackageReplacement[] = []
    for (const dependency of removed) {
      const destination = path.join(packagesDirectory, dependency)
      const original = await inspectInstallDirectory(destination)
      if (!original) continue
      await assertNoSymlinkInExistingPath(destination, ['isma.json'])
      packageChanges.push({ destination, remove: true, original, backedUp: false, installed: false })
    }

    const fileChanges: StagedFileReplacement[] = []
    try {
      fileChanges.push(await stageFileReplacement(projectManifestPath, `${JSON.stringify(projectManifest, null, 2)}\n`))
      fileChanges.push(await stageFileReplacement(lockPath, lockFileContents(existingLockPackages, {}, removed)))
      await commitInstallTransaction(packagesDirectory, packageChanges, fileChanges)
    } finally {
      for (const change of fileChanges) await unlink(change.temporary).catch(() => {})
    }
    return { name: packageName, removed }
  })
}

export async function installPackage(
  spec: string,
  projectDirectory = process.cwd(),
  options: RemoteRegistryOptions = {},
): Promise<{
  name: string
  version: string
  mode: 'local' | 'remote'
  integrity?: string
}> {
  let localDirectory = false
  if (!/^https?:\/\//i.test(spec.trim())) {
    try { localDirectory = (await stat(path.resolve(projectDirectory, spec))).isDirectory() }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error }
  }
  if (!localDirectory && isRemotePackageSpec(spec)) {
    const installed = await installRemotePackage(
      spec,
      projectDirectory,
      options,
    )
    return {
      name: installed.name,
      version: installed.version,
      mode: 'remote',
      integrity: installed.integrity,
    }
  }
  if (options.frozenLockfile)
    throw new IsmaError('--frozen-lockfile solo se admite al instalar paquetes del registro remoto.')
  const installed = await installLocalPackage(spec, projectDirectory)
  return { name: installed.name, version: installed.version, mode: 'local' }
}

export async function searchRemotePackages(
  query = '',
  options: RemoteRegistryOptions = {},
): Promise<RegistryPackage[]> {
  let fetchFn = options.fetchImpl ?? fetch
  let url = assertSafeHttpUrl(options.registryUrl ?? DEFAULT_REGISTRY_URL, options.allowInsecureLocalhost)
  if (query.trim()) url.searchParams.set('q', query.trim())

  const signal = registrySignal(options)
  let response: Response
  try {
    response = await fetchFn(url.toString(), {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal,
    })
  } catch {
    throw new IsmaError('No se pudo consultar el registro remoto; comprueba la red y el tiempo de espera.')
  }

  if (!response.ok) {
    throw new IsmaError(
      `El registro remoto devolvió el error ${response.status}.`,
    )
  }
  const data = (await readRegistryJson(response)) as { packages?: RegistryPackage[] }
  return Array.isArray(data.packages) ? data.packages : []
}

export async function publishRemotePackage(
  projectDirectory = process.cwd(),
  options: RemoteRegistryOptions & {
    description?: string
    author?: string
  } = {},
): Promise<RegistryPackage> {
  const fetchFn = options.fetchImpl ?? fetch
  const manifest = await readManifest(path.join(projectDirectory, 'isma.json'))
  if (path.extname(manifest.entry).toLocaleLowerCase('es') !== '.ic') {
    throw new IsmaError(
      `La entrada del paquete '${manifest.name}' debe ser un archivo .ic.`,
    )
  }
  const source = await readSafePublicationSource(projectDirectory, manifest.entry)
  const url = assertSafeHttpUrl(options.registryUrl ?? DEFAULT_REGISTRY_URL, options.allowInsecureLocalhost)

  const signal = registrySignal(options)
  let response: Response
  try {
    response = await fetchFn(url.toString(), {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      signal,
      body: JSON.stringify({
        name: manifest.name,
        version: manifest.version,
        entry: manifest.entry,
        source,
        dependencies: manifest.dependencies,
        description: options.description,
        author: options.author,
      }),
    })
  } catch {
    throw new IsmaError('No se pudo publicar en el registro remoto; comprueba la red y el tiempo de espera.')
  }

  const data = (await readRegistryJson(response)) as {
    package?: RegistryPackage
    error?: string
  }
  if (!response.ok || !data.package) {
    throw new IsmaError(
      data.error ??
        `El registro remoto rechazó la publicación (${response.status}).`,
    )
  }
  return data.package
}
