import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  globSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { dropDatabases, queryOnce, urlOf } from '../test/database.ts'

const FRAMEWORK = resolve(import.meta.dirname, '..')
const STARTER = resolve(FRAMEWORK, '../wyvern')
const NOT_COPIED = ['node_modules', '.git', '.env', '.superpowers']

function temporaryFolder(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'wyvern-starter-'))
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

/** The tests of an application make their databases from this one, and their names start with its name. */
function unusedDatabase(t: TestContext): { name: string; url: string } {
  const name = `wyvern_acceptance_${randomBytes(4).toString('hex')}`
  t.after(() => dropDatabases(name))
  return { name, url: urlOf(name) }
}

async function ownDatabase(t: TestContext): Promise<string> {
  const { name, url } = unusedDatabase(t)
  await queryOnce(urlOf('postgres'), `create database ${name}`)
  return url
}

interface Result {
  status: number | string | null | undefined
  output: string
}

/** Runs the command without the variables that npm and the test runner give to this process. */
function runIn(folder: string, command: string, args: string[], added: Record<string, string> = {}): Promise<Result> {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...added }
  return new Promise((done) => {
    execFile(command, args, { cwd: folder, env }, (error, stdout, stderr) =>
      done({ status: error === null ? 0 : error.code, output: stdout + stderr }),
    )
  })
}

async function mustRun(folder: string, command: string, args: string[], env?: Record<string, string>): Promise<string> {
  const { status, output } = await runIn(folder, command, args, env)
  assert.equal(status, 0, output)
  return output
}

/** With `--test-force-exit`, Node can skip tests and still end with status 0. So the last test must have passed. */
function assertRanToTheEnd(output: string): void {
  assert.match(output, /✔ refuses a second post with the same title/)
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
      'app/case.ts': `import { version } from 'wyvern-framework'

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
  const packed = mkdtempSync(join(tmpdir(), 'wyvern-packed-'))
  before(() => mustRun(FRAMEWORK, 'npm', ['pack', '--pack-destination', packed]))
  after(() => rmSync(packed, { recursive: true, force: true }))

  test('runs from an installed package without a build', async (t) => {
    const copy = copyStarter(t)
    const env = { DATABASE_URL: await ownDatabase(t) }
    await mustRun(copy, 'npm', ['install', join(packed, 'wyvern-framework-0.1.0.tgz')])
    await mustRun(copy, process.execPath, ['main.ts', 'key:generate'])
    await mustRun(copy, process.execPath, ['main.ts', 'migrate'], env)

    const server = spawn(process.execPath, ['main.ts', 'serve'], {
      cwd: copy,
      env: { PATH: process.env.PATH, SERVER_PORT: '0', ...env },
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
    assert.deepEqual(await response.json(), { wyvern: '0.1.0' })
    assertRanToTheEnd(await mustRun(copy, 'npm', ['test'], env))

    const own = globSync('**/*.js', { cwd: copy, exclude: ['node_modules'] })
    assert.deepEqual(own, [])
    const installed = join(copy, 'node_modules/wyvern-framework')
    assert.equal(lstatSync(installed).isSymbolicLink(), false)
    const sources = globSync('**/*.ts', { cwd: installed, exclude: ['node_modules'] })
    assert.ok(sources.length > 0)
    assert.deepEqual(
      sources.filter((file) => !file.endsWith('.d.ts')),
      [],
    )

    // The other tests reach the framework through a link to its checkout, which has the packages for development. Only
    // here do the types of models come from the published declarations alone.
    mkdirSync(join(copy, 'app/types'))
    for (const name of globSync('*.ts', { cwd: join(FRAMEWORK, 'test/types') })) {
      const source = readFileSync(join(FRAMEWORK, 'test/types', name), 'utf8')
      writeFileSync(join(copy, 'app/types', name), source.replaceAll('../../src/index.ts', 'wyvern-framework'))
    }
    await mustRun(copy, 'npm', ['run', 'types:check'])

    // A package that publishes its models emits their declarations, so the compiler needs a name for each type in them.
    // They go outside the copy, because the type checks below compile every `.ts` file in it.
    const declarations = join(copy, '../declarations')
    const emit = ['--noEmit', 'false', '--declaration', '--emitDeclarationOnly', '--outDir', declarations]
    await mustRun(copy, 'npm', ['exec', '--', 'tsc', '-p', 'tsconfig.server.json', ...emit])
    assert.ok(existsSync(join(declarations, 'app/types/post.d.ts')))
    const published = globSync('**/*.d.ts', { cwd: declarations })
    assert.deepEqual(
      published.filter((file) => readFileSync(join(declarations, file), 'utf8').includes('kysely')),
      [],
    )

    // A second package reads these declarations, and gets the types of the loaded models from them.
    const caller = dirname(copy)
    writeFileSync(join(caller, 'package.json'), '{ "type": "module" }\n')
    symlinkSync(join(copy, 'node_modules'), join(caller, 'node_modules'))
    writeFileSync(
      join(caller, 'caller.ts'),
      `import { people, postPage, talk } from './declarations/app/types/published.js'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
function holds<_T extends true>(): void {}

const post = (await postPage())[0]!
const { name } = post.comments.value[0]!.user.value
holds<Equal<typeof name, string>>()
holds<Equal<typeof post.commentsCount, number>>()
const role = (await people()).roles.value[0]!
holds<Equal<typeof role.join.level, 'owner' | 'member'>>()
const comment = (await talk())[0]!
if (comment.commentableType === 'post') {
  const author = comment.commentable.value?.user.value.name
  holds<Equal<typeof author, string | undefined>>()
}
`,
    )
    const compilerArguments = [
      '--ignoreConfig', '--noEmit', '--strict', '--skipLibCheck',
      '--target', 'esnext',
      '--module', 'nodenext',
      '--types', 'node',
      'caller.ts',
    ]
    await mustRun(caller, join(copy, 'node_modules/.bin/tsc'), compilerArguments)

    // An application may check the declarations of its packages too. Other packages can have errors of their own there.
    const libraryCheck = ['exec', '--', 'tsc', '-p', 'tsconfig.server.json', '--skipLibCheck', 'false']
    const { status, output: libraryErrors } = await runIn(copy, 'npm', libraryCheck)
    // The statuses of a compiler that checked the files, without and with type errors.
    assert.ok(status === 0 || status === 2, libraryErrors)
    assert.deepEqual(
      libraryErrors.split('\n').filter((line) => line.includes('node_modules/wyvern-framework')),
      [],
    )

    // `@ts-expect-error` accepts any error. So one is removed, to see which error it hides.
    const models = join(copy, 'app/types/models.ts')
    const lines = readFileSync(models, 'utf8').split('\n')
    const refused = lines.indexOf("  Post.query().where('nope', 1)")
    assert.match(lines[refused - 1] ?? '', /\/\/ @ts-expect-error/)
    writeFileSync(models, lines.toSpliced(refused - 1, 1).join('\n'))

    const unchecked = await checkTypes(copy)

    // The status of the compiler for a type error.
    assert.equal(unchecked.status, 2, unchecked.output)
    const errors = unchecked.output.split('\n').filter((line) => line.includes('error TS'))
    assert.equal(errors.length, 1, unchecked.output)
    // The removed line moved the refused one up, to the number that its index had.
    assert.ok(errors[0]?.startsWith(`app/types/models.ts(${refused},`), unchecked.output)
  })

  test('stores posts from an empty database', async (t) => {
    const copy = copyStarter(t)
    linkPackages(copy)
    const url = await ownDatabase(t)

    for (const command of ['migrate', 'migrate', 'db:seed', 'db:seed']) {
      await mustRun(copy, process.execPath, ['main.ts', command], { DATABASE_URL: url })
    }

    const tables = await queryOnce(url, `select tablename from pg_tables where schemaname = 'public' order by 1`)
    assert.deepEqual(
      tables.map(({ tablename }) => tablename),
      ['migrations', 'posts', 'users'],
    )
    const [index] = await queryOnce(url, `select indexdef from pg_indexes where indexname = 'posts_title_unique'`)
    assert.match(index?.indexdef ?? '', /^CREATE UNIQUE INDEX .* \(title\)$/)
    const [counts] = await queryOnce(
      url,
      `select (select count(*)::int from migrations) as migrations, (select count(*)::int from users) as users,
        (select count(*)::int from posts) as posts`,
    )
    assert.deepEqual(counts, { migrations: 2, users: 1, posts: 0 })
  })

  test('names the statement for a missing database', async (t) => {
    const copy = copyStarter(t)
    linkPackages(copy)
    const env = { DATABASE_URL: unusedDatabase(t).url }

    for (const [command, args] of [
      [process.execPath, ['main.ts', 'migrate']],
      ['npm', ['test']],
    ] as const) {
      const { status, output } = await runIn(copy, command, [...args], env)

      assert.equal(status, 1, output)
      assert.match(output, /create database/)
    }
  })

  test('runs its tests twice at the same time', async (t) => {
    const copy = copyStarter(t)
    linkPackages(copy)
    const url = await ownDatabase(t)
    // Gives the application's database the table that must stay empty.
    await mustRun(copy, process.execPath, ['main.ts', 'migrate'], { DATABASE_URL: url })

    const npmTest = () => runIn(copy, 'npm', ['test'], { DATABASE_URL: url })
    const first = npmTest()
    await wait(100)
    const runs = await Promise.all([first, npmTest()])

    for (const { status, output } of runs) {
      assert.equal(status, 0, output)
      assertRanToTheEnd(output)
    }
    assert.deepEqual(await queryOnce(url, 'select id from posts'), [])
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
