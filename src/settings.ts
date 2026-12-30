import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { parseIntoClientConfig } from 'pg-connection-string'

export interface System {
  env: Record<string, string | undefined>
  root: string
  log(message: string, error?: unknown): void
}

export interface Settings {
  appName: string
  appEnv: string
  appKey: string | undefined
  appDebug: boolean
  appUrl: URL
  databaseUrl: string | undefined
  serverHost: string
  serverPort: number
  /** In seconds. */
  serverShutdownTimeout: number
}

const HIGHEST_PORT = 65_535
const LONGEST_TIMER_IN_SECONDS = 2_147_483

export function readSettings(system: System): Settings {
  const values = { ...readEnvFile(system.root), ...system.env }
  const read = (key: string, fallback: string) => values[key] || fallback

  const wrong = (key: string, expected: string) => new Error(`${key} must be ${expected}, not "${values[key]}".`)

  const readBoolean = (key: string, fallback: string): boolean => {
    const value = read(key, fallback)
    if (value !== 'true' && value !== 'false') throw wrong(key, 'true or false')
    return value === 'true'
  }

  const readWholeNumber = (key: string, fallback: string, highest: number): number => {
    const value = read(key, fallback)
    if (!/^\d+$/.test(value) || Number(value) > highest) throw wrong(key, `a whole number from 0 to ${highest}`)
    return Number(value)
  }

  const readUrl = (key: string, fallback: string): URL => {
    const url = URL.parse(read(key, fallback))
    if (url?.protocol !== 'http:' && url?.protocol !== 'https:') {
      throw wrong(key, 'a URL that starts with http:// or https://')
    }
    return url
  }

  const readDatabaseUrl = (): string | undefined => {
    const url = values.DATABASE_URL || undefined
    if (url === undefined || namesPostgresDatabase(url)) return url
    // The value is left out, because it holds the password.
    throw new Error(
      'DATABASE_URL must be a URL with the name of a database, such as postgres://user:password@127.0.0.1/wyvern. ' +
        'A character such as # or @ is written in its encoded form, %23 or %40.',
    )
  }

  return {
    appName: read('APP_NAME', 'Wyvern'),
    appEnv: read('APP_ENV', 'production'),
    appKey: values.APP_KEY || undefined,
    appDebug: readBoolean('APP_DEBUG', 'false'),
    appUrl: readUrl('APP_URL', 'http://localhost'),
    databaseUrl: readDatabaseUrl(),
    serverHost: read('SERVER_HOST', '127.0.0.1'),
    serverPort: readWholeNumber('SERVER_PORT', '8000', HIGHEST_PORT),
    serverShutdownTimeout: readWholeNumber('SERVER_SHUTDOWN_TIMEOUT', '20', LONGEST_TIMER_IN_SECONDS),
  }
}

function namesPostgresDatabase(url: string): boolean {
  if (!/^postgres(ql)?:\/\//.test(url)) return false
  // A ? or # in a password can cut it off before its @, and the name of the database then holds a part of it.
  if (/[?#].*@/s.test(url)) return false
  try {
    const { database } = parseIntoClientConfig(url)
    // A / in the password ends the host early, and the name then holds the rest of the password, up to and past the @.
    return Boolean(database) && !database?.includes('@')
  } catch {
    return false
  }
}

function readEnvFile(root: string): NodeJS.Dict<string> {
  try {
    return parseEnvText(readFileSync(join(root, '.env'), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

/**
 * Node reads the line after `KEY= `, with a space at the end, as the value of KEY.
 * A line like that inside a quoted value loses its space too.
 */
export function parseEnvText(text: string): NodeJS.Dict<string> {
  return parseEnv(text.replace(/^([ \t]*(?:export[ \t]+)?[\w.-]+[ \t]*=)[ \t]+$/gm, '$1'))
}
