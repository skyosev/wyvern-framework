import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createApp } from '../src/app.ts'
import type { App, AppConfig, Connection } from '../src/app.ts'
import type { Router } from '../src/routing.ts'

interface AppParts {
  web?: (route: Router) => void
  api?: (route: Router) => void
  config?: Partial<AppConfig>
  env?: Record<string, string | undefined>
  root?: string
}

export interface LogEntry {
  message: string
  error?: unknown
}

const FOLDER_WITHOUT_ENV_AND_PUBLIC = import.meta.dirname

export function makeApp({ web, api, config, env, root }: AppParts = {}): { app: App; logs: LogEntry[] } {
  const logs: LogEntry[] = []
  const nothing = () => {}
  const app = createApp(
    {
      config: { trustedProxies: [], trustedHosts: [], ...config },
      routes: { web: web ?? nothing, api: api ?? nothing },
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

const folders: string[] = []
process.on('exit', () => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })))

export function temporaryFolder(files: Record<string, string> = {}): string {
  const folder = mkdtempSync(join(tmpdir(), 'laravel-'))
  folders.push(folder)
  for (const [name, content] of Object.entries(files)) {
    const path = join(folder, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  return folder
}
