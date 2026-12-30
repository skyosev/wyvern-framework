import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { App } from './app.ts'
import { connectionOptions, isProtected } from './database/connection.ts'
import { db } from './database/db.ts'
import { runMigrations } from './database/migrations.ts'
import { prepareTestDatabases } from './database/test-databases.ts'
import { CommandError } from './errors.ts'
import { runInScope } from './scope.ts'
import { startServer } from './server.ts'
import { parseEnvText } from './settings.ts'

const DEFAULT_COMMAND = 'serve'
const TEST_FILES = 'tests/**/*.test.ts'
const PATTERN_OPTIONS = ['--test-name-pattern', '--test-skip-pattern']
const STOP_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const
const LONGEST_STOP = 1000

const commands = new Map<string, (app: App, args: string[]) => void | Promise<void>>([
  ['serve', serve],
  ['route:list', listRoutes],
  ['key:generate', generateKey],
  ['migrate', migrate],
  ['db:seed', seedDatabase],
  ['test', runTests],
])

export async function run(app: App, args: string[] = process.argv.slice(2)): Promise<void> {
  const [name = DEFAULT_COMMAND, ...rest] = args
  try {
    const command = commands.get(name)
    if (command === undefined) {
      throw new CommandError(`There is no command "${name}". The commands are: ${[...commands.keys()].join(', ')}.`)
    }
    await runInScope({ app }, async () => command(app, rest))
  } catch (error) {
    if (!(error instanceof CommandError)) throw error
    console.error(error.message)
    process.exitCode = 1
  }
}

async function serve(app: App): Promise<void> {
  if (!isValidKey(app.settings.appKey)) {
    throw new CommandError('APP_KEY is missing or not valid. Run: node main.ts key:generate')
  }
  const { serverHost, serverPort } = app.settings
  const host = serverHost.includes(':') ? `[${serverHost}]` : serverHost
  try {
    const { port } = await startServer(app)
    console.log(`Server running on http://${host}:${port}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    throw new CommandError(`${host}:${serverPort} is already in use.`)
  }
}

async function migrate(app: App): Promise<void> {
  if (isProtected(app)) {
    throw new CommandError(
      'migrate cannot run in a test file, because it would change the real database. ' +
        'An ordinary test has the tables already. ' +
        'For a test with usesRealDatabase, run node main.ts migrate before the tests.',
    )
  }
  await runMigrations(app, connectionOptions(app), console.log)
}

/** In one transaction, so that a seeder that failed can run again. */
async function seedDatabase({ seed }: App): Promise<void> {
  if (seed === undefined) throw new CommandError('There is no seeder. Give createApp one with the option `seed`.')
  await db.transaction(seed)
}

async function runTests(app: App, args: string[]): Promise<void> {
  // Without the equals sign, the pattern would count as a test file.
  const patternOption = args.find((arg) => PATTERN_OPTIONS.includes(arg))
  if (patternOption !== undefined) {
    throw new CommandError(`Give ${patternOption} its pattern after an equals sign, such as ${patternOption}=word.`)
  }
  if (app.settings.databaseUrl !== undefined) await prepareTestDatabases(app)

  const options = args.filter((arg) => arg.startsWith('-'))
  const files = args.filter((arg) => !arg.startsWith('-'))
  if (files.length === 0) files.push(TEST_FILES)
  // Node ignores an option that follows a file.
  const child = spawn(process.execPath, ['--test', '--test-force-exit', ...options, ...files], {
    cwd: app.system.root,
    stdio: 'inherit',
    // A process group of its own, so that `endGroup` reaches every test file. Windows ends the tests with their runner,
    // but only when they are not detached.
    detached: process.platform !== 'win32',
  })
  let limit: NodeJS.Timeout | undefined
  // Except on Windows, Ctrl+C reaches only this process, and the tests would then run on. `on`, so that a second Ctrl+C
  // does not end this process before the tests.
  const stop = (signal: NodeJS.Signals) => {
    child.kill(signal)
    // With `--test-isolation=none`, a test that blocks also blocks the runner.
    limit ??= setTimeout(() => endGroup(child.pid as number), LONGEST_STOP)
  }
  for (const signal of STOP_SIGNALS) process.on(signal, stop)
  try {
    const [status] = await once(child, 'close')
    // A signal that ended the tests leaves no status.
    process.exitCode = status ?? 1
    if (limit !== undefined) {
      clearTimeout(limit)
      endGroup(child.pid as number)
      process.exitCode = 1
    }
  } finally {
    // `run` is public, and a process can call it more than once.
    for (const signal of STOP_SIGNALS) process.off(signal, stop)
  }
}

/** Node's test runner does not wait for a test file that handles the signal itself. */
function endGroup(leader: number): void {
  try {
    process.kill(-leader, 'SIGKILL')
  } catch {
    // No process of the group is left. Windows has no groups, and always comes here.
  }
}

function listRoutes(app: App): void {
  const rows = app.routes.map((route) => [
    route.method,
    route.path,
    route.routeName ?? '',
    route.middlewareNames.join(', '),
  ])
  const widthOf = (column: number) => Math.max(...rows.map((row) => row[column]?.length ?? 0))
  for (const row of rows) {
    console.log(
      row
        .map((cell, column) => cell.padEnd(widthOf(column)))
        .join('   ')
        .trimEnd(),
    )
  }
}

const KEY_PREFIX = 'base64:'
const KEY_BYTES = 32

function isValidKey(key = ''): boolean {
  if (!key.startsWith(KEY_PREFIX)) return false
  try {
    return Uint8Array.fromBase64(key.slice(KEY_PREFIX.length)).length === KEY_BYTES
  } catch {
    return false
  }
}

/** Reads the file and not the settings, because a variable of the host can hide what the file has. */
function generateKey(app: App): void {
  const file = join(app.system.root, '.env')
  const example = join(app.system.root, '.env.example')
  const source = [file, example].find((path) => existsSync(path))
  const before = source === undefined ? '' : readFileSync(source, 'utf8')
  const valuesBefore = parseEnvText(before)
  if (valuesBefore.APP_KEY) {
    throw new CommandError(
      `APP_KEY already has a value in ${source}. A new key makes old sessions and cookies unreadable. ` +
        'To replace it, make APP_KEY empty first.',
    )
  }

  const key = KEY_PREFIX + randomBytes(KEY_BYTES).toString('base64')
  const line = `APP_KEY=${key}`
  const after = withKeyLine(before, line)
  // The line can be a part of a longer quoted value.
  if (!isDeepStrictEqual({ ...parseEnvText(after) }, { ...valuesBefore, APP_KEY: key })) {
    throw new CommandError(`The key cannot be added to ${file} without a change to another value. Add this line:\n${line}`)
  }
  writeFileSync(file, after, { mode: 0o600 })
  console.log(`APP_KEY is set in ${file}.`)
}

function withKeyLine(text: string, line: string): string {
  const last = [...text.matchAll(/^[ \t]*(?:export[ \t]+)?APP_KEY[ \t]*=.*$/gm)].at(-1)
  if (last !== undefined) return text.slice(0, last.index) + line + text.slice(last.index + last[0].length)
  const separator = text === '' || text.endsWith('\n') ? '' : '\n'
  return `${text}${separator}${line}\n`
}
