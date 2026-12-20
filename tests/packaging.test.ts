import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

test('CLI-06: empaquetado y scripts no dependen de un gestor concreto', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { files?: string[], scripts: Record<string, string>, dependencies?: Record<string, string>, repository?: { url?: string }, license?: string, author?: string }
  assert.equal(pkg.author, 'IsmaRagnar')
  assert.ok(pkg.files?.includes('dist/src'))
  assert.equal(pkg.repository?.url, 'https://github.com/ismacodeic/IsmaCode.git')
  assert.equal(pkg.license, 'MIT')
  assert.match(pkg.scripts.prepare, /tsc -p tsconfig\.isma\.json/)
  assert.equal(pkg.scripts.prepack, undefined)
  for (const name of ['test', 'dev', 'bench', 'prepare']) {
    assert.doesNotMatch(pkg.scripts[name], /\b(?:npm|pnpm)\s+(?:run|exec)\b/)
  }
  assert.deepEqual(pkg.dependencies ?? {}, {})
  assert.match(readFileSync('.gitignore', 'utf8'), /^dist-escritorio\/$/m)
})

test('CLI-06: licencia MIT conserva la atribución a IsmaRagnar al redistribuir', () => {
  const pkg=JSON.parse(readFileSync('package.json','utf8')) as {license?:string}
  assert.equal(pkg.license,'MIT')
  const license=readFileSync('LICENSE','utf8')
  assert.match(license,/Copyright \(c\) 2026 IsmaRagnar/)
  assert.match(license,/copyright notice and this permission notice/i)
  assert.match(readFileSync('SECURITY.md','utf8'),/privad|confidencial/i)
})

test('CLI-06: README distingue la traza de un depurador y explica el alcance del crédito', () => {
  const readme=readFileSync('README.md','utf8')
  assert.match(readme,/no es un depurador interactivo/i)
  assert.match(readme,/no exige[\s\S]*?crédito en cada aplicación/i)
  assert.doesNotMatch(readme,/editor local con depurador/i)
})

test('CLI-06: CI incluye cobertura y la suite diferencial', () => {
  const ci=readFileSync('.github/workflows/ci.yml','utf8')
  assert.match(ci,/--experimental-test-coverage/)
  assert.match(ci,/dist\/tests\/\*\.test\.js/)
  assert.match(readFileSync('tests/differential.test.ts','utf8'),/5000 programas/)
})

test('CLI-06: TypeScript detecta variables locales sin usar', () => {
  const config=JSON.parse(readFileSync('tsconfig.isma.json','utf8')) as {compilerOptions:{noUnusedLocals?:boolean}}
  assert.equal(config.compilerOptions.noUnusedLocals,true)
})

test('el aviso de seguridad se distribuye en npm', () => {
  const pkg=JSON.parse(readFileSync('package.json','utf8')) as {files:string[]}
  assert.ok(pkg.files.includes('SECURITY.md'))
})
