import { createHash } from 'node:crypto'
import path from 'node:path'
import { BUILTIN_PACKAGE_SOURCES, LEGACY_GAMES_SOURCE } from './builtin-package-data.js'
import { IsmaError } from './errors.js'
import { parseProgram } from './parser.js'
import { validateProjectName } from './project.js'
import { normalizeMemoryName, normalizeText } from './text.js'

export type RegistryPackage = {
  name: string
  version: string
  description: string
  author: string
  entry: string
  source: string
  integrity: string
  dependencies?: Record<string, string>
  tags: string[]
  publishedAt: string
}

export type PublishPackageInput = {
  name: string
  version: string
  description?: string
  author?: string
  entry?: string
  source: string
  dependencies?: Record<string, string>
  tags?: string[]
}

const MAX_PACKAGE_SOURCE_LENGTH = 50_000
const MAX_PACKAGE_DEPENDENCIES = 64
const MAX_REGISTRY_PACKAGES = 256
const MAX_REGISTRY_SOURCE_BYTES = 4_000_000
const SEMVER_REGEX = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function normalizePackageDependencies(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new IsmaError('Las dependencias del paquete deben ser un objeto de versiones exactas.')
  const entries = Object.entries(value)
  if (entries.length > MAX_PACKAGE_DEPENDENCIES)
    throw new IsmaError(`Un paquete no puede declarar más de ${MAX_PACKAGE_DEPENDENCIES} dependencias.`)
  const dependencies: Record<string, string> = {}
  for (const [rawName, rawVersion] of entries) {
    const name = validateProjectName(rawName)
    if (name !== rawName)
      throw new IsmaError(`El nombre de dependencia '${rawName}' debe escribirse en minúsculas.`)
    if (typeof rawVersion !== 'string')
      throw new IsmaError(`La versión de la dependencia '${name}' debe ser una versión semántica exacta.`)
    const version = rawVersion.trim().replace(/^registry:/i, '')
    if (!SEMVER_REGEX.test(version))
      throw new IsmaError(`La dependencia '${name}' debe fijar una versión exacta (por ejemplo 1.2.3).`)
    dependencies[name] = version
  }
  return dependencies
}
const PACKAGE_INSTRUCTION =
  /^\s*(?:usa|utiliza|carga)\s+(?:el\s+)?paquete\s+([a-z0-9][a-z0-9-]{0,63})\s*$/i

export function computeIntegrity(source: string, dependencies?: Record<string, string>): string {
  const sortedDependencies = Object.entries(dependencies ?? {}).sort(([a], [b]) => a.localeCompare(b, 'en'))
  const content = sortedDependencies.length
    ? `IsmaCode package v2\0${JSON.stringify(source)}\0${JSON.stringify(sortedDependencies)}`
    : source
  return `sha256-${createHash('sha256').update(content, 'utf8').digest('hex')}`
}

function buildBuiltinPackage(
  spec: Omit<RegistryPackage, 'integrity'>,
): RegistryPackage {
  return {
    ...spec,
    integrity: computeIntegrity(spec.source, spec.dependencies),
  }
}

const BUILTIN_PACKAGES: RegistryPackage[] = [
  buildBuiltinPackage({
    name: 'matematicas',
    version: '1.0.0',
    description:
      'Utilidades matemáticas en español natural: doble, cuadrado, porcentaje y promedio.',
    author: 'IsmaRagnar',
    entry: 'principal.ic',
    tags: ['matematicas', 'calculos', 'oficial'],
    publishedAt: '2026-01-15T10:00:00.000Z',
    source: BUILTIN_PACKAGE_SOURCES.matematicas.source,
  }),
  buildBuiltinPackage({
    name: 'textos',
    version: '1.0.0',
    description:
      'Utilidades de formato de texto y saludos reutilizables para proyectos IsmaCode.',
    author: 'IsmaRagnar',
    entry: 'principal.ic',
    tags: ['texto', 'formato', 'oficial'],
    publishedAt: '2026-01-15T10:05:00.000Z',
    source: BUILTIN_PACKAGE_SOURCES.textos.source,
  }),
  buildBuiltinPackage({
    name: 'juegos-base',
    version: '1.0.1',
    description:
      'Fórmulas de puntuación, multiplicadores de racha y rangos para videojuegos 2D.',
    author: 'IsmaRagnar',
    entry: 'principal.ic',
    tags: ['juegos', 'arcade', 'oficial'],
    publishedAt: '2026-01-15T10:10:00.000Z',
    source: BUILTIN_PACKAGE_SOURCES['juegos-base'].source,
  }),
  buildBuiltinPackage({
    name: 'validadores',
    version: '1.0.0',
    description: 'Validaciones reutilizables de edad, notas y rangos seguros.',
    author: 'IsmaRagnar',
    entry: 'principal.ic',
    tags: ['validacion', 'seguridad', 'oficial'],
    publishedAt: '2026-01-15T10:15:00.000Z',
    source: BUILTIN_PACKAGE_SOURCES.validadores.source,
  }),
]

// conservamos la versión anterior para no romper instalaciones fijadas por integridad.
const LEGACY_GAMES_PACKAGE = buildBuiltinPackage({
  ...BUILTIN_PACKAGES.find((pkg) => pkg.name === 'juegos-base')!,
  version: '1.0.0',
  source: LEGACY_GAMES_SOURCE,
})
const BUILTIN_NAMES = new Set(BUILTIN_PACKAGES.map((pkg) => pkg.name))

type RegistryMap = Map<string, RegistryPackage>
const MAX_REGISTRY_VERSIONS = 1024
const versionStores = new WeakMap<RegistryMap, Map<string, Map<string, RegistryPackage>>>()
function versionsFor(store: RegistryMap): Map<string, Map<string, RegistryPackage>> {
  let versions = versionStores.get(store)
  if (!versions) {
    versions = new Map()
    for (const pkg of store.values()) versions.set(pkg.name, new Map([[pkg.version, pkg]]))
    const games = versions.get(LEGACY_GAMES_PACKAGE.name)
    if (games) games.set(LEGACY_GAMES_PACKAGE.version, LEGACY_GAMES_PACKAGE)
    versionStores.set(store, versions)
  }
  return versions
}
function compareVersions(a: string, b: string): number {
  const aa = a.split('.'), bb = b.split('.')
  for (let i = 0; i < 3; i++) {
    if (aa[i].length !== bb[i].length) return aa[i].length - bb[i].length
    if (aa[i] !== bb[i]) return aa[i] < bb[i] ? -1 : 1
  }
  return 0
}
function copyPackage(pkg: RegistryPackage): RegistryPackage {
  return {
    ...pkg,
    ...(pkg.dependencies ? { dependencies: { ...pkg.dependencies } } : {}),
    tags: [...pkg.tags],
  }
}
function newRegistryMap(): RegistryMap {
  return new Map(BUILTIN_PACKAGES.map((pkg) => [pkg.name, copyPackage(pkg)]))
}
const registryStore = newRegistryMap()

export function createRegistryStore(options: { validatePublication?: (source: string, context: unknown) => Promise<void> } = {}) {
  const store = newRegistryMap()
  return {
    list: (query?: string) => listRegistryPackages(query, store),
    get: (name: string, version?: string) => getRegistryPackage(name, version, store),
    publish: (input: PublishPackageInput) => publishToRegistry(input, store),
    // el validador lo configura el servidor, no la petición.
    // tras el await revisamos cuota e inmutabilidad otra vez para cerrar carreras.
    publishAsync: async (input: PublishPackageInput, context?: unknown) => {
      if (!options.validatePublication || !input || typeof input !== 'object') return publishToRegistry(input, store)
      const snapshot: PublishPackageInput = {
        ...input,
        tags: Array.isArray(input.tags) ? [...input.tags] : input.tags,
        dependencies: input.dependencies && typeof input.dependencies === 'object' && !Array.isArray(input.dependencies)
          ? { ...input.dependencies }
          : input.dependencies,
      }
      if (typeof snapshot.source !== 'string' || !snapshot.source.trim() || snapshot.source.length > MAX_PACKAGE_SOURCE_LENGTH)
        return publishToRegistry(snapshot, store)
      if (typeof snapshot.name !== 'string') return publishToRegistryCore(snapshot, store, false)
      const packageName = validateProjectName(snapshot.name)
      const dependencies = normalizePackageDependencies(snapshot.dependencies)
      snapshot.dependencies = dependencies
      const validationSource = expandPackageSourceForValidation(snapshot.source, packageName, dependencies, store)
      await options.validatePublication(validationSource, context)
      return publishToRegistryCore(snapshot, store, true)
    },
    expand: (source: string) => expandRegistryPackages(source, [], { chars: 0, inclusions: 0 }, store),
  }
}

export function listRegistryPackages(query?: string, store: RegistryMap = registryStore): RegistryPackage[] {
  const all = Array.from(store.values(), copyPackage)
  const normalized = query ? normalizeText(query) : undefined
  if (!normalized) return all
  return all.filter(
    (pkg) =>
      normalizeText(pkg.name).includes(normalized) ||
      normalizeText(pkg.description).includes(normalized) ||
      pkg.tags.some((tag) => normalizeText(tag).includes(normalized)),
  )
}

export function getRegistryPackage(
  name: string,
  version?: string,
  store: RegistryMap = registryStore,
): RegistryPackage | undefined {
  let normalizedName: string
  try {
    normalizedName = validateProjectName(name)
  } catch {
    return undefined
  }
  const pkg = store.get(normalizedName)
  if (!pkg) return undefined
  if (version) {
    const selected = versionsFor(store).get(normalizedName)?.get(version.trim())
    return selected ? copyPackage(selected) : undefined
  }
  return copyPackage(pkg)
}

export function publishToRegistry(input: PublishPackageInput, store: RegistryMap = registryStore): RegistryPackage {
  return publishToRegistryCore(input, store, false)
}

function publishToRegistryCore(input: PublishPackageInput, store: RegistryMap, validated: boolean): RegistryPackage {
  if (!input || typeof input !== 'object') {
    throw new IsmaError('Faltan los datos del paquete a publicar.')
  }
  if (typeof input.name !== 'string') {
    throw new IsmaError('Falta el nombre del paquete.')
  }
  const name = validateProjectName(input.name)
  if (BUILTIN_NAMES.has(name)) throw new IsmaError(`El paquete oficial '${name}' está protegido y no se puede sobrescribir.`)
  const dependencies = normalizePackageDependencies(input.dependencies)
  if (Object.hasOwn(dependencies, name))
    throw new IsmaError(`El paquete '${name}' no puede depender de sí mismo.`)
  if (
    typeof input.version !== 'string' ||
    input.version.trim().length > 128 ||
    !SEMVER_REGEX.test(input.version.trim())
  ) {
    throw new IsmaError(
      'La versión del paquete debe tener formato semántico (por ejemplo 1.0.0).',
    )
  }
  let version = input.version.trim()
  let entry =
    typeof input.entry === 'string' && input.entry.trim()
      ? input.entry.trim()
      : 'principal.ic'
  if (
    path.extname(entry).toLocaleLowerCase('es') !== '.ic' ||
    entry.split('/').includes('..') ||
    /[\x00-\x1f\x7f\\:]/.test(entry) ||
    path.posix.isAbsolute(entry)
  ) {
    throw new IsmaError(
      'La entrada del paquete debe ser un archivo .ic relativo dentro del paquete.',
    )
  }
  if (typeof input.source !== 'string' || !input.source.trim()) {
    throw new IsmaError('El paquete debe incluir código IsmaCode válido.')
  }
  if (input.source.length > MAX_PACKAGE_SOURCE_LENGTH) {
    throw new IsmaError(
      `El código del paquete supera el límite de ${MAX_PACKAGE_SOURCE_LENGTH} caracteres.`,
    )
  }
  const existing = store.get(name)
  if (!existing && store.size >= MAX_REGISTRY_PACKAGES) {
    throw new IsmaError(`El registro alcanzó el límite de ${MAX_REGISTRY_PACKAGES} paquetes.`)
  }
  const versions = versionsFor(store)
  if (versions.get(name)?.has(version))
    throw new IsmaError(`La versión '${version}' del paquete '${name}' ya está publicada y no se puede sobrescribir.`)
  let totalBytes = Buffer.byteLength(input.source, 'utf8')
  let versionCount = 0
  for (const history of versions.values()) {
    for (const pkg of history.values()) {
      versionCount++
      totalBytes += Buffer.byteLength(pkg.source, 'utf8')
    }
  }
  if (versionCount >= MAX_REGISTRY_VERSIONS)
    throw new IsmaError(`El registro alcanzó el límite de ${MAX_REGISTRY_VERSIONS} versiones.`)
  if (totalBytes > MAX_REGISTRY_SOURCE_BYTES) {
    throw new IsmaError('El registro alcanzó el límite seguro de almacenamiento.')
  }
  if (!validated) parseProgram(expandPackageSourceForValidation(input.source, name, dependencies, store))

  const description =
    typeof input.description === 'string' && input.description.trim()
      ? input.description.trim().slice(0, 240)
      : `Paquete ${name} publicado en el registro de IsmaCode.`
  const author =
    typeof input.author === 'string' && input.author.trim()
      ? input.author.trim().slice(0, 80)
      : 'Comunidad IsmaCode'
  const tags = Array.isArray(input.tags)
    ? [...new Set(input.tags
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().toLocaleLowerCase('es').slice(0, 32)))].slice(0, 6)
    : []
  if (!tags.length) tags.push('comunidad')

  const pkg: RegistryPackage = {
    name,
    version,
    description,
    author,
    entry,
    source: input.source,
    integrity: computeIntegrity(input.source, dependencies),
    ...(Object.keys(dependencies).length ? { dependencies } : {}),
    tags,
    publishedAt: new Date().toISOString(),
  }
  let history = versions.get(name)
  if (!history) { history = new Map(); versions.set(name, history) }
  history.set(version, pkg)
  if (!existing || compareVersions(version, existing.version) > 0) store.set(name, pkg)
  return copyPackage(pkg)
}

type RegistryExpansionState = { chars: number; inclusions: number; included?: Map<string, string> }

type PackageTaskHeader = { line: number; name: string; start: number; end: number }

function packageTaskHeader(line: string, index: number): PackageTaskHeader | undefined {
  const indent = line.length - line.trimStart().length
  const content = line.slice(indent).trimEnd()
  if (!content.endsWith(':')) return undefined
  const header = content.slice(0, -1)
  const keyword = header.match(/^(?:(?:tarea|definir|funci[oó]n)\s+|para\s+)/i)
  if (!keyword) return undefined
  const normalized = normalizeText(header)
  if (normalizeText(keyword[0]).startsWith('para ') &&
      (/^para cada\b/.test(normalized) || /^para .+ desde .+ hasta .+$/.test(normalized)))
    return undefined
  const rest = header.slice(keyword[0].length)
  const separator = /\s+(?:necesita|con|recibe)\s+/i.exec(rest)
  const rawName = (separator ? rest.slice(0, separator.index) : rest).trim()
  const name = normalizeMemoryName(rawName)
  if (!name) return undefined
  const nameOffset = indent + keyword[0].length + rest.indexOf(rawName)
  return { line: index, name, start: nameOffset, end: nameOffset + rawName.length }
}

function rewriteUnquoted(source: string, transform: (segment: string) => string): string {
  const closes: Record<string, string> = { '"': '"', "'": "'", '“': '”', '‘': '’' }
  let output = ''
  let segmentStart = 0
  let closing: string | undefined
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (closing) {
      if (char === String.fromCharCode(92)) index++
      else if (char === closing) {
        output += source.slice(segmentStart, index + 1)
        segmentStart = index + 1
        closing = undefined
      }
    } else if (Object.hasOwn(closes, char)) {
      output += transform(source.slice(segmentStart, index))
      segmentStart = index
      closing = closes[char]
    }
  }
  return output + (closing ? source.slice(segmentStart) : transform(source.slice(segmentStart)))
}

type PackageTaskNameNode = { children: Map<string, PackageTaskNameNode>; name?: string }
type PackageTaskCallRewriter = { prefixPattern: RegExp; names: PackageTaskNameNode; namespace: string }

function createPackageTaskCallRewriter(
  taskNames: readonly string[],
  namespace: string,
): PackageTaskCallRewriter {
  const names: PackageTaskNameNode = { children: new Map() }
  for (const name of taskNames) {
    let node = names
    for (const word of name.split(/\s+/)) {
      const key = normalizeText(word)
      let child = node.children.get(key)
      if (!child) {
        child = { children: new Map() }
        node.children.set(key, child)
      }
      node = child
    }
    node.name = name
  }
  return {
    prefixPattern: /(?:\b(?:haz|ejecuta|realiza)\s+|\bllama\s+a\s+|\b(?:el\s+)?resultado\s+de\s+)/giu,
    names,
    namespace,
  }
}

function isPackageTaskCallBoundary(source: string, index: number): boolean {
  if (index >= source.length) return true
  const remainder = source.slice(index)
  if (/^\s+(?:con|y|e|mas|más|menos|por|entre|dividido\s+por|es)\b/iu.test(remainder)) return true
  if (/[)\]}]/u.test(source[index])) return true
  if (!/[.,;:!?]/u.test(source[index])) return false
  let after = index
  while (after < source.length && /[.,;:!?]/u.test(source[after])) after++
  if (after >= source.length || /[)\]}]/u.test(source[after])) return true
  return /^\s+(?:con|y|e|mas|más|menos|por|entre|dividido\s+por|es)\b/iu.test(source.slice(after))
}

function matchPackageTaskName(
  source: string,
  start: number,
  root: PackageTaskNameNode,
): { end: number; name: string } | undefined {
  let node = root
  let cursor = start
  let match: { end: number; name: string } | undefined
  while (cursor < source.length) {
    let tokenEnd = cursor
    while (tokenEnd < source.length && !/\s/u.test(source[tokenEnd])) tokenEnd++
    const token = source.slice(cursor, tokenEnd)
    if (!token) break
    let matchedEnd = tokenEnd
    let child = node.children.get(normalizeText(token))
    if (!child) {
      const core = token.replace(/[.,;:!?]+$/u, '')
      matchedEnd = tokenEnd - (token.length - core.length)
      if (!core || !isPackageTaskCallBoundary(source, matchedEnd)) break
      child = node.children.get(normalizeText(core))
    }
    if (!child) break
    node = child
    if (node.name && isPackageTaskCallBoundary(source, matchedEnd)) match = { end: matchedEnd, name: node.name }
    if (tokenEnd === source.length) break
    let next = tokenEnd
    while (next < source.length && /\s/u.test(source[next])) next++
    if (next === tokenEnd || next === source.length) break
    cursor = next
  }
  return match
}

function rewritePackageTaskCalls(line: string, rewriter: PackageTaskCallRewriter): string {
  const trimmed = line.trimStart()
  const normalized = normalizeText(trimmed)
  if (trimmed.startsWith('#') || trimmed.startsWith('//') ||
      normalized.startsWith('nota:') || normalized.startsWith('comentario:')) return line
  return rewriteUnquoted(line, (segment) => {
    let output = ''
    let cursor = 0
    rewriter.prefixPattern.lastIndex = 0
    let prefix: RegExpExecArray | null
    while ((prefix = rewriter.prefixPattern.exec(segment)) !== null) {
      const nameStart = rewriter.prefixPattern.lastIndex
      const task = matchPackageTaskName(segment, nameStart, rewriter.names)
      if (!task) continue
      output += segment.slice(cursor, prefix.index) + prefix[0] + `${rewriter.namespace}.${task.name}`
      cursor = task.end
      rewriter.prefixPattern.lastIndex = task.end
    }
    return output + segment.slice(cursor)
  })
}

/** deja las tareas con su namespace y cualifica también las llamadas internas. */
export function namespacePackageSource(source: string, namespace: string): string {
  const lines = source.split(/\r?\n/)
  const headers = lines.flatMap((line, index) => {
    const header = packageTaskHeader(line, index)
    return header ? [header] : []
  })
  if (!headers.length) return source
  const taskNames = [...new Set(headers.map(({ name }) => name))]
    .sort((left, right) => right.length - left.length)
  const byLine = new Map(headers.map((header) => [header.line, header]))
  const qualifiedNamespace = normalizeMemoryName(namespace)
  const rewriter = createPackageTaskCallRewriter(taskNames, qualifiedNamespace)
  return lines.map((line, index) => {
    const header = byLine.get(index)
    const renamed = header
      ? `${line.slice(0, header.start)}${qualifiedNamespace}.${header.name}${line.slice(header.end)}`
      : line
    return rewritePackageTaskCalls(renamed, rewriter)
  }).join('\n')
}

function expandRegistryPackage(
  name: string,
  expectedVersion: string | undefined,
  stack: readonly string[],
  state: RegistryExpansionState,
  store: RegistryMap,
): string {
  if (stack.length > 64) throw new IsmaError('Demasiados paquetes anidados.')
  if (stack.includes(name))
    throw new IsmaError(`Los paquetes forman un ciclo: ${[...stack, name].join(' → ')}.`)
  if (++state.inclusions > 1000) throw new IsmaError('Se superó el límite de inclusiones de paquetes.')
  const pkg = getRegistryPackage(name, expectedVersion, store)
  if (!pkg) {
    throw new IsmaError(
      `No encuentro el paquete remoto '${name}'${expectedVersion ? ` versión ${expectedVersion}` : ''} en el registro.`,
      { hint: 'Consulta los paquetes disponibles con "isma buscar" o en el Registro de paquetes.' },
    )
  }
  if (expectedVersion && pkg.version !== expectedVersion)
    throw new IsmaError(`La dependencia '${name}' requiere ${expectedVersion}, pero el registro devolvió ${pkg.version}.`)
  const included = state.included ?? (state.included = new Map())
  const previousVersion = included.get(name)
  if (previousVersion) {
    if (previousVersion !== pkg.version)
      throw new IsmaError(`El programa requiere dos versiones de '${name}' (${previousVersion} y ${pkg.version}).`)
    return ''
  }
  included.set(name, pkg.version)
  const expanded = []
  for (const [dependencyName, dependencyVersion] of Object.entries(pkg.dependencies ?? {}).sort(([a], [b]) => a.localeCompare(b, 'en')))
    expanded.push(expandRegistryPackage(dependencyName, dependencyVersion, [...stack, name], state, store))
  expanded.push(expandRegistryPackages(namespacePackageSource(pkg.source, name), [...stack, name], state, store))
  return expanded.join('\n')
}

export function expandRegistryPackages(
  source: string,
  stack: readonly string[] = [],
  state: RegistryExpansionState = { chars: 0, inclusions: 0 },
  store: RegistryMap = registryStore,
): string {
  if (stack.length > 64) throw new IsmaError('Demasiados paquetes anidados.')
  const expanded: string[] = []
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(PACKAGE_INSTRUCTION)
    if (!match) {
      state.chars += line.length + 1
      if (state.chars > 100_000) throw new IsmaError('El código expandido supera el límite de 100000 caracteres.')
      expanded.push(line)
      continue
    }
    if (/^[\t ]/.test(line)) throw new IsmaError('Usa el paquete solo puede aparecer en el nivel principal, sin indentación.')
    const name = validateProjectName(match[1])
    expanded.push(expandRegistryPackage(name, undefined, stack, state, store))
  }
  return expanded.join('\n')
}

function expandPackageSourceForValidation(
  source: string,
  packageName: string,
  dependencies: Record<string, string>,
  store: RegistryMap,
): string {
  const state: RegistryExpansionState = { chars: 0, inclusions: 0, included: new Map() }
  const expanded = Object.entries(dependencies)
    .sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([name, version]) => expandRegistryPackage(name, version, [], state, store))
  expanded.push(expandRegistryPackages(namespacePackageSource(source, packageName), [], state, store))
  return expanded.join('\n')
}
