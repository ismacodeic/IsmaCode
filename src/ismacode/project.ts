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
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(normalized))
    throw new IsmaError(`El nombre '${normalized}' está reservado por Windows; elige otro.`)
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
  try {
    await mkdir(dir, { recursive: false })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new IsmaError(`Ya existe algo llamado '${projName}' en esta carpeta.`)
    throw new IsmaError(`No se pudo crear el proyecto '${projName}'. Comprueba que la carpeta de destino exista y tenga permisos.`)
  }
  const data: IsmaManifest = {
    name: projName,
    version: '0.1.0',
    entry: 'principal.ic',
    dependencies: {},
  }
  try {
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
  } catch {
    throw new IsmaError(`No se pudieron guardar los archivos del proyecto '${projName}'. Comprueba los permisos; la carpeta puede haber quedado incompleta.`)
  }
  return dir
}
