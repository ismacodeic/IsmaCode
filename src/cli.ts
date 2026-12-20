#!/usr/bin/env node

import path from 'node:path'
import { stat } from 'node:fs/promises'
import readline from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { parseArgs as parseNodeArgs } from 'node:util'
import { compileDesktopBundle, type DesktopTarget } from './ismacode/desktop.js'
import { IsmaError } from './ismacode/errors.js'
import { exportProgramToJavaScript, run } from './ismacode/interpreter.js'
import { parseProgram } from './ismacode/parser.js'
import { createRuntimeSession } from './ismacode/runtime.js'
import { createProjectFileSystem } from './ismacode/files.js'
import { findProjectDirectory, loadProgramFileWithMap, mapProgramSourceError } from './ismacode/modules.js'
import {
  installPackage,
  uninstallPackage,
  isRemotePackageSpec,
  publishRemotePackage,
  searchRemotePackages,
} from './ismacode/packages.js'
import { createProject } from './ismacode/project.js'
import { startStudioServer } from './ismacode/studio-server.js'
import {
  diagnoseEnvironment,
  getLocalNetworkUrls,
  openUrlInBrowser,
} from './ismacode/termux.js'
import { displayValue } from './ismacode/text.js'
import { MAX_LIST_ITEMS, MAX_STRING_LENGTH } from './ismacode/shared.js'
import type { ExecutionResult, Instruction, IsmaFunction, IsmaValue, TraceEvent } from './ismacode/types.js'

const VERSION = '1.0.0'

function help(): void {
  stdout.write(`IsmaCode ${VERSION} - Programar es hablar (PC y Termux)\n\n`)
  stdout.write('Uso:\n')
  stdout.write('  isma ejecutar archivo.ic [-- args] Ejecuta un programa; args se exponen como lista argumentos\n')
  stdout.write(
    '    --permitir-archivos              Permite leer y escribir dentro del proyecto\n',
  )
  stdout.write(
    '    --permitir-archivos-sensibles    Incluye .env*, .git, .npmrc y .isma (implica la opción anterior)\n',
  )
  stdout.write(
    '    --trazar                         Explica la ejecución paso a paso por stderr\n',
  )
  stdout.write('    --pasos <n>                      Límite de pasos de ejecución\n')
  stdout.write('    --tiempo-ms <n>                  Límite de tiempo en milisegundos\n')
  stdout.write('    --motor auto|jit|interprete      Motor de ejecución\n')
  stdout.write('    --motor-estricto                 Exige JIT sin usar el intérprete\n')
  stdout.write(
    '    --abrir                          Abre webs, juegos o gráficos en el navegador (PC/Termux)\n',
  )
  stdout.write(
    '  isma abrir archivo.ic              Ejecuta y abre el resultado visual en el navegador\n',
  )
  stdout.write(
    '  isma estudio [archivo.ic]          Inicia el estudio web local (sin Next.js, ideal en Termux)\n',
  )
  stdout.write(
    '    --puerto <n>                     Puerto del servidor local (por defecto 3000)\n',
  )
  stdout.write(
    '    --host <ip>                      Dirección de escucha; fuera de loopback exige ISMA_STUDIO_ACCESS_TOKEN\n',
  )
  stdout.write(
    '    --sin-navegador                  No abrir automáticamente el navegador\n',
  )
  stdout.write(
    '  isma comprobar archivo.ic          Comprueba el programa sin ejecutarlo\n',
  )
  stdout.write(
    '  isma exportar archivo.ic           Exporta un programa IsmaCode a JavaScript\n',
  )
  stdout.write(
    '  isma compilar archivo.ic           Compila una aplicación independiente\n',
  )
  stdout.write(
    '    --salida <carpeta>               Carpeta de salida del paquete compilado\n',
  )
  stdout.write('    --objetivo escritorio|ejecutable|termux\n')
  stdout.write(
    '                                     Tipo de compilación (PC o Termux Android)\n',
  )
  stdout.write(
    '  isma consola                       Abre la consola interactiva\n',
  )
  stdout.write('  isma nuevo nombre                  Crea un proyecto\n')
  stdout.write(
    '  isma instalar <ruta|paquete>       Instala un paquete local o del registro remoto\n',
  )
  stdout.write(
    '    --registro <url>                 URL del registro remoto de paquetes\n' +
    '    --permitir-registro-http          Permite HTTP solo para un registro local\n' +
    '    --frozen-lockfile                Exige versiones e integridades ya fijadas\n',
  )
  stdout.write('  isma desinstalar <paquete>         Retira una dependencia y sus transitivas huérfanas\n')
  stdout.write(
    '  isma buscar [consulta]             Busca paquetes en el registro remoto\n',
  )
  stdout.write(
    '  isma publicar                      Publica el proyecto actual en el registro remoto\n',
  )
  stdout.write(
    '  isma entorno                       Comprueba compatibilidad de PC y Termux\n',
  )
  stdout.write('  isma version                       Muestra la versión\n')
  stdout.write('  isma ayuda                         Muestra esta ayuda\n')
}
function requireIsmaFile(file: string | undefined): string {
  if (!file) throw new IsmaError('Falta indicar el archivo que quieres usar.')
  if (path.extname(file).toLocaleLowerCase('es') !== '.ic') {
    throw new IsmaError('Los programas de IsmaCode deben terminar en ".ic".')
  }
  return path.resolve(file)
}

async function readProgram(
  file: string | undefined,
): Promise<{ file: string; source: string; sourceMap: Awaited<ReturnType<typeof loadProgramFileWithMap>>['sourceMap'] }> {
  const resolved = requireIsmaFile(file)
  return { file: resolved, ...await loadProgramFileWithMap(resolved) }
}
function formatTrace(event: TraceEvent): string {
  if (event.kind === 'trace-limit')
    return `traza detenida tras ${event.limit} eventos para proteger la ejecución`
  if (event.kind === 'instruction-start') {
    return `línea ${event.line} · empieza ${event.instructionKind} · nivel ${event.callDepth}`
  }
  if (event.kind === 'instruction-end') {
    const changes = event.memoryChanges.map((change) => {
      if (!change.existsAfter) return `${change.name} eliminado`
      return `${change.name} = ${displayValue(change.valueAfter as IsmaValue)}`
    })
    return `línea ${event.line} · termina ${event.instructionKind}${changes.length ? ` · memoria: ${changes.join(', ')}` : ''}`
  }
  if (event.kind === 'output')
    return `línea ${event.line} · salida: ${event.text}`
  if (event.kind === 'condition')
    return `línea ${event.line} · condición ${event.result ? 'verdadera' : 'falsa'}`
  if (event.kind === 'iteration') {
    const loopNames: Record<string, string> = {
      repeat: 'repetición',
      'for-each': 'recorrido',
      while: 'mientras',
      range: 'conteo',
      timer: 'temporizador',
    }
    const loop = loopNames[event.loop] ?? event.loop
    return `línea ${event.line} · ${loop} ${event.index}${event.total !== undefined ? ` de ${event.total}` : ''}`
  }
  if (event.kind === 'task-start')
    return `línea ${event.line} · entra en la tarea ${event.name} · nivel ${event.callDepth}`
  if (event.kind === 'task-end')
    return `línea ${event.line} · sale de la tarea ${event.name} · nivel ${event.callDepth}`
  return `línea ${event.line} · error en ${event.instructionKind}: ${event.message}`
}

async function executeFile(
  file: string | undefined,
  allowFiles: boolean,
  allowSensitiveFiles: boolean,
  trace: boolean,
  openPreview: boolean,
  host: string,
  port: number | undefined,
  noBrowser: boolean,
  limits: { maxSteps?: number; maxTimeMs?: number; engine?: 'auto' | 'jit' | 'interpreter'; strictEngine?: boolean; programArgs?: string[] },
): Promise<void> {
  const program = await readProgram(file)
  let projectDirectory = allowFiles
    ? ((await findProjectDirectory(path.dirname(program.file))) ??
      path.dirname(program.file))
    : undefined
  const { programArgs, ...runtimeLimits } = limits
  let result: ExecutionResult
  try {
    result = run(program.source, {
      ...runtimeLimits,
      ...(programArgs === undefined ? {} : { initialMemory: new Map([['argumentos', programArgs]]) }),
      write: (text) => stdout.write(`${text}\n`),
      files: projectDirectory
        ? createProjectFileSystem(projectDirectory, { allowSensitiveFiles })
        : undefined,
      trace: trace
        ? (event) => process.stderr.write(`[traza] ${formatTrace(event)}\n`)
        : undefined,
    })
  } catch (error) {
    throw mapProgramSourceError(error, program, program.file)
  }
  if (limits.engine === 'jit' && result.engineUsed === 'interpreter')
    process.stderr.write('Aviso: JIT no está disponible; se utilizó el intérprete.\n')
  if (result.tests && result.tests.length > 0) {
    const passed = result.tests.filter((item) => item.passed).length
    stdout.write(`\nPruebas: ${passed}/${result.tests.length} superadas.\n`)
    if (passed < result.tests.length) {
      for (const failed of result.tests.filter((item) => !item.passed)) {
        process.stderr.write(
          `✗ ${failed.name}: ${failed.message ?? 'verificación fallida'}\n`,
        )
      }
      process.exitCode = 1
    }
  }
  if (openPreview) {
    await serveProgramPreview(program.file, program.source, {
      host,
      port,
      noBrowser,
      initialResult: result,
      previewFile: program.file,
    })
  }
}

async function serveProgramPreview(
  file: string,
  source: string,
  options: { host: string; port?: number; noBrowser: boolean; initialResult?: ExecutionResult; previewFile?: string },
): Promise<void> {
  const started = await startStudioServer({
    host: options.host,
    accessToken: process.env.ISMA_STUDIO_ACCESS_TOKEN,
    port: options.port ?? 0,
    initialSource: source,
    initialTitle: path.basename(file),
    initialResult: options.initialResult,
    previewFile: options.previewFile,
    mode: 'preview',
  })
  stdout.write(`Vista interactiva lista en ${started.url}\n`)
  if (!options.noBrowser) {
    const opened = await openUrlInBrowser(started.url)
    if (!opened.opened) {
      stdout.write(`Abre esta dirección en tu navegador: ${started.url}\n`)
    }
  }
  stdout.write('Pulsa Ctrl+C para cerrar el servidor.\n')
  await new Promise<void>((resolve) => {
    const shutdown = () => {
      started.close().finally(resolve)
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
}

async function startStudio(
  file: string | undefined,
  options: { host: string; port?: number; noBrowser: boolean },
): Promise<void> {
  const loaded = file ? await readProgram(file) : undefined
  const started = await startStudioServer({
    host: options.host,
    accessToken: process.env.ISMA_STUDIO_ACCESS_TOKEN,
    port: options.port ?? 3000,
    initialSource: loaded?.source,
    initialTitle: loaded
      ? path.basename(loaded.file)
      : 'IsmaCode Estudio Local',
    mode: 'studio',
  })
  stdout.write(`IsmaCode Estudio activo en ${started.url}\n`)
  stdout.write(`Registro local disponible en ${started.url}/api/registry\n`)
  stdout.write(`Multijugador disponible en ${started.url}/api/multiplayer\n`)
  if (options.host === '0.0.0.0') {
    let lanUrls = getLocalNetworkUrls(started.port)
    if (lanUrls.length > 0) {
      stdout.write(`Accesible en la red local (Wi-Fi): ${lanUrls.join(', ')}\n`)
    } else {
      stdout.write(`Accesible en la red local en el puerto ${started.port}\n`)
    }
  }
  if (!options.noBrowser) {
    const opened = await openUrlInBrowser(started.url)
    if (!opened.opened) {
      stdout.write(`Abre esta dirección en tu navegador: ${started.url}\n`)
    }
  }
  stdout.write('Pulsa Ctrl+C para detener IsmaCode Estudio.\n')
  await new Promise<void>((resolve) => {
    const shutdown = () => {
      started.close().finally(resolve)
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
}
function quoteShellArgument(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function showEnvironmentDiagnosis(): void {
  const report = diagnoseEnvironment()
  stdout.write(`IsmaCode ${VERSION} - Diagnóstico de entorno\n\n`)
  for (const check of report.checks) {
    stdout.write(`${check.ok ? '✓' : '!'} ${check.name}: ${check.detail}\n`)
  }
  if (report.recommendations.length > 0) {
    stdout.write('\nRecomendaciones:\n')
    for (const item of report.recommendations) {
      stdout.write(`  - ${item}\n`)
    }
  }
}

async function exportFile(file: string | undefined): Promise<void> {
  const program = await readProgram(file)
  try {
    const parsed = parseProgram(program.source)
    stdout.write(`${exportProgramToJavaScript(parsed)}\n`)
  } catch (error) {
    throw mapProgramSourceError(error, program, program.file)
  }
}

async function compileFile(
  file: string | undefined,
  outDir: string | undefined,
  target: DesktopTarget,
): Promise<void> {
  let resolved = requireIsmaFile(file)
  const built = await compileDesktopBundle(resolved, { outDir, target })
  stdout.write(
    `Aplicación nativa '${built.appName}' compilada en ${built.outDir}\n`,
  )
  stdout.write(
    `Modo: ${built.mode === 'ui' ? 'ventana de escritorio' : 'consola nativa'} · Objetivo: ${built.target}\n`,
  )
  stdout.write(`Ejecutar ahora: node ${built.entryPath}\n`)
  stdout.write(`Lanzador Termux: bash ${built.termuxLauncherPath}\n`)
  stdout.write(
    `Binario nativo SEA: node --experimental-sea-config ${quoteShellArgument(built.seaConfigPath)}\n`,
  )
}
function countInstructions(instructions: readonly Instruction[]): number {
  return instructions.reduce((total, instruction) => {
    if (
      instruction.kind === 'repeat' ||
      instruction.kind === 'for-each' ||
      instruction.kind === 'while' ||
      instruction.kind === 'range-loop' ||
      instruction.kind === 'test-block' ||
      instruction.kind === 'event-listen' ||
      instruction.kind === 'timer'
    ) {
      return total + 1 + countInstructions(instruction.body)
    }
    if (instruction.kind === 'condition') {
      return (
        total +
        1 +
        countInstructions(instruction.body) +
        countInstructions(instruction.otherwise)
      )
    }
    if (instruction.kind === 'try-catch') {
      return (
        total +
        1 +
        countInstructions(instruction.body) +
        countInstructions(instruction.handler)
      )
    }
    if (instruction.kind === 'match') {
      return (
        total +
        1 +
        instruction.cases.reduce(
          (sum, item) => sum + countInstructions(item.body),
          0,
        )
      )
    }
    return total + 1
  }, 0)
}

async function checkFile(file: string | undefined): Promise<void> {
  const program = await readProgram(file)
  try {
    const parsed = parseProgram(program.source)
    const count = countInstructions(parsed.instructions) + parsed.functions.reduce((sum, fn) => sum + countInstructions(fn.body), 0)
    const summary = count === 1 ? 'instrucción lista' : 'instrucciones listas'
    stdout.write(`Todo está bien. ${count} ${summary} para ejecutar.\n`)
  } catch (error) {
    throw mapProgramSourceError(error, program, program.file)
  }
}

async function startConsole(allowFiles: boolean, allowSensitiveFiles: boolean): Promise<void> {
  const terminal = readline.createInterface({ input: stdin, output: stdout, prompt: 'isma> ' })
  const files = allowFiles
    ? createProjectFileSystem(process.cwd(), { allowSensitiveFiles })
    : undefined
  const knownFunctions = new Map<string, IsmaFunction>()
  const session = createRuntimeSession({ write: (text) => stdout.write(`${text}\n`), files })
  let pending: string[] = []
  let pendingChars = 0
  stdout.write(`IsmaCode ${VERSION} - Programar es hablar\n`)
  stdout.write('Escribe "salir" cuando quieras terminar; "cancelar" descarta el bloque actual.\n\n')
  try {
    terminal.prompt()
    for await (const line of terminal) {
      const command = line.trim().toLocaleLowerCase('es')
      if (command === 'salir' && pending.length === 0) break
      if (command === 'cancelar' && pending.length > 0) {
        pending = []
        pendingChars = 0
      } else if (pending.length > 0 || line.trim()) {
        pending.push(line)
        pendingChars += line.length + 1
        try {
          if (pendingChars > 100_000) throw new IsmaError('El bloque de la consola supera 100000 caracteres.')
          const program = parseProgram(pending.join('\n'), knownFunctions)
          session.execute(program)
          for (const definition of program.functions) knownFunctions.set(definition.name, definition)
          pending = []
          pendingChars = 0
        } catch (error) {
          const incomplete = error instanceof IsmaError &&
            (/^Falta ["']Fin["'] para cerrar/.test(error.message) ||
             /^Falta ["']Si falla:["'] dentro del bloque/.test(error.message))
          if (!incomplete) {
            printError(error)
            pending = []
            pendingChars = 0
          }
        }
      }
      terminal.setPrompt(pending.length ? '...> ' : 'isma> ')
      terminal.prompt()
    }
    if (pending.length) printError(new IsmaError('El bloque quedó incompleto al cerrar la consola.'))
  } finally {
    terminal.close()
  }
}

function printError(err: unknown): void {
  if (err instanceof IsmaError) {
    process.stderr.write('No he podido continuar. ' + err.format() + '\n')
    return
  }
  const msg = err instanceof Error ? err.message : String(err)
  process.stderr.write('Ha ocurrido un problema inesperado: ' + msg + '\n')
}

function parseCliArgs(args: string[]): {
  positional: string[]
  options: string[]
  programArgs?: string[]
  maxSteps?: number
  maxTimeMs?: number
  engine?: 'auto' | 'jit' | 'interpreter'
  strictEngine: boolean
  allowFiles: boolean
  allowSensitiveFiles: boolean
  trace: boolean
  openPreview: boolean
  noBrowser: boolean
  host: string
  port?: number
  registryUrl?: string
  allowInsecureLocalhost: boolean
  frozenLockfile: boolean
  outDir?: string
  target: DesktopTarget
} {
  const separatorIndex = args.indexOf('--')
  const cliArgs = separatorIndex < 0 ? args : args.slice(0, separatorIndex)
  const programArgs = separatorIndex < 0 ? undefined : args.slice(separatorIndex + 1)
  if (programArgs && (programArgs.length > MAX_LIST_ITEMS || programArgs.some(value => value.length > MAX_STRING_LENGTH)))
    throw new IsmaError('Los argumentos del programa superan el límite seguro de tamaño.')

  let parsed: ReturnType<typeof parseNodeArgs>
  try {
    parsed = parseNodeArgs({
      args: cliArgs,
      options: {
        pasos: { type: 'string' },
        'tiempo-ms': { type: 'string' },
        motor: { type: 'string' },
        'motor-estricto': { type: 'boolean' },
        'permitir-archivos': { type: 'boolean' },
        'permitir-archivos-sensibles': { type: 'boolean' },
        trazar: { type: 'boolean' },
        abrir: { type: 'boolean' },
        'sin-navegador': { type: 'boolean' },
        'sin-ventana': { type: 'boolean' },
        host: { type: 'string' },
        puerto: { type: 'string' },
        registro: { type: 'string' },
        'permitir-registro-http': { type: 'boolean' },
        'frozen-lockfile': { type: 'boolean' },
        salida: { type: 'string' },
        objetivo: { type: 'string' },
      },
      allowPositionals: true,
      strict: true,
      tokens: true,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const unknown = message.match(/Unknown option '([^']+)'/)
    if (unknown)
      throw new IsmaError(`No conozco la opción '${unknown[1]}'.`, {
        hint: 'Escribe "isma ayuda" para ver las opciones disponibles.',
      })
    const missing = message.match(/Option '([^']+)'/)
    if (missing) throw new IsmaError(`La opción '${missing[1]}' requiere un valor.`)
    throw new IsmaError(`No se pudieron interpretar las opciones de la línea de comandos: ${message}`)
  }

  const stringOption = (name: keyof typeof parsed.values): string | undefined => {
    const value = parsed.values[name]
    return typeof value === 'string' ? value : undefined
  }
  const booleanOption = (name: keyof typeof parsed.values): boolean => parsed.values[name] === true
  const positiveInteger = (name: 'pasos' | 'tiempo-ms'): number | undefined => {
    const value = stringOption(name)
    if (value === undefined) return undefined
    const number = Number(value)
    if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1)
      throw new IsmaError(`La opción --${name} requiere un entero seguro positivo.`)
    return number
  }

  const rawEngine = stringOption('motor')
  let engine: 'auto' | 'jit' | 'interpreter' | undefined
  if (rawEngine !== undefined) {
    if (rawEngine !== 'auto' && rawEngine !== 'jit' && rawEngine !== 'interprete' && rawEngine !== 'intérprete')
      throw new IsmaError('El motor debe ser auto, jit o interprete.')
    engine = rawEngine === 'interprete' || rawEngine === 'intérprete' ? 'interpreter' : rawEngine
  }
  const strictEngine = booleanOption('motor-estricto')
  if (strictEngine && engine !== 'jit') throw new IsmaError('--motor-estricto requiere --motor jit.')

  const rawHost = stringOption('host')
  if (rawHost !== undefined && !rawHost) throw new IsmaError('Falta indicar la dirección después de "--host".')
  const rawPort = stringOption('puerto')
  let port: number | undefined
  if (rawPort !== undefined) {
    const parsedPort = Number(rawPort)
    if (!rawPort || !/^\d+$/.test(rawPort) || !Number.isSafeInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535)
      throw new IsmaError('El puerto indicado en "--puerto" debe ser un número entero entre 0 y 65535.')
    port = parsedPort
  }
  const registryUrl = stringOption('registro')
  if (registryUrl !== undefined && !registryUrl)
    throw new IsmaError('Falta indicar la URL después de "--registro".')
  const outDir = stringOption('salida')
  if (outDir !== undefined && !outDir)
    throw new IsmaError('Falta indicar la carpeta después de "--salida".')

  const rawTarget = stringOption('objetivo')
  let target: DesktopTarget = 'escritorio'
  if (rawTarget !== undefined) {
    if (rawTarget !== 'escritorio' && rawTarget !== 'ejecutable' && rawTarget !== 'termux')
      throw new IsmaError('El objetivo debe ser "escritorio", "ejecutable" o "termux".')
    target = rawTarget
  }

  const allowSensitiveFiles = booleanOption('permitir-archivos-sensibles')
  const options = (parsed.tokens ?? []).flatMap(token => token.kind === 'option' ? [token.rawName] : [])
  return {
    positional: parsed.positionals,
    options,
    programArgs,
    maxSteps: positiveInteger('pasos'),
    maxTimeMs: positiveInteger('tiempo-ms'),
    engine,
    strictEngine,
    allowFiles: booleanOption('permitir-archivos') || allowSensitiveFiles,
    allowSensitiveFiles,
    trace: booleanOption('trazar'),
    openPreview: booleanOption('abrir'),
    noBrowser: booleanOption('sin-navegador') || booleanOption('sin-ventana'),
    host: rawHost || '127.0.0.1',
    port,
    registryUrl,
    allowInsecureLocalhost: booleanOption('permitir-registro-http'),
    frozenLockfile: booleanOption('frozen-lockfile'),
    outDir,
    target,
  }
}

async function main(): Promise<void> {
  const [, , command = 'ayuda', ...argumentsList] = process.argv
  // la ayuda se queda en sus propios flags; lo que vaya tras -- pertenece al programa.
  const beforeSeparator = argumentsList.slice(0, argumentsList.indexOf('--') < 0 ? undefined : argumentsList.indexOf('--'))
  if (beforeSeparator.includes('--help') || beforeSeparator.includes('-h')) return help()
  const parsed = parseCliArgs(argumentsList)
  const commonServer = ['--sin-navegador', '--sin-ventana', '--host', '--puerto']
  const registry = ['--registro', '--permitir-registro-http']
  const allowed: Record<string, readonly string[]> = {
    ejecutar: ['--pasos', '--tiempo-ms', '--motor', '--motor-estricto', '--permitir-archivos', '--permitir-archivos-sensibles', '--trazar', '--abrir', ...commonServer],
    abrir: commonServer, estudio: commonServer, web: commonServer, servidor: commonServer,
    consola: ['--permitir-archivos', '--permitir-archivos-sensibles'], compilar: ['--salida', '--objetivo'],
    instalar: [...registry, '--frozen-lockfile'], buscar: registry, publicar: registry,
  }
  for (const option of parsed.options) {
    if (!(allowed[command] ?? []).includes(option))
      throw new IsmaError(`La opción '${option}' no se admite con el comando '${command}'.`)
  }
  const argument = parsed.positional[0]
  if (parsed.positional.length > 1)
    throw new IsmaError('Hay argumentos sobrantes; para pasar argumentos al programa usa -- después del archivo.')
  if (parsed.programArgs !== undefined && command !== 'ejecutar')
    throw new IsmaError('Los argumentos después de -- solo se admiten con isma ejecutar.')
  if (argument && ['version', '--version', '-v', 'ayuda', '--help', '-h', 'entorno', 'termux', 'doctor', 'consola', 'publicar'].includes(command))
    throw new IsmaError(`El comando '${command}' no acepta argumentos posicionales.`)

  if (command === 'ejecutar') {
    return executeFile(
      argument,
      parsed.allowFiles,
      parsed.allowSensitiveFiles,
      parsed.trace,
      parsed.openPreview,
      parsed.host,
      parsed.port,
      parsed.noBrowser,
      { maxSteps: parsed.maxSteps, maxTimeMs: parsed.maxTimeMs, engine: parsed.engine, strictEngine: parsed.strictEngine, programArgs: parsed.programArgs },
    )
  }
  if (command === 'abrir') {
    const program = await readProgram(argument)
    return serveProgramPreview(program.file, program.source, {
      host: parsed.host,
      port: parsed.port,
      noBrowser: parsed.noBrowser,
      previewFile: program.file,
    })
  }
  if (command === 'estudio' || command === 'web' || command === 'servidor') {
    return startStudio(argument, {
      host: parsed.host,
      port: parsed.port,
      noBrowser: parsed.noBrowser,
    })
  }
  if (command === 'entorno' || command === 'termux' || command === 'doctor') {
    showEnvironmentDiagnosis()
    return
  }
  if (command === 'comprobar') return checkFile(argument)
  if (command === 'exportar') return exportFile(argument)
  if (command === 'compilar')
    return compileFile(argument, parsed.outDir, parsed.target)
  if (command === 'consola') return startConsole(parsed.allowFiles, parsed.allowSensitiveFiles)
  if (command === 'nuevo') {
    if (!argument) throw new IsmaError('Falta el nombre del nuevo proyecto.')
    let directory = await createProject(argument)
    stdout.write(`Proyecto creado en ${directory}\n`)
    return
  }
  if (command === 'instalar') {
    if (!argument)
      throw new IsmaError(
        'Falta indicar la ruta local o el nombre del paquete remoto.',
      )
    const cwd = process.cwd()
    const projectDirectory = (await findProjectDirectory(cwd)) ?? cwd
    let source = argument
    if (!/^https?:\/\//i.test(argument)) {
      const local = path.resolve(cwd, argument)
      let isDirectory = false
      try { isDirectory = (await stat(local)).isDirectory() }
      catch (error) { if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error }
      if (isDirectory || !isRemotePackageSpec(argument)) source = local
    }
    const installed = await installPackage(source, projectDirectory, {
      registryUrl: parsed.registryUrl,
      allowInsecureLocalhost: parsed.allowInsecureLocalhost,
      frozenLockfile: parsed.frozenLockfile,
    })
    const origin =
      installed.mode === 'remote' ? ' desde el registro remoto' : ''
    stdout.write(
      `Paquete ${installed.name} ${installed.version} instalado${origin}.\n`,
    )
    return
  }
  if (command === 'desinstalar') {
    if (!argument) throw new IsmaError('Falta indicar el nombre del paquete que quieres desinstalar.')
    const cwd = process.cwd()
    const projectDirectory = (await findProjectDirectory(cwd)) ?? cwd
    const removed = await uninstallPackage(argument, projectDirectory)
    stdout.write(`Paquete ${removed.name} desinstalado; retirados ${removed.removed.length} paquetes sin dependientes.\n`)
    return
  }
  if (command === 'buscar') {
    const packages = await searchRemotePackages(argument ?? '', {
      registryUrl: parsed.registryUrl,
      allowInsecureLocalhost: parsed.allowInsecureLocalhost,
    })
    if (packages.length === 0) {
      stdout.write('No se encontraron paquetes en el registro remoto.\n')
      return
    }
    for (const pkg of packages) {
      stdout.write(`${pkg.name}@${pkg.version} - ${pkg.description}\n`)
    }
    return
  }
  if (command === 'publicar') {
    const projectDirectory = (await findProjectDirectory(process.cwd())) ?? process.cwd()
    const published = await publishRemotePackage(projectDirectory, {
      registryUrl: parsed.registryUrl,
      allowInsecureLocalhost: parsed.allowInsecureLocalhost,
    })
    stdout.write(
      `Paquete ${published.name}@${published.version} publicado (${published.integrity}).\n`,
    )
    return
  }
  if (command === 'version' || command === '--version' || command === '-v') {
    stdout.write(`IsmaCode ${VERSION}\n`)
    return
  }
  if (command === 'ayuda' || command === '--help' || command === '-h')
    return help()
  throw new IsmaError(`No conozco el comando '${command}'.`, {
    hint: 'Escribe "isma ayuda" para ver los comandos disponibles.',
  })
}

main().catch((error) => {
  printError(error)
  process.exitCode = 1
})
