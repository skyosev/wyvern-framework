import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { App } from './app.ts'
import { connectionOptions } from './database/connection.ts'
import { runMigrations } from './database/migrations.ts'
import { CommandError } from './errors.ts'
import { runInScope } from './scope.ts'
import { startServer } from './server.ts'
import { parseEnvText } from './settings.ts'

const DEFAULT_COMMAND = 'serve'

const commands = new Map<string, (app: App) => void | Promise<void>>([
  ['serve', serve],
  ['route:list', listRoutes],
  ['key:generate', generateKey],
  ['migrate', migrate],
])

export async function run(app: App, args: string[] = process.argv.slice(2)): Promise<void> {
  const [name = DEFAULT_COMMAND] = args
  try {
    const command = commands.get(name)
    if (command === undefined) {
      throw new CommandError(`There is no command "${name}". The commands are: ${[...commands.keys()].join(', ')}.`)
    }
    await runInScope({ app }, async () => command(app))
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
  await runMigrations(app, connectionOptions(app), console.log)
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
