import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout as wait } from 'node:timers/promises'
import { inspect } from 'node:util'
import { createApp } from '../src/app.ts'
import type { App, AppConfig, Connection } from '../src/app.ts'
import type { Migration } from '../src/database/migrations.ts'
import type { Router } from '../src/routing.ts'

export interface AppParts {
  web?: (route: Router) => void
  api?: (route: Router) => void
  config?: Partial<AppConfig>
  env?: Record<string, string | undefined>
  root?: string
  migrations?: readonly Migration[]
  seed?: () => Promise<unknown>
}

export interface LogEntry {
  message: string
  error?: unknown
}

export const idsOf = (models: readonly { id: number }[]) => models.map(({ id }) => id)
export const sortedIdsOf = (models: readonly { id: number }[]) => idsOf(models).sort((a, b) => a - b)
/** What the browser gets of a model. */
export const sentBy = (model: object) => JSON.parse(JSON.stringify(model))

const FOLDER_WITHOUT_ENV_AND_PUBLIC = import.meta.dirname

export function makeApp(parts: AppParts = {}): { app: App; logs: LogEntry[] } {
  const { web, api, config, env, root, migrations = [], seed } = parts
  const logs: LogEntry[] = []
  const nothing = () => {}
  const app = createApp(
    {
      config: { trustedProxies: [], trustedHosts: [], ...config },
      routes: { web: web ?? nothing, api: api ?? nothing },
      migrations,
      seed,
    },
    {
      env: env ?? {},
      root: root ?? FOLDER_WITHOUT_ENV_AND_PUBLIC,
      log: (message, error) => logs.push({ message, error }),
    },
  )
  return { app, logs }
}

export function send(app: App, path: string, init?: RequestInit, connection?: Connection): Promise<Response> {
  return app.handle(new Request(`http://localhost${path}`, init), connection)
}

/** Gives the error of a promise that must fail. The promise may fail before the test looks at it. */
export function errorOf(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    (value) => assert.fail(`Expected an error, but got ${inspect(value)}.`),
    (error) => error,
  )
}

export async function eventually(isTrue: () => boolean | Promise<boolean>, limit = 500): Promise<void> {
  const end = performance.now() + limit
  while (!(await isTrue())) {
    assert.ok(performance.now() < end, `Not true after ${limit} ms: ${isTrue}`)
    await wait(10)
  }
}

const folders: string[] = []
process.on('exit', () => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })))

export function temporaryFolder(files: Record<string, string> = {}): string {
  const folder = mkdtempSync(join(tmpdir(), 'wyvern-'))
  folders.push(folder)
  for (const [name, content] of Object.entries(files)) {
    const path = join(folder, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  return folder
}

/** The process gets no other variables, so the test runner in it does not take itself for a part of this test. */
export async function runNode(
  folder: string,
  args: string[],
  env: Record<string, string | undefined> = {},
  onOutput?: (text: string) => void,
) {
  const child = spawn(process.execPath, args, {
    cwd: folder,
    env: { PATH: process.env.PATH, ...env },
    timeout: 10_000,
    killSignal: 'SIGKILL',
  })
  if (onOutput !== undefined) child.stdout.setEncoding('utf8').on('data', onOutput)
  const [stdout, stderr, [status]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')])
  return { status, stdout, stderr }
}
