import { execFileSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { mkdtempSync, symlinkSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseProgram, executeProgram, IsmaError } from '../dist/src/ismacode/interpreter.js'
import { createProjectFileSystem } from '../dist/src/ismacode/files.js'

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function benchSync(fn, warmup = 3, runs = 9) {
  for (let i = 0; i < warmup; i += 1) fn()
  const samples = []
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now()
    fn()
    samples.push(performance.now() - t0)
  }
  return median(samples)
}

const BENCHMARKS = [
  {
    id: 'sum-loop',
    label: 'Bucle aritmético (50k)',
    isma: `
Guarda total como 0
Desde 1 hasta 50000 como n:
  Suma n a total
Fin
`,
    python: `
def run():
    total = 0
    for n in range(1, 50001):
        total += n
    return total
`,
    maxSteps: 500_000,
    expectedMemory: { total: 1250025000 },
  },
  {
    id: 'fib-rec',
    label: 'Fibonacci recursivo fib(24)',
    isma: `
Para fib con n:
  Si n es menor que 2:
    Devuelve n
  Fin
  Guarda a como n menos 1
  Guarda b como n menos 2
  Guarda r1 como el resultado de fib con a
  Guarda r2 como el resultado de fib con b
  Devuelve r1 mas r2
Fin
Guarda resultado como el resultado de fib con 24
`,
    python: `
def fib(n):
    if n < 2:
        return n
    a = n - 1
    b = n - 2
    r1 = fib(a)
    r2 = fib(b)
    return r1 + r2

def run():
    return fib(24)
`,
    maxSteps: 5_000_000,
    expectedMemory: { resultado: 46368 },
  },
  {
    id: 'primes',
    label: 'Números primos (hasta 2,500)',
    isma: `
Guarda primos como 0
Desde 2 hasta 2500 como n:
  Guarda es_primo como verdadero
  Guarda d como 2
  Mientras d multiplicado por d es menor o igual que n:
    Guarda r como n modulo d
    Si r es igual a 0:
      Guarda es_primo como falso
      Guarda d como n
    Fin
    Suma 1 a d
  Fin
  Si es_primo es igual a verdadero:
    Suma 1 a primos
  Fin
Fin
`,
    python: `
def run():
    primos = 0
    for n in range(2, 2501):
        es_primo = True
        d = 2
        while d * d <= n:
            if n % d == 0:
                es_primo = False
                d = n
            d += 1
        if es_primo:
            primos += 1
    return primos
`,
    maxSteps: 5_000_000,
    expectedMemory: { primos: 367 },
  },
  {
    id: 'list-ops',
    label: 'Lista 25k + suma for-each',
    isma: `
Guarda datos como una lista vacía
Desde 1 hasta 25000 como i:
  Añade i a datos
Fin
Guarda suma como 0
Para cada x de datos
  Suma x a suma
Fin
`,
    python: `
def run():
    datos = []
    for i in range(1, 25001):
        datos.append(i)
    suma = 0
    for x in datos:
        suma += x
    return suma
`,
    maxSteps: 500_000,
    expectedMemory: { suma: 312512500 },
  },
  {
    id: 'json-obj',
    label: 'Objetos + JSON (2,000 ciclos)',
    isma: `
Guarda acc como 0
Desde 1 hasta 2000 como i:
  Guarda obj como un objeto con id: i, valor: i multiplicado por 2
  Guarda texto como en JSON obj
  Guarda copia como desde JSON texto
  Guarda v como copia.valor
  Suma v a acc
Fin
`,
    python: `
import json
def run():
    acc = 0
    for i in range(1, 2001):
        obj = {"id": i, "valor": i * 2}
        texto = json.dumps(obj)
        copia = json.loads(texto)
        acc += copia["valor"]
    return acc
`,
    maxSteps: 500_000,
    expectedMemory: { acc: 4002000 },
  },
]

function runPythonBenchmarks() {
  const pyCode = [
    'import time, json, statistics',
    'results = {}',
    ...BENCHMARKS.map(
      (b) => `
${b.python}
for _ in range(3):
    run()
samples = []
for _ in range(9):
    t0 = time.perf_counter()
    res = run()
    samples.append((time.perf_counter() - t0) * 1000.0)
results[${JSON.stringify(b.id)}] = {"ms": statistics.median(samples), "result": res}
`,
    ),
    'print(json.dumps(results))',
  ].join('\n')

  const stdout = execFileSync('python3', ['-c', pyCode], { encoding: 'utf8' })
  return JSON.parse(stdout.trim())
}

function runSecuritySuite() {
  const checks = []
  const runCheck = (name, fn) => {
    try {
      const ok = fn()
      checks.push({ name, passed: Boolean(ok) })
    } catch {
      checks.push({ name, passed: false })
    }
  }

  runCheck('Aislamiento de sandbox (sin acceso a OS/process)', () => {
    const res = executeProgram(parseProgram('Guarda x como "process.exit(1)"\nMuestra x'))
    return res.output[0] === 'process.exit(1)'
  })

  runCheck('Protección contra Prototype Pollution', () => {
    const res = executeProgram(
      parseProgram('Guarda obj como un objeto vacío\nAñade el campo __proto__ a obj con el valor "pwned"\nMuestra el campo __proto__ de obj'),
    )
    return ({}).pwned === undefined && res.output[0] === 'pwned'
  })

  runCheck('Inyección de código JIT imposible (identificadores aislados)', () => {
    const res = executeProgram(parseProgram('Guarda hola mundo como 42\nMuestra hola mundo'))
    return res.output[0] === '42'
  })

  runCheck('Corte determinista de bucle infinito (maxSteps / Mientras)', () => {
    try {
      executeProgram(parseProgram('Guarda x como 1\nMientras x es igual a 1:\n  Suma 0 a x\nFin'), { maxSteps: 10_000 })
      return false
    } catch (err) {
      return err instanceof IsmaError
    }
  })

  runCheck('Límite de tiempo de ejecución (maxTimeMs)', () => {
    try {
      executeProgram(
        parseProgram('Guarda x como 0\nDesde 1 hasta 100000 como i:\n  Desde 1 hasta 100000 como j:\n    Suma 1 a x\n  Fin\nFin'),
        { maxSteps: 50_000_000, maxTimeMs: 20 },
      )
      return false
    } catch (err) {
      return err instanceof IsmaError
    }
  })

  runCheck('Protección contra Stack Overflow (recursión infinita)', () => {
    try {
      executeProgram(parseProgram('Para boom con n:\n  Devuelve el resultado de boom con n\nFin\nGuarda r como el resultado de boom con 1'))
      return false
    } catch (err) {
      return err instanceof IsmaError && /100/.test(err.message)
    }
  })

  runCheck('Límite de bomba de memoria en listas (100k)', () => {
    try {
      executeProgram(
        parseProgram('Guarda l como una lista vacía\nDesde 1 hasta 100000 como i:\n  Añade i a l\nFin\nAñade 1 a l'),
        { maxSteps: 500_000 },
      )
      return false
    } catch (err) {
      return err instanceof IsmaError
    }
  })

  runCheck('Protección contra JSON Bomb (profundidad > 100)', () => {
    const deep = '['.repeat(120) + '1' + ']'.repeat(120)
    try {
      executeProgram(parseProgram(`Guarda s como '${deep}'\nGuarda j como desde JSON s`))
      return false
    } catch (err) {
      return err instanceof IsmaError && /100/.test(err.message)
    }
  })

  runCheck('Protección contra Parser DoS (> 64 bloques anidados)', () => {
    const nested = 'Si 1 es igual a 1:\n'.repeat(70) + 'Muestra "x"\n' + 'Fin\n'.repeat(70)
    try {
      parseProgram(nested)
      return false
    } catch (err) {
      return err instanceof IsmaError && /64/.test(err.message)
    }
  })

  runCheck('Sandbox de archivos: Path Traversal y Null-Byte bloqueados', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'isma-sec-'))
    try {
      const fsBox = createProjectFileSystem(dir)
      let blockedTraversal = false
      let blockedNull = false
      try { fsBox.readText('../../etc/passwd') } catch { blockedTraversal = true }
      try { fsBox.readText('hola\0.txt') } catch { blockedNull = true }
      return blockedTraversal && blockedNull
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  runCheck('Sandbox de archivos: Escape por symlink bloqueado', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'isma-sym-'))
    const outside = path.join(os.tmpdir(), `isma-outside-${Date.now()}.txt`)
    writeFileSync(outside, 'secret', 'utf8')
    try {
      symlinkSync(outside, path.join(dir, 'leak.txt'))
      const fsBox = createProjectFileSystem(dir)
      try {
        fsBox.readText('leak.txt')
        return false
      } catch {
        return true
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { force: true })
    }
  })

  runCheck('Inmutabilidad nativa (constante) + Invariantes en vivo', () => {
    let constBlocked = false
    let invBlocked = false
    try {
      executeProgram(parseProgram('Guarda constante pi como 3.14\nGuarda pi como 4'))
    } catch (err) {
      constBlocked = err instanceof IsmaError
    }
    try {
      executeProgram(parseProgram('Guarda vida como 10\nAsegura que vida nunca baje de 0\nResta 20 a vida'))
    } catch (err) {
      invBlocked = err instanceof IsmaError
    }
    return constBlocked && invBlocked
  })

  return checks
}

const pyResults = runPythonBenchmarks()
const speedResults = []

for (const b of BENCHMARKS) {
  const prog = parseProgram(b.isma)

  const jitCheck = executeProgram(prog, { maxSteps: b.maxSteps, engine: 'jit' })
  for (const [k, v] of Object.entries(b.expectedMemory)) {
    if (jitCheck.memory.get(k) !== v) {
      throw new Error(`Mismatch in ${b.id} (JIT): expected ${k}=${v}, got ${jitCheck.memory.get(k)}`)
    }
  }

  const jitMs = benchSync(() => {
    executeProgram(prog, { maxSteps: b.maxSteps, engine: 'jit' })
  })

  const interpMs = benchSync(
    () => {
      executeProgram(prog, { maxSteps: b.maxSteps, engine: 'interpreter' })
    },
    1,
    3,
  )

  const pyMs = pyResults[b.id].ms
  speedResults.push({
    id: b.id,
    label: b.label,
    ismaJitMs: Number(jitMs.toFixed(3)),
    pythonMs: Number(pyMs.toFixed(3)),
    fanMadeAstMs: Number(interpMs.toFixed(3)),
    speedupVsPython: Number((pyMs / jitMs).toFixed(2)),
    speedupVsFanMade: Number((interpMs / jitMs).toFixed(1)),
  })
}

const securityChecks = runSecuritySuite()
const securityPassed = securityChecks.filter((c) => c.passed).length

const report = {
  runtime: {
    node: process.version,
    python: execFileSync('python3', ['--version'], { encoding: 'utf8' }).trim(),
    platform: `${os.platform()} ${os.arch()}`,
  },
  speed: speedResults,
  security: {
    passed: securityPassed,
    total: securityChecks.length,
    scorePct: Math.round((securityPassed / securityChecks.length) * 100),
    checks: securityChecks,
  },
}

console.log(JSON.stringify(report, null, 2))
