import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { IsmaError } from './errors.js'
import { validateProjectName, type IsmaManifest } from './project.js'
import { computeIntegrity, type RegistryPackage } from './registry.js'

// de momento apunta a localhost pq no tengo servidor pagado para el registro xd
export const DEFAULT_REGISTRY_URL =
  process.env.ISMA_REGISTRY_URL || 'http://localhost:3000/api/registry'
// añadir comando "isma actualizar" cuando haya mas paquetes

interface LockEntry {
  version: string
  source: string
  registry?: string
  integrity?: string
}

export interface RemoteRegistryOptions {
  registryUrl?: string
  fetchImpl?: typeof fetch
}

async function readManifest(file: string): Promise<IsmaManifest> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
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
  return {
    name: manifest.name,
    version: manifest.version,
    entry: manifest.entry,
    dependencies: manifest.dependencies ?? {},
  }
}

async function updateLockFile(
  projectDirectory: string,
  name: string,
  entry: LockEntry,
): Promise<void> {
  const lockPath = path.join(projectDirectory, 'isma.lock')
  let existingPackages: Record<string, LockEntry> = {}
  try {
    const parsedLock = JSON.parse(await readFile(lockPath, 'utf8')) as {
      packages?: Record<string, LockEntry>
    }
    if (
      parsedLock &&
      typeof parsedLock === 'object' &&
      parsedLock.packages &&
      typeof parsedLock.packages === 'object'
    ) {
      existingPackages = parsedLock.packages
    }
  } catch {}
  const lock = {
    version: 1,
    packages: {
      ...existingPackages,
      [name]: entry,
    },
  }
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8')
}

function assertSafeHttpUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new IsmaError(
      `La dirección del registro '${rawUrl}' no es una URL válida.`,
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new IsmaError(
      'El registro remoto solo acepta direcciones http:// o https://.',
    )
  }
  return parsed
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

export async function installLocalPackage(
  source: string,
  projectDirectory = process.cwd(),
): Promise<{ name: string; version: string }> {
  let sourceDirectory = path.resolve(projectDirectory, source)
  const projectManifestPath = path.join(projectDirectory, 'isma.json')
  const packageManifest = await readManifest(
    path.join(sourceDirectory, 'isma.json'),
  )
  if (path.extname(packageManifest.entry).toLocaleLowerCase('es') !== '.ic') {
    throw new IsmaError(
      `La entrada del paquete '${packageManifest.name}' debe ser un archivo .ic.`,
    )
  }
  const projectManifest = await readManifest(projectManifestPath)
  const packagesDirectory = path.join(projectDirectory, '.isma', 'paquetes')
  let destination = path.join(packagesDirectory, packageManifest.name)
  if (
    sourceDirectory === projectDirectory ||
    destination.startsWith(`${sourceDirectory}${path.sep}`)
  ) {
    throw new IsmaError('Un proyecto no puede instalarse a sí mismo.')
  }
  await mkdir(packagesDirectory, { recursive: true })
  await cp(sourceDirectory, destination, {
    recursive: true,
    force: true,
    filter: (item) =>
      !item.split(path.sep).includes('.isma') &&
      !item.split(path.sep).includes('node_modules'),
  })
  projectManifest.dependencies[packageManifest.name] =
    `local:${path.relative(projectDirectory, sourceDirectory)}`
  await writeFile(
    projectManifestPath,
    `${JSON.stringify(projectManifest, null, 2)}\n`,
    'utf8',
  )
  await updateLockFile(projectDirectory, packageManifest.name, {
    version: packageManifest.version,
    source: sourceDirectory,
  })
  return { name: packageManifest.name, version: packageManifest.version }
}

export async function installRemotePackage(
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
  const projectManifestPath = path.join(projectDirectory, 'isma.json')
  const projectManifest = await readManifest(projectManifestPath)

  const trimmed = spec.trim()
  let targetUrl: URL
  let registryBase: string

  if (/^https?:\/\//i.test(trimmed)) {
    targetUrl = assertSafeHttpUrl(trimmed)
    registryBase = `${targetUrl.origin}${targetUrl.pathname}`
  } else {
    const [rawName, rawVersion] = trimmed.split('@')
    const packageName = validateProjectName(rawName)
    if (rawVersion && !/^\d+\.\d+\.\d+$/.test(rawVersion)) {
      throw new IsmaError(
        `La versión '${rawVersion}' no tiene formato semántico válido (ejemplo: 1.0.0).`,
      )
    }
    const base = assertSafeHttpUrl(options.registryUrl ?? DEFAULT_REGISTRY_URL)
    registryBase = base.toString()
    targetUrl = new URL(base.toString())
    targetUrl.searchParams.set('nombre', packageName)
    if (rawVersion) targetUrl.searchParams.set('version', rawVersion)
  }

  let response: Response
  try {
    response = await fetchFn(targetUrl.toString(), {
      headers: { Accept: 'application/json' },
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new IsmaError(
      `No se pudo conectar con el registro remoto (${targetUrl.origin}): ${detail}`,
    )
  }

  if (!response.ok) {
    let message = `El registro remoto respondió con código ${response.status}.`
    try {
      const payload = (await response.json()) as { error?: string }
      if (payload?.error) message = payload.error
    } catch {}
    throw new IsmaError(message)
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new IsmaError(
      'La respuesta del registro remoto no contiene JSON válido.',
    )
  }

  const pkg: any =
    payload && typeof payload === 'object' && 'package' in (payload as any)
      ? (payload as any).package
      : payload

  if (
    !pkg ||
    typeof pkg !== 'object' ||
    typeof pkg.name !== 'string' ||
    typeof pkg.version !== 'string' ||
    typeof pkg.entry !== 'string' ||
    typeof pkg.source !== 'string'
  ) {
    throw new IsmaError(
      'El paquete remoto no incluye name, version, entry y source.',
    )
  }

  const normalizedName = validateProjectName(pkg.name)
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) {
    throw new IsmaError(
      `La versión '${pkg.version}' del paquete remoto no es válida.`,
    )
  }
  if (
    path.extname(pkg.entry).toLocaleLowerCase('es') !== '.ic' ||
    pkg.entry.includes('..') ||
    path.isAbsolute(pkg.entry)
  ) {
    throw new IsmaError(
      `La entrada '${pkg.entry}' del paquete remoto debe ser un archivo .ic relativo.`,
    )
  }

  let computedIntegrity = computeIntegrity(pkg.source)
  if (
    typeof pkg.integrity === 'string' &&
    pkg.integrity &&
    pkg.integrity !== computedIntegrity
  ) {
    throw new IsmaError(
      `La verificación de integridad falló para el paquete '${normalizedName}'.`,
    )
  }

  const packagesDirectory = path.join(projectDirectory, '.isma', 'paquetes')
  const destination = path.join(packagesDirectory, normalizedName)
  await mkdir(destination, { recursive: true })

  const installedManifest: IsmaManifest = {
    name: normalizedName,
    version: pkg.version,
    entry: pkg.entry,
    dependencies: {},
  }
  await writeFile(
    path.join(destination, 'isma.json'),
    `${JSON.stringify(installedManifest, null, 2)}\n`,
    'utf8',
  )
  await writeFile(path.join(destination, pkg.entry), pkg.source, 'utf8')

  projectManifest.dependencies[normalizedName] = `registry:${pkg.version}`
  await writeFile(
    projectManifestPath,
    `${JSON.stringify(projectManifest, null, 2)}\n`,
    'utf8',
  )

  await updateLockFile(projectDirectory, normalizedName, {
    version: pkg.version,
    source: targetUrl.toString(),
    registry: registryBase,
    integrity: computedIntegrity,
  })

  return {
    name: normalizedName,
    version: pkg.version,
    integrity: computedIntegrity,
    registry: registryBase,
  }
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
  if (isRemotePackageSpec(spec)) {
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
  const installed = await installLocalPackage(spec, projectDirectory)
  return { name: installed.name, version: installed.version, mode: 'local' }
}

export async function searchRemotePackages(
  query = '',
  options: RemoteRegistryOptions = {},
): Promise<RegistryPackage[]> {
  let fetchFn = options.fetchImpl ?? fetch
  let url = assertSafeHttpUrl(options.registryUrl ?? DEFAULT_REGISTRY_URL)
  if (query.trim()) url.searchParams.set('q', query.trim())

  let response: Response
  try {
    response = await fetchFn(url.toString(), {
      headers: { Accept: 'application/json' },
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new IsmaError(`No se pudo consultar el registro remoto: ${detail}`)
  }

  if (!response.ok) {
    throw new IsmaError(
      `El registro remoto devolvió el error ${response.status}.`,
    )
  }
  const data = (await response.json()) as { packages?: RegistryPackage[] }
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
  const source = await readFile(
    path.join(projectDirectory, manifest.entry),
    'utf8',
  )
  const url = assertSafeHttpUrl(options.registryUrl ?? DEFAULT_REGISTRY_URL)

  let response: Response
  try {
    response = await fetchFn(url.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        name: manifest.name,
        version: manifest.version,
        entry: manifest.entry,
        source,
        description: options.description,
        author: options.author,
      }),
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new IsmaError(`No se pudo publicar en el registro remoto: ${detail}`)
  }

  const data = (await response.json()) as {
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
