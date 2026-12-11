#!/usr/bin/env node

import path from 'node:path'
import readline from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { compileDesktopBundle, type DesktopTarget } from './ismacode/desktop.js'
import { IsmaError } from './ismacode/errors.js'
import { exportProgramToJavaScript, run } from './ismacode/interpreter.js'
import { parseProgram } from './ismacode/parser.js'
import { createProjectFileSystem } from './ismacode/files.js'
import { findProjectDirectory, loadProgramFile } from './ismacode/modules.js'
import {
  installPackage,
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
import type { Instruction, IsmaValue, TraceEvent } from './ismacode/types.js'

const VERSION = '1.0.0'
// const DEBUG_CLI = false // quitar esto dsp

function help(): void {
  stdout.write(`IsmaCode ${VERSION} - Programar es hablar (PC y Termux)\n\n`)
  stdout.write('Uso:\n')
  stdout.write('  isma ejecutar archivo.ic           Ejecuta un programa\n')
  stdout.write(
    '    --permitir-archivos              Permite leer y escribir dentro del proyecto\n',
  )
  stdout.write(
    '    --trazar                         Explica la ejecución paso a paso por stderr\n',
  )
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
    '    --host <ip>                      Dirección de escucha (usa 0.0.0.0 para red Wi-Fi)\n',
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
    '    --registro <url>                 URL del registro remoto de paquetes\n',
  )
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
): Promise<{ file: string; source: string }> {
  const resolved = requireIsmaFile(file)
  return { file: resolved, source: await loadProgramFile(resolved) }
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
  trace: boolean,
  openPreview: boolean,
  host: string,
  port: number | undefined,
  noBrowser: boolean,
): Promise<void> {
  const program = await readProgram(file)
  let projectDirectory = allowFiles
    ? ((await findProjectDirectory(path.dirname(program.file))) ??
      path.dirname(program.file))
    : undefined
  const result = run(program.source, {
    write: (text) => stdout.write(`${text}\n`),
    files: projectDirectory
      ? createProjectFileSystem(projectDirectory)
      : undefined,
    trace: trace
      ? (event) => process.stderr.write(`[traza] ${formatTrace(event)}\n`)
      : undefined,
  })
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
    })
  }
}

async function serveProgramPreview(
  file: string,
  source: string,
  options: { host: string; port?: number; noBrowser: boolean },
): Promise<void> {
  const started = await startStudioServer({
    host: options.host,
    port: options.port ?? 0,
    initialSource: source,
    initialTitle: path.basename(file),
    mode: 'preview',
  })
  stdout.write(`Vista interactiva lista en ${started.url}\n`)
  if (!options.noBrowser) {
    const opened = openUrlInBrowser(started.url)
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
    let opened = openUrlInBrowser(started.url)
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
  let program = await readProgram(file)
  const parsed = parseProgram(program.source)
  stdout.write(`${exportProgramToJavaScript(parsed)}\n`)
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
    `Binario nativo SEA: node --experimental-sea-config ${built.seaConfigPath}\n`,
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
  let program = await readProgram(file)
  const parsed = parseProgram(program.source)
  const count = countInstructions(parsed.instructions)
  let summary = count === 1 ? 'instrucción lista' : 'instrucciones listas'
  stdout.write(`Todo está bien. ${count} ${summary} para ejecutar.\n`)
}

async function startConsole(allowFiles: boolean): Promise<void> {
  const terminal = readline.createInterface({
    input: stdin,
    output: stdout,
    prompt: 'isma> ',
  })
  const files = allowFiles ? createProjectFileSystem(process.cwd()) : undefined
  let memory = new Map<string, IsmaValue>()
  stdout.write(`IsmaCode ${VERSION} - Programar es hablar\n`)
  stdout.write('Escribe "salir" cuando quieras terminar.\n\n')
  try {
    terminal.prompt()
    for await (const source of terminal) {
      if (source.trim().toLocaleLowerCase('es') === 'salir') break
      if (source.trim()) {
        try {
          let result = run(source, {
            initialMemory: memory,
            write: (text) => stdout.write(`${text}\n`),
            files,
          })
          memory = new Map(result.memory)
        } catch (error) {
          printError(error)
        }
      }
      terminal.prompt()
    }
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

// TODO: limpiar flags de cli cuando añada mas subcomandos
function parseCliArgs(args: string[]): {
  positional: string[]
  allowFiles: boolean
  trace: boolean
  openPreview: boolean
  noBrowser: boolean
  host: string
  port?: number
  registryUrl?: string
  outDir?: string
  target: DesktopTarget
} {
  const positional: string[] = []
  let allowFiles = false
  let trace = false
  let openPreview = false
  let noBrowser = false
  let host = '127.0.0.1'
  let port: number | undefined
  let registryUrl: string | undefined
  let outDir: string | undefined
  let target: DesktopTarget = 'escritorio'

  for (let i = 0; i < args.length; i += 1) {
    let arg = args[i]
    if (arg === '--permitir-archivos') {
      allowFiles = true
    } else if (arg === '--trazar') {
      trace = true
    } else if (arg === '--abrir') {
      openPreview = true
    } else if (arg === '--sin-navegador' || arg === '--sin-ventana') {
      noBrowser = true
    } else if (arg === '--host') {
      const value = args[i + 1]
      if (!value || value.startsWith('--'))
        throw new IsmaError('Falta indicar la dirección después de "--host".')
      host = value
      i += 1
    } else if (arg === '--puerto') {
      const value = args[i + 1]
      const parsedPort = Number(value)
      if (
        !value ||
        !Number.isInteger(parsedPort) ||
        parsedPort < 0 ||
        parsedPort > 65535
      ) {
        throw new IsmaError(
          'El puerto indicado en "--puerto" debe ser un número entero entre 0 y 65535.',
        )
      }
      port = parsedPort
      i += 1
    } else if (arg === '--registro') {
      const value = args[i + 1]
      if (!value || value.startsWith('--'))
        throw new IsmaError('Falta indicar la URL después de "--registro".')
      registryUrl = value
      i += 1
    } else if (arg === '--salida') {
      const value = args[i + 1]
      if (!value || value.startsWith('--'))
        throw new IsmaError('Falta indicar la carpeta después de "--salida".')
      outDir = value
      i += 1
    } else if (arg === '--objetivo') {
      const value = args[i + 1]
      if (
        value !== 'escritorio' &&
        value !== 'ejecutable' &&
        value !== 'termux'
      ) {
        throw new IsmaError(
          'El objetivo debe ser "escritorio", "ejecutable" o "termux".',
        )
      }
      target = value
      i += 1
    } else if (arg.startsWith('--')) {
      throw new IsmaError(`No conozco la opción '${arg}'.`, {
        hint: 'Escribe "isma ayuda" para ver las opciones disponibles.',
      })
    } else {
      positional.push(arg)
    }
  }

  return {
    positional,
    allowFiles,
    trace,
    openPreview,
    noBrowser,
    host,
    port,
    registryUrl,
    outDir,
    target,
  }
}

async function main(): Promise<void> {
  const [, , command = 'ayuda', ...argumentsList] = process.argv
  const parsed = parseCliArgs(argumentsList)
  const argument = parsed.positional[0]

  if (command === 'ejecutar') {
    return executeFile(
      argument,
      parsed.allowFiles,
      parsed.trace,
      parsed.openPreview,
      parsed.host,
      parsed.port,
      parsed.noBrowser,
    )
  }
  if (command === 'abrir') {
    const program = await readProgram(argument)
    return serveProgramPreview(program.file, program.source, {
      host: parsed.host,
      port: parsed.port,
      noBrowser: parsed.noBrowser,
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
  if (command === 'consola') return startConsole(parsed.allowFiles)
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
    const installed = await installPackage(argument, process.cwd(), {
      registryUrl: parsed.registryUrl,
    })
    const origin =
      installed.mode === 'remote' ? ' desde el registro remoto' : ''
    stdout.write(
      `Paquete ${installed.name} ${installed.version} instalado${origin}.\n`,
    )
    return
  }
  if (command === 'buscar') {
    const packages = await searchRemotePackages(argument ?? '', {
      registryUrl: parsed.registryUrl,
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
    const published = await publishRemotePackage(process.cwd(), {
      registryUrl: parsed.registryUrl,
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
