import { createHash } from 'node:crypto'
import path from 'node:path'
import { IsmaError } from './errors.js'
import { parseProgram } from './parser.js'
import { validateProjectName } from './project.js'

export type RegistryPackage = {
  name: string
  version: string
  description: string
  author: string
  entry: string
  source: string
  integrity: string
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
  tags?: string[]
}

const MAX_PACKAGE_SOURCE_LENGTH = 50_000
const SEMVER_REGEX = /^\d+\.\d+\.\d+$/
const PACKAGE_INSTRUCTION =
  /^\s*(?:usa|utiliza|carga)\s+(?:el\s+)?paquete\s+([a-z0-9][a-z0-9-]{0,63})\s*$/i

export function computeIntegrity(source: string): string {
  return `sha256-${createHash('sha256').update(source, 'utf8').digest('hex')}`
}

function buildBuiltinPackage(
  spec: Omit<RegistryPackage, 'integrity'>,
): RegistryPackage {
  return {
    ...spec,
    integrity: computeIntegrity(spec.source),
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
    source: [
      '# Paquete oficial matematicas 1.0.0',
      'Para doble con numero:',
      '  Devuelve numero por 2',
      'Fin',
      '',
      'Para cuadrado con numero:',
      '  Devuelve numero por numero',
      'Fin',
      '',
      'Para porcentaje con parte, total:',
      '  escalado es parte por 100',
      '  Devuelve escalado entre total',
      'Fin',
      '',
      'Para promedio_dos con primero, segundo:',
      '  suma_total es primero mas segundo',
      '  Devuelve suma_total entre 2',
      'Fin',
    ].join('\n'),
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
    source: [
      '# Paquete oficial textos 1.0.0',
      'Para saludar_formal con persona:',
      '  Dime "Hola, {persona}. Bienvenido a IsmaCode."',
      'Fin',
      '',
      'Para mostrar_titulo con titulo:',
      '  Dime "=== {titulo} ==="',
      'Fin',
    ].join('\n'),
  }),
  buildBuiltinPackage({
    name: 'juegos-base',
    version: '1.0.0',
    description:
      'Fórmulas de puntuación, multiplicadores de racha y rangos para videojuegos 2D.',
    author: 'IsmaRagnar',
    entry: 'principal.ic',
    tags: ['juegos', 'arcade', 'oficial'],
    publishedAt: '2026-01-15T10:10:00.000Z',
    source: [
      '# Paquete oficial juegos-base 1.0.0',
      'Para calcular_bonus con puntos, racha:',
      '  extra es racha por 15',
      '  Devuelve puntos mas extra',
      'Fin',
      '',
      'Para mostrar_rango con puntos:',
      '  Según puntos:',
      '    si es de 200 a 10000 entonces dime "Rango: Leyenda"',
      '    si es de 100 a 199 entonces dime "Rango: Veterano"',
      '    en otro caso -> Dime "Rango: Aprendiz"',
      '  Fin',
      'Fin',
    ].join('\n'),
  }),
  buildBuiltinPackage({
    name: 'validadores',
    version: '1.0.0',
    description: 'Validaciones reutilizables de edad, notas y rangos seguros.',
    author: 'IsmaRagnar',
    entry: 'principal.ic',
    tags: ['validacion', 'seguridad', 'oficial'],
    publishedAt: '2026-01-15T10:15:00.000Z',
    source: [
      '# Paquete oficial validadores 1.0.0',
      'Para verificar_nota con nota:',
      '  Si nota está entre 0 y 100:',
      '    Devuelve verdadero',
      '  De lo contrario:',
      '    Devuelve falso',
      '  Fin',
      'Fin',
    ].join('\n'),
  }),
]

const registryStore = new Map<string, RegistryPackage>(
  BUILTIN_PACKAGES.map((pkg) => [pkg.name, pkg]),
)

export function listRegistryPackages(query?: string): RegistryPackage[] {
  const all = Array.from(registryStore.values())
  const normalized = query?.trim().toLocaleLowerCase('es')
  if (!normalized) return all
  return all.filter(
    (pkg) =>
      pkg.name.toLocaleLowerCase('es').includes(normalized) ||
      pkg.description.toLocaleLowerCase('es').includes(normalized) ||
      pkg.tags.some((tag) => tag.toLocaleLowerCase('es').includes(normalized)),
  )
}

export function getRegistryPackage(
  name: string,
  version?: string,
): RegistryPackage | undefined {
  let normalizedName: string
  try {
    normalizedName = validateProjectName(name)
  } catch {
    return undefined
  }
  const pkg = registryStore.get(normalizedName)
  if (!pkg) return undefined
  if (version && pkg.version !== version.trim()) return undefined
  return pkg
}

export function publishToRegistry(input: PublishPackageInput): RegistryPackage {
  if (!input || typeof input !== 'object') {
    throw new IsmaError('Faltan los datos del paquete a publicar.')
  }
  if (typeof input.name !== 'string') {
    throw new IsmaError('Falta el nombre del paquete.')
  }
  const name = validateProjectName(input.name)
  if (
    typeof input.version !== 'string' ||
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
    entry.includes('..') ||
    path.isAbsolute(entry)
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
  parseProgram(input.source)

  const description =
    typeof input.description === 'string' && input.description.trim()
      ? input.description.trim().slice(0, 240)
      : `Paquete ${name} publicado en el registro de IsmaCode.`
  const author =
    typeof input.author === 'string' && input.author.trim()
      ? input.author.trim().slice(0, 80)
      : 'Comunidad IsmaCode'
  const tags = Array.isArray(input.tags)
    ? input.tags
        .filter(
          (item): item is string =>
            typeof item === 'string' && item.trim().length > 0,
        )
        .map((item) => item.trim().toLocaleLowerCase('es').slice(0, 32))
        .slice(0, 6)
    : ['comunidad']

  const pkg: RegistryPackage = {
    name,
    version,
    description,
    author,
    entry,
    source: input.source,
    integrity: computeIntegrity(input.source),
    tags,
    publishedAt: new Date().toISOString(),
  }
  registryStore.set(name, pkg)
  return pkg
}

export function expandRegistryPackages(
  source: string,
  stack: readonly string[] = [],
): string {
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
    let pkg = getRegistryPackage(name)
    if (!pkg) {
      throw new IsmaError(
        `No encuentro el paquete remoto '${name}' en el registro.`,
        {
          hint: 'Consulta los paquetes disponibles con "isma buscar" o en el Registro de paquetes.',
        },
      )
    }
    expanded.push(expandRegistryPackages(pkg.source, [...stack, name]))
  }
  return expanded.join('\n')
}
