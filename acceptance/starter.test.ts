import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { cpSync, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'

const FRAMEWORK = resolve(import.meta.dirname, '..')
const STARTER = resolve(FRAMEWORK, '../typescript')
const NOT_COPIED = ['node_modules', '.git', '.env', '.superpowers']

function temporaryFolder(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'laravel-starter-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return folder
}

function copyStarter(t: TestContext, files: Record<string, string> = {}): string {
  const copy = join(temporaryFolder(t), 'app')
  cpSync(STARTER, copy, { recursive: true, filter: (source) => !NOT_COPIED.includes(basename(source)) })
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(copy, name)), { recursive: true })
    writeFileSync(join(copy, name), content)
  }
  return copy
}

function linkPackages(copy: string): void {
  symlinkSync(join(STARTER, 'node_modules'), join(copy, 'node_modules'))
}

interface Result {
  status: number | string | null | undefined
  output: string
}

/** Runs the command without the variables that npm and the test runner give to this process. */
function runIn(folder: string, command: string, args: string[]): Promise<Result> {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME }
  return new Promise((done) => {
    execFile(command, args, { cwd: folder, env }, (error, stdout, stderr) =>
      done({ status: error === null ? 0 : error.code, output: stdout + stderr }),
    )
  })
}

async function mustRun(folder: string, command: string, args: string[]): Promise<string> {
  const { status, output } = await runIn(folder, command, args)
  assert.equal(status, 0, output)
  return output
}

const checkTypes = (folder: string) => runIn(folder, 'npm', ['run', 'types:check'])

interface Refused {
  name: string
  files: Record<string, string>
  /** The compiler accepts this file, so only the syntax check can refuse it. */
  passesCompiler?: true
}

const refusedCases: Refused[] = [
  { name: 'an enum', files: { 'app/case.ts': `export enum Plan { Free = 'free' }\n` } },
  {
    name: 'a parameter property',
    files: { 'app/case.ts': 'export class Repository {\n  constructor(private db: number) {}\n}\n' },
  },
  { name: 'a namespace with code', files: { 'app/case.ts': 'export namespace X { export const a = 1 }\n' } },
  { name: 'import with require', files: { 'app/case.ts': `import fs = require('node:fs')\nexport { fs }\n` } },
  {
    name: 'a decorator',
    files: {
      'app/case.ts': `import { version } from 'laravel'

function logged(method: (name: string) => string, context: ClassMethodDecoratorContext): void {}

export class Greeter {
  @logged
  greet(name: string): string {
    return name + version
  }
}
`,
    },
    passesCompiler: true,
  },
  { name: 'a .tsx file', files: { 'app/case.tsx': 'export const a: number = 1\n' }, passesCompiler: true },
  {
    name: 'an interface that is imported without type',
    files: {
      'app/shape.ts': 'export interface Shape { size: number }\n',
      'app/case.ts': `import { Shape } from './shape.ts'\n\nexport const shape: Shape = { size: 1 }\n`,
    },
  },
  { name: 'document', files: { 'app/case.ts': 'export const title = document.title\n' } },
  {
    name: 'an import without its extension',
    files: { 'app/case.ts': `export { version } from './handlers/version'\n` },
  },
]

describe('the starter', { concurrency: Math.max(2, Math.floor(availableParallelism() / 2)) }, () => {
  // Packing builds dist/, which the linked package of the other tests reads. So it ends before they start.
  const packed = mkdtempSync(join(tmpdir(), 'laravel-packed-'))
  before(() => mustRun(FRAMEWORK, 'npm', ['pack', '--pack-destination', packed]))
  after(() => rmSync(packed, { recursive: true, force: true }))

  test('runs from an installed package without a build', async (t) => {
    const copy = copyStarter(t)
    await mustRun(copy, 'npm', ['install', join(packed, 'laravel-0.1.0.tgz')])
    await mustRun(copy, process.execPath, ['main.ts', 'key:generate'])

    const server = spawn(process.execPath, ['main.ts', 'serve'], {
      cwd: copy,
      env: { PATH: process.env.PATH, SERVER_PORT: '0' },
    })
    t.after(() => server.kill('SIGKILL'))
    let output = ''
    server.stdout.on('data', (chunk) => (output += chunk))
    server.stderr.on('data', (chunk) => (output += chunk))
    while (!output.includes('\n') && server.exitCode === null) await wait(10)
    const address = /http:\/\/\S+/.exec(output)?.[0]
    assert.ok(address, output)

    const response = await fetch(`${address}/api/version`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { laravel: '0.1.0' })

    const own = globSync('**/*.js', { cwd: copy, exclude: ['node_modules'] })
    assert.deepEqual(own, [])
    const installed = join(copy, 'node_modules/laravel')
    assert.equal(lstatSync(installed).isSymbolicLink(), false)
    const sources = globSync('**/*.ts', { cwd: installed, exclude: ['node_modules'] })
    assert.ok(sources.length > 0)
    assert.deepEqual(
      sources.filter((file) => !file.endsWith('.d.ts')),
      [],
    )

    await mustRun(copy, 'npm', ['run', 'types:check'])
  })

  test('passes on a fresh starter', async (t) => {
    const copy = copyStarter(t)
    linkPackages(copy)

    const { status, output } = await checkTypes(copy)

    assert.equal(status, 0, output)
    assert.equal(existsSync(join(copy, 'bootstrap/pages.gen.ts')), false)
  })

  for (const { name, files, passesCompiler = false } of refusedCases) {
    test(`refuses ${name}`, async (t) => {
      const copy = copyStarter(t, files)
      linkPackages(copy)

      const { status, output } = await checkTypes(copy)

      assert.notEqual(status, 0)
      assert.match(output, /app\/case\.tsx?/)
      assert.equal(output.includes('error TS'), !passesCompiler, output)
    })
  }

  test('accepts valid files', async (t) => {
    const copy = copyStarter(t, {
      'app/case.ts': `export const limit: number = 3\n\nexport { default as data } from './data.json' with { type: 'json' }\n`,
      'app/data.json': '{"a":1}\n',
      'resources/js/other.ts': 'export const other = 1\n',
      'resources/js/case.tsx': `import { other } from './other'\n\nexport const title: string = document.title + other\n`,
    })
    linkPackages(copy)

    const { status, output } = await checkTypes(copy)

    assert.equal(status, 0, output)
  })
})
