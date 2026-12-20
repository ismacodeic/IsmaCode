import { access, lstat, open, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { IsmaError } from './errors.js'
import { createRegistryStore, namespacePackageSource } from './registry.js'
import { validateProjectName, type IsmaManifest } from './project.js'

const MAX_EXPANDED_BYTES = 256_000
const MAX_PACKAGE_DEPTH = 64
const MAX_PACKAGE_INCLUSIONS = 1_000
const EXACT_PACKAGE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

async function safePackagePath(root: string, target: string): Promise<string> {
  const rootPath = await realpath(root)
  const requested = path.resolve(target)
  const relative = path.relative(rootPath, requested)
  if (!isInside(rootPath, requested)) throw new IsmaError('La ruta del paquete sale de su carpeta.')
  let current = rootPath
  const parts = relative ? relative.split(path.sep) : []
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index])
    const info = await lstat(current)
    if (info.isSymbolicLink() || (index < parts.length - 1 && !info.isDirectory()))
      throw new IsmaError('La ruta del paquete contiene un enlace simbólico o carpeta no válida.')
  }
  const resolved = await realpath(requested)
  if (!isInside(rootPath, resolved)) throw new IsmaError('La ruta del paquete sale de su carpeta.')
  const samePath = process.platform === 'win32'
    ? resolved.toLowerCase() === requested.toLowerCase()
    : resolved === requested
  if (!samePath) throw new IsmaError('La ruta del paquete sigue un enlace simbólico no permitido.')
  return resolved
}

async function readBounded(file: string, noFollow = false): Promise<string> {
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) |
    (noFollow ? (constants.O_NOFOLLOW ?? 0) : 0)
  let expectedFile: { dev: number; ino: number } | undefined
  let parentHandle: Awaited<ReturnType<typeof open>> | undefined
  let openedPath = file
  if (noFollow) {
    const before = await lstat(file)
    if (before.isSymbolicLink() || !before.isFile() || before.nlink > 1)
      throw new IsmaError('El paquete contiene un enlace simbólico o duro o un archivo no regular.')
    if (before.size > MAX_EXPANDED_BYTES) throw new IsmaError('El código supera el límite seguro de bytes.')
    expectedFile = { dev: before.dev, ino: before.ino }
    const parent = path.dirname(file)
    if (await realpath(parent) !== parent) throw new IsmaError('La carpeta del paquete cambió durante la lectura.')
    const parentBefore = await lstat(parent)
    if (parentBefore.isSymbolicLink() || !parentBefore.isDirectory())
      throw new IsmaError('La carpeta del paquete no es un directorio seguro.')
    parentHandle = await open(parent, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0))
    try {
      const parentOpened = await parentHandle.stat()
      if (parentOpened.dev !== parentBefore.dev || parentOpened.ino !== parentBefore.ino)
        throw new IsmaError('La carpeta del paquete cambió durante la lectura.')
      if (process.platform === 'linux') openedPath = path.join(`/proc/self/fd/${parentHandle.fd}`, path.basename(file))
    } catch (error) {
      await parentHandle.close().catch(() => {})
      parentHandle = undefined
      throw error
    }
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(openedPath, flags)
    const info = await handle.stat()
    if (expectedFile && (info.dev !== expectedFile.dev || info.ino !== expectedFile.ino))
      throw new IsmaError('El archivo del paquete cambió durante la lectura.')
    if (noFollow && info.nlink > 1) throw new IsmaError('El paquete contiene un enlace duro no permitido.')
    if (!info.isFile() || info.size > MAX_EXPANDED_BYTES) {
      throw new IsmaError('El archivo no es válido o supera el límite seguro de bytes.')
    }
    const bytes = Buffer.allocUnsafe(MAX_EXPANDED_BYTES + 1)
    let offset = 0
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, null)
      if (result.bytesRead === 0) break
      offset += result.bytesRead
    }
    if (offset > MAX_EXPANDED_BYTES) throw new IsmaError('El código supera el límite seguro de bytes.')
    return bytes.subarray(0, offset).toString('utf8')
  } finally {
    await handle?.close()
    await parentHandle?.close()
  }
}

const PACKAGE_INSTRUCTION =
  /^\s*(?:usa|utiliza|carga)\s+(?:el\s+)?paquete\s+([a-z0-9][a-z0-9-]{0,63})\s*$/i

export async function findProjectDirectory(
  start: string,
): Promise<string | undefined> {
  let current = path.resolve(start)
  while (true) {
    try {
      await access(path.join(current, 'isma.json'))
      return current
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  }
}

async function readPackageManifest(directory: string): Promise<IsmaManifest> {
  const file = await safePackagePath(directory, path.join(directory, 'isma.json'))
  let parsed: unknown
  try {
    parsed = JSON.parse(await readBounded(file, true))
  } catch (error) {
    if (error instanceof IsmaError) throw error
    throw new IsmaError(
      `El paquete de '${path.basename(directory)}' no tiene un archivo isma.json válido.`,
    )
  }
  if (!parsed || typeof parsed !== 'object')
    throw new IsmaError(
      `El paquete de '${path.basename(directory)}' no es válido.`,
    )
  let manifest = parsed as Partial<IsmaManifest>
  if (
    typeof manifest.name !== 'string' ||
    typeof manifest.version !== 'string' ||
    typeof manifest.entry !== 'string'
  ) {
    throw new IsmaError(
      `El paquete de '${path.basename(directory)}' debe indicar name, version y entry.`,
    )
  }
  validateProjectName(manifest.name)
  if (!EXACT_PACKAGE_VERSION.test(manifest.version))
    throw new IsmaError(
      `La versión del paquete '${manifest.name}' no es válida.`,
    )
  if (manifest.dependencies !== undefined &&
      (!manifest.dependencies || typeof manifest.dependencies !== 'object' ||
       Array.isArray(manifest.dependencies) || Object.keys(manifest.dependencies).length > 64 ||
       Object.values(manifest.dependencies).some((dependency) => typeof dependency !== 'string' || dependency.length > 512 || /[\x00-\x1f\x7f]/.test(dependency))))
    throw new IsmaError(`Las dependencias del paquete '${manifest.name}' no son válidas.`)
  const dependencies: Record<string, string> = {}
  for (const [dependencyName, dependencySpec] of Object.entries(manifest.dependencies ?? {})) {
    if (validateProjectName(dependencyName) !== dependencyName)
      throw new IsmaError(`El nombre de dependencia '${dependencyName}' no es válido.`)
    dependencies[dependencyName] = dependencySpec
  }
  if (path.extname(manifest.entry).toLocaleLowerCase('es') !== '.ic' ||
      path.isAbsolute(manifest.entry) || path.win32.isAbsolute(manifest.entry) ||
      /[\x00-\x1f\x7f\\:]/.test(manifest.entry) ||
      manifest.entry.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new IsmaError(
      `La entrada del paquete '${manifest.name}' debe ser un archivo .ic relativo y seguro.`,
    )
  }
  const entry = path.resolve(directory, manifest.entry)
  if (entry === directory || !isInside(directory, entry))
    throw new IsmaError(
      `La entrada del paquete '${manifest.name}' sale de su carpeta.`,
    )
  return {
    name: manifest.name,
    version: manifest.version,
    entry: manifest.entry,
    dependencies,
  }
}

function requiredInstalledDependencyVersion(spec: string, dependencyName: string): string | undefined {
  const value = spec.trim()
  if (/^local:/i.test(value)) return undefined
  const version = value.replace(/^registry:/i, '')
  if (!EXACT_PACKAGE_VERSION.test(version))
    throw new IsmaError(`La dependencia '${dependencyName}' no tiene una versión instalada válida.`)
  return version
}

export type ProgramSourceLocation = { file: string; line: number }
export type LoadedProgramFile = { source: string; sourceMap: ProgramSourceLocation[] }

type ExpandedLine = ProgramSourceLocation & { text: string; namespace?: string }
type ExpansionContext = { file: string; root?: string; namespace?: string }
type ExpansionState = {
  projectDirectory?: string
  includedPackages: Map<string, string>
  includedModules: Set<string>
  activeModules: Set<string>
  sourceCache: Map<string, string>
  bytes: number
  inclusions: number
  registry: ReturnType<typeof createRegistryStore>
}

const RELATIVE_MODULE_INSTRUCTION =
  /^\s*(?:usa|utiliza|carga)\s+(?:el\s+)?(m[oó]dulo|archivo|paquete)\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/i

function moduleDirective(line: string): string | undefined {
  const match = line.match(RELATIVE_MODULE_INSTRUCTION)
  if (!match) return undefined
  const quotedPath = match[2] ?? match[3]
  const rawPath = quotedPath ?? match[4]
  const isPackageName = match[1].toLocaleLowerCase('es') === 'paquete' &&
    !quotedPath && !rawPath.includes('/') && !rawPath.toLocaleLowerCase('es').endsWith('.ic')
  return isPackageName ? undefined : rawPath
}

function hasImports(source: string): boolean {
  return source.split(/\r?\n/).some((line) =>
    PACKAGE_INSTRUCTION.test(line) || moduleDirective(line) !== undefined,
  )
}

function identityLines(source: string, file: string): ExpandedLine[] {
  return source.split(/\r?\n/).map((text, index) => ({ text, file, line: index + 1 }))
}

function loadedFile(lines: ExpandedLine[]): LoadedProgramFile {
  return {
    source: lines.map((line) => line.text).join('\n'),
    sourceMap: lines.map(({ file, line }) => ({ file, line })),
  }
}

function formatImportPath(file: string, importingFile: string): string {
  if (file.startsWith('paquete ')) return file
  const relative = path.relative(path.dirname(importingFile), file)
  return relative || path.basename(file)
}

async function resolveRelativeModule(
  rawPath: string,
  context: ExpansionContext,
  sourceLine: number,
): Promise<string> {
  const invalid =
    rawPath.length > 512 ||
    /[\x00-\x1f\x7f\\:]/.test(rawPath) ||
    path.isAbsolute(rawPath) ||
    path.win32.isAbsolute(rawPath) ||
    path.extname(rawPath).toLocaleLowerCase('es') !== '.ic' ||
    !rawPath.startsWith('./') ||
    rawPath.slice(2).split('/').some((part) => !part || part === '.' || part === '..')
  if (invalid) {
    throw new IsmaError(`La ruta del módulo '${rawPath}' debe ser un archivo .ic relativo y seguro.`, {
      line: sourceLine,
      file: context.file,
    })
  }
  if (!context.root) {
    throw new IsmaError('Los paquetes oficiales no pueden cargar archivos locales.', {
      line: sourceLine,
      file: context.file,
    })
  }
  const target = path.resolve(path.dirname(context.file), ...rawPath.slice(2).split('/'))
  try {
    return await safePackagePath(context.root, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new IsmaError(`No encuentro el módulo relativo '${rawPath}'.`, {
        line: sourceLine,
        file: context.file,
      })
    }
    if (error instanceof IsmaError) {
      throw new IsmaError(error.message, { line: sourceLine, file: context.file, hint: error.hint })
    }
    throw error
  }
}

async function expandModuleFile(
  file: string,
  root: string,
  stack: readonly string[],
  state: ExpansionState,
  knownSource?: string,
  namespace?: string,
): Promise<ExpandedLine[]> {
  const canonical = await safePackagePath(root, file)
  if (state.activeModules.has(canonical)) {
    throw new IsmaError(`Los módulos forman un ciclo al cargar '${path.relative(root, canonical) || path.basename(canonical)}'.`)
  }
  if (state.includedModules.has(canonical)) return []
  if (state.inclusions >= MAX_PACKAGE_INCLUSIONS)
    throw new IsmaError(`Se superó el límite de ${MAX_PACKAGE_INCLUSIONS} módulos y paquetes incluidos.`)
  state.inclusions += 1
  state.includedModules.add(canonical)
  state.activeModules.add(canonical)
  let source = knownSource ?? state.sourceCache.get(canonical)
  if (source === undefined) {
    source = await readBounded(canonical, true)
    state.sourceCache.set(canonical, source)
  }
  try {
    return await expandSource(source, { file: canonical, root, ...(namespace ? { namespace } : {}) }, stack, state)
  } finally {
    state.activeModules.delete(canonical)
  }
}

async function expandBuiltinPackage(
  name: string,
  stack: readonly string[],
  state: ExpansionState,
  expectedVersion?: string,
): Promise<ExpandedLine[]> {
  if (stack.length > MAX_PACKAGE_DEPTH) throw new IsmaError('Demasiados paquetes anidados.')
  if (stack.includes(name))
    throw new IsmaError(`Los paquetes forman un ciclo: ${[...stack, name].join(' → ')}.`)
  const includedVersion = state.includedPackages.get(name)
  if (includedVersion !== undefined) {
    if (expectedVersion && includedVersion !== expectedVersion)
      throw new IsmaError(`El programa requiere dos versiones de '${name}' (${includedVersion} y ${expectedVersion}).`)
    return []
  }
  if (state.includedPackages.size >= MAX_PACKAGE_INCLUSIONS)
    throw new IsmaError(`Se superó el límite de ${MAX_PACKAGE_INCLUSIONS} paquetes incluidos.`)
  const pkg = state.registry.get(name, expectedVersion)
  if (!pkg) {
    throw new IsmaError(`No encuentro el paquete remoto '${name}'${expectedVersion ? ` versión ${expectedVersion}` : ''} en el registro.`, {
      hint: 'Consulta los paquetes oficiales disponibles en el playground o usa isma estudio para acceder a otros paquetes.',
    })
  }
  state.includedPackages.set(name, pkg.version)
  const expanded: ExpandedLine[] = []
  for (const [dependencyName, dependencyVersion] of Object.entries(pkg.dependencies ?? {}).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
    expanded.push(...await expandBuiltinPackage(dependencyName, [...stack, name], state, dependencyVersion))
  }
  const sourceFile = `paquete ${pkg.name}@${pkg.version}/principal.ic`
  expanded.push(...await expandSource(pkg.source, { file: sourceFile, namespace: name }, [...stack, name], state))
  return expanded
}

async function expandInstalledPackage(
  name: string,
  projectDirectory: string,
  stack: readonly string[],
  state: ExpansionState,
  expectedVersion?: string,
): Promise<ExpandedLine[]> {
  if (stack.length > MAX_PACKAGE_DEPTH) throw new IsmaError('Demasiados paquetes anidados.')
  if (stack.includes(name))
    throw new IsmaError(`Los paquetes forman un ciclo: ${[...stack, name].join(' → ')}.`)
  const includedVersion = state.includedPackages.get(name)
  if (includedVersion !== undefined) {
    if (expectedVersion && includedVersion !== expectedVersion)
      throw new IsmaError(`El programa requiere dos versiones de '${name}' (${includedVersion} y ${expectedVersion}).`)
    return []
  }
  if (state.includedPackages.size >= MAX_PACKAGE_INCLUSIONS)
    throw new IsmaError(`Se superó el límite de ${MAX_PACKAGE_INCLUSIONS} paquetes incluidos.`)

  const projectRoot = await realpath(projectDirectory)
  const packagesRoot = await safePackagePath(projectRoot, path.join(projectRoot, '.isma', 'paquetes'))
  let packageDirectory: string
  try { packageDirectory = await safePackagePath(packagesRoot, path.join(packagesRoot, name)) }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
      throw new IsmaError(`No encuentro el paquete o dependencia '${name}' instalado en el proyecto.`)
    throw error
  }
  let manifest: IsmaManifest
  try { manifest = await readPackageManifest(packageDirectory) }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
      throw new IsmaError(`No encuentro el manifiesto del paquete '${name}'.`)
    throw error
  }
  if (manifest.name !== name)
    throw new IsmaError(`El paquete instalado como '${name}' declara llamarse '${manifest.name}'.`)
  if (expectedVersion && manifest.version !== expectedVersion)
    throw new IsmaError(`La dependencia '${name}' requiere ${expectedVersion}, pero está instalada ${manifest.version}.`)
  state.includedPackages.set(name, manifest.version)

  const expanded: ExpandedLine[] = []
  for (const [dependencyName, dependencySpec] of Object.entries(manifest.dependencies).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
    const dependencyVersion = requiredInstalledDependencyVersion(dependencySpec, dependencyName)
    expanded.push(...await expandInstalledPackage(
      dependencyName,
      projectDirectory,
      [...stack, name],
      state,
      dependencyVersion,
    ))
  }

  try {
    const entry = await safePackagePath(packageDirectory, path.join(packageDirectory, manifest.entry))
    expanded.push(...await expandModuleFile(entry, packageDirectory, [...stack, name], state, undefined, name))
  } catch (error) {
    if (error instanceof IsmaError) throw error
    throw new IsmaError(`No encuentro la entrada '${manifest.entry}' del paquete '${name}'.`)
  }
  return expanded
}

async function expandSource(
  source: string,
  context: ExpansionContext,
  stack: readonly string[],
  state: ExpansionState,
): Promise<ExpandedLine[]> {
  if (stack.length > MAX_PACKAGE_DEPTH) throw new IsmaError('Demasiados paquetes anidados.')
  const expanded: ExpandedLine[] = []
  const lines = source.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const lineNumber = index + 1
    const relativePath = moduleDirective(line)
    if (relativePath !== undefined) {
      if (/^[\t ]/.test(line)) {
        throw new IsmaError('Usa el módulo solo puede aparecer en el nivel principal, sin indentación.', {
          line: lineNumber,
          file: context.file,
        })
      }
      if (!context.root) {
        throw new IsmaError('Los paquetes oficiales no pueden cargar archivos locales.', {
          line: lineNumber,
          file: context.file,
        })
      }
      const target = await resolveRelativeModule(relativePath, context, lineNumber)
      expanded.push(...await expandModuleFile(target, context.root, stack, state, undefined, context.namespace))
      continue
    }
    const match = line.match(PACKAGE_INSTRUCTION)
    if (match) {
      const name = validateProjectName(match[1])
      try {
        expanded.push(...(state.projectDirectory
          ? await expandInstalledPackage(name, state.projectDirectory, stack, state)
          : await expandBuiltinPackage(name, stack, state)))
      } catch (error) {
        if (error instanceof IsmaError && !error.line)
          throw new IsmaError(error.message, { line: lineNumber, file: context.file, hint: error.hint })
        throw error
      }
      continue
    }
    state.bytes += Buffer.byteLength(line, 'utf8') + 1
    if (state.bytes > MAX_EXPANDED_BYTES)
      throw new IsmaError('El código expandido supera el límite seguro de bytes.', {
        line: lineNumber,
        file: context.file,
      })
    expanded.push({ text: line, file: context.file, line: lineNumber, ...(context.namespace ? { namespace: context.namespace } : {}) })
  }
  return expanded
}

function namespaceImportedPackages(lines: ExpandedLine[]): ExpandedLine[] {
  const grouped = new Map<string, number[]>()
  for (const [index, line] of lines.entries()) {
    if (!line.namespace) continue
    const indexes = grouped.get(line.namespace) ?? []
    indexes.push(index)
    grouped.set(line.namespace, indexes)
  }
  for (const [namespace, indexes] of grouped) {
    const source = indexes.map((index) => lines[index].text).join('\n')
    const transformed = namespacePackageSource(source, namespace).split('\n')
    if (transformed.length !== indexes.length)
      throw new IsmaError('No se pudo conservar el mapa de origen del paquete.')
    indexes.forEach((lineIndex, index) => { lines[lineIndex].text = transformed[index] })
  }
  if (Buffer.byteLength(lines.map(({ text }) => text).join('\n'), 'utf8') > MAX_EXPANDED_BYTES)
    throw new IsmaError('El código expandido supera el límite seguro de bytes.')
  return lines
}

export function mapProgramSourceError(
  error: unknown,
  loaded: LoadedProgramFile,
  mainFile: string,
): unknown {
  if (!(error instanceof IsmaError) || !error.line) return error
  const location = loaded.sourceMap[error.line - 1]
  if (!location) return error
  const sameFile = !location.file.startsWith('paquete ') &&
    path.resolve(location.file) === path.resolve(mainFile)
  if (sameFile && error.line === location.line && !error.file) return error
  return new IsmaError(error.message, {
    line: location.line,
    ...(sameFile ? {} : { file: formatImportPath(location.file, mainFile) }),
    hint: error.hint,
  })
}

export async function loadProgramFileWithMap(file: string): Promise<LoadedProgramFile> {
  const resolved = path.resolve(file)
  let source: string
  try {
    source = await readBounded(resolved)
  } catch (error) {
    if (error instanceof IsmaError) throw error
    throw new IsmaError(`No encuentro el archivo '${resolved}'.`)
  }
  if (!hasImports(source)) {
    return { source, sourceMap: identityLines(source, resolved).map(({ file: sourceFile, line }) => ({ file: sourceFile, line })) }
  }

  const projectDirectory = await findProjectDirectory(path.dirname(resolved))
  let realFile: string
  try { realFile = await realpath(resolved) }
  catch { realFile = resolved }
  let allowedRoot: string
  try { allowedRoot = await realpath(projectDirectory ?? path.dirname(realFile)) }
  catch { allowedRoot = path.dirname(realFile) }
  if (!isInside(allowedRoot, realFile)) {
    if (projectDirectory)
      throw new IsmaError('El archivo principal sale de la carpeta del proyecto.')
    allowedRoot = path.dirname(realFile)
  }
  const state: ExpansionState = {
    ...(projectDirectory ? { projectDirectory: allowedRoot } : {}),
    includedPackages: new Map(),
    includedModules: new Set(),
    activeModules: new Set(),
    sourceCache: new Map([[realFile, source]]),
    bytes: 0,
    inclusions: 0,
    registry: createRegistryStore(),
  }
  const expanded = namespaceImportedPackages(await expandModuleFile(realFile, allowedRoot, [], state, source))
  return loadedFile(expanded)
}

export async function loadProgramFile(file: string): Promise<string> {
  return (await loadProgramFileWithMap(file)).source
}
