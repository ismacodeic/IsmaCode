import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import { IsmaError } from './errors.js'
import { validateProjectName, type IsmaManifest } from './project.js'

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
  const file = path.join(directory, 'isma.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'))
  } catch {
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
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version))
    throw new IsmaError(
      `La versión del paquete '${manifest.name}' no es válida.`,
    )
  if (path.extname(manifest.entry).toLocaleLowerCase('es') !== '.ic') {
    throw new IsmaError(
      `La entrada del paquete '${manifest.name}' debe ser un archivo .ic.`,
    )
  }
  const entry = path.resolve(directory, manifest.entry)
  if (!entry.startsWith(`${directory}${path.sep}`))
    throw new IsmaError(
      `La entrada del paquete '${manifest.name}' sale de su carpeta.`,
    )
  return {
    name: manifest.name,
    version: manifest.version,
    entry: manifest.entry,
    dependencies: manifest.dependencies ?? {},
  }
}

async function expandPackages(
  source: string,
  projectDirectory: string,
  stack: readonly string[],
): Promise<string> {
  const expanded: string[] = []
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(PACKAGE_INSTRUCTION)
    if (!match) {
      expanded.push(line)
      continue
    }
    const name = validateProjectName(match[1])
    if (stack.includes(name)) {
      throw new IsmaError(
        `Los paquetes forman un ciclo: ${[...stack, name].join(' → ')}.`,
      )
    }
    const packageDirectory = path.join(
      projectDirectory,
      '.isma',
      'paquetes',
      name,
    )
    const manifest = await readPackageManifest(packageDirectory)
    if (manifest.name !== name)
      throw new IsmaError(
        `El paquete instalado como '${name}' declara llamarse '${manifest.name}'.`,
      )
    let packageSource: string
    try {
      packageSource = await readFile(
        path.join(packageDirectory, manifest.entry),
        'utf8',
      )
    } catch {
      throw new IsmaError(
        `No encuentro la entrada '${manifest.entry}' del paquete '${name}'.`,
      )
    }
    expanded.push(
      await expandPackages(packageSource, projectDirectory, [...stack, name]),
    )
  }
  return expanded.join('\n')
}

export async function loadProgramFile(file: string): Promise<string> {
  const resolved = path.resolve(file)
  let source: string
  try {
    source = await readFile(resolved, 'utf8')
  } catch {
    throw new IsmaError(`No encuentro el archivo '${resolved}'.`)
  }
  if (
    !PACKAGE_INSTRUCTION.test(
      source.split(/\r?\n/).find((line) => PACKAGE_INSTRUCTION.test(line)) ??
        '',
    )
  )
    return source
  const projectDirectory = await findProjectDirectory(path.dirname(resolved))
  if (!projectDirectory) {
    throw new IsmaError(
      'Para usar paquetes, el programa debe estar dentro de un proyecto con isma.json.',
    )
  }
  return expandPackages(source, projectDirectory, [])
}
