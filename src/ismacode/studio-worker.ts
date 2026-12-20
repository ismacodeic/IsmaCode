import { parentPort, workerData } from 'node:worker_threads'
import { executePlaygroundRequest } from '../web/playground.js'
import { expandRegistryPackages, type RegistryPackage } from './registry.js'
import { parseProgram } from './parser.js'
import { IsmaError } from './errors.js'

// cada petición tiene su propia instantánea; una publicación nueva no cambia
// lo que ya corre ni se comparte con otras instancias.
const data = workerData as { kind: 'run'; body: unknown; packages: RegistryPackage[] } | { kind: 'validate'; source: string }
if (data.kind === 'validate') {
  try {
    parseProgram(data.source)
    parentPort!.postMessage({ status: 200, body: {} })
  } catch (error) {
    if (error instanceof IsmaError) parentPort!.postMessage({ status: 400, body: { error: error.message } })
    else parentPort!.postMessage({ status: 500, body: { error: 'No se pudo validar el paquete.' } })
  }
} else {
  const packages = new Map(data.packages.map((pkg) => [pkg.name, pkg]))
  const result = executePlaygroundRequest(data.body, (source) =>
    expandRegistryPackages(source, [], { chars: 0, inclusions: 0 }, packages),
  )
  parentPort!.postMessage(result)
}
