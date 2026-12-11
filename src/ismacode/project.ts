import { access, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { IsmaError } from './errors.js'

export type IsmaManifest = {
  name: string
  version: string
  entry: string
  dependencies: Record<string, string>
}

export function validateProjectName(name: string): string {
  const normalized = name.trim().toLocaleLowerCase('es').replace(/\s+/g, '-')
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(normalized)) {
    throw new IsmaError(
      'El nombre del proyecto solo puede contener letras minúsculas, números y guiones.',
    )
  }
  return normalized
}

export async function createProject(
  name: string,
  parent = process.cwd(),
): Promise<string> {
  const projName = validateProjectName(name)
  const dir = path.resolve(parent, projName)
  let exists = false
  try {
    await access(dir)
    exists = true
  } catch {
    exists = false
  }
  if (exists) {
    throw new IsmaError(`Ya existe algo llamado '${projName}' en esta carpeta.`)
  }
  await mkdir(dir, { recursive: false })
  const data: IsmaManifest = {
    name: projName,
    version: '0.1.0',
    entry: 'principal.ic',
    dependencies: {},
  }
  await writeFile(
    path.join(dir, 'isma.json'),
    JSON.stringify(data, null, 2) + '\n',
    'utf8',
  )
  await writeFile(
    path.join(dir, 'principal.ic'),
    'Dime Hola desde IsmaCode\n',
    'utf8',
  )
  return dir
}
