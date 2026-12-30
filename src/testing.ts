import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { after, before, test as nodeTest } from 'node:test'
import type { App } from './app.ts'
import { closeRealDatabase, protectDatabases, realDatabaseOf } from './database/connection.ts'
import type { Database } from './database/connection.ts'
import { takeTestDatabase } from './database/test-databases.ts'
import { alreadyEnded } from './database/transaction.ts'
import { runInScope } from './scope.ts'

const DEFAULT_TIMEOUT = 30_000
const LONGEST_PREPARATION = 60_000
const LONGEST_CLEANUP = 5000

export type TestBody = (context: { client: TestClient }) => void | Promise<void>

export interface TestFunction {
  (name: string, run: TestBody): void
  (name: string, options: { timeout?: number }, run: TestBody): void
}

export interface SendOptions {
  /** `null` leaves out a header that the client sends by itself. */
  headers?: Record<string, string | null>
}

export interface CreateTestOptions {
  /**
   * The tests run in the database of `DATABASE_URL`: nothing is copied and nothing rolls back. A hook cannot query it,
   * and work that outlives its test cannot start a query there. So a test awaits its writes and cleans up in its own
   * body. A statement that still runs when the test ends is cancelled, but Postgres can still save its writes. When the
   * test command is stopped, a statement that Postgres already has can run on, and its writes can still be saved.
   *
   * When the test ends, the signal of each request that it sent to its application is aborted, also after a request that
   * succeeded.
   */
  usesRealDatabase?: boolean
}

/**
 * With a database, all tests of a file share a copy of it, and each test runs in a transaction that is rolled back,
 * unless `usesRealDatabase` is set.
 */
export function createTest(app: App, { usesRealDatabase = false }: CreateTestOptions = {}): TestFunction {
  protectDatabases()
  const hasDatabase = app.settings.databaseUrl !== undefined
  let needsHooks = hasDatabase

  let taken: Awaited<ReturnType<typeof takeTestDatabase>> | undefined
  const addHooks = () => {
    if (!usesRealDatabase) {
      const take = async () => {
        taken = await takeTestDatabase(app)
      }
      before(take, { timeout: LONGEST_PREPARATION })
    }
    // Waits for a query that was cancelled. Else the process ends before Postgres hears of the cancel.
    after(() => (usesRealDatabase ? closeRealDatabase(app) : taken?.close()), { timeout: LONGEST_CLEANUP })
  }
  // The first test can be in a `describe`, and a hook that is added there belongs only to that `describe`.
  const forWholeFile = AsyncLocalStorage.snapshot()

  return (name: string, ...rest: [TestBody] | [{ timeout?: number }, TestBody]) => {
    // Not before the first test: with `--test-force-exit`, Node never ends a file that has hooks and no test.
    if (needsHooks) forWholeFile(addHooks)
    needsHooks = false

    const [options, run] = rest.length === 1 ? [{}, rest[0]] : rest
    void nodeTest(name, { timeout: options.timeout ?? DEFAULT_TIMEOUT }, ({ signal }) => {
      if (hasDatabase && !usesRealDatabase && taken === undefined) {
        throw new Error(
          'This test has no database, because the first test of the file began inside another test. ' +
            'Put the tests at the top level of the file or in a `describe`.',
        )
      }
      const database = usesRealDatabase && hasDatabase ? realDatabaseOf(app) : taken?.database
      return runTest(app, database, usesRealDatabase, signal, async () => run({ client: new TestClient(app) }))
    })
  }
}

async function runTest(
  app: App,
  database: Database | undefined,
  usesRealDatabase: boolean,
  signalOfTest: AbortSignal,
  run: () => Promise<void>,
): Promise<void> {
  const controller = new AbortController()
  const abort = () => controller.abort(signalOfTest.reason)
  signalOfTest.addEventListener('abort', abort)
  try {
    await runInScope({ app, database, signal: controller.signal }, async () =>
      database === undefined || usesRealDatabase ? run() : database.transactionForTest(run),
    )
  } finally {
    // Node also aborts its signal when a test passes, and a late query would then not say that an `await` is missing.
    signalOfTest.removeEventListener('abort', abort)
    // No transaction ends here to refuse late work, and a request that the test left behind has a `state` of its own:
    // it shares only the signal with the test. An ordinary test must not abort. The signal is a part of
    // `request().signal`, so this runs each `abort` listener of the application, also after a request that succeeded.
    if (usesRealDatabase) controller.abort(alreadyEnded('a test'))
  }
}

export class TestClient {
  readonly #app: App
  readonly #cookies = new Map<string, string>()

  constructor(app: App) {
    this.#app = app
  }

  get(url: string, options?: SendOptions): Promise<TestResponse> {
    return this.#send('GET', url, undefined, options)
  }

  post(url: string, body?: unknown, options?: SendOptions): Promise<TestResponse> {
    return this.#send('POST', url, body, options)
  }

  put(url: string, body?: unknown, options?: SendOptions): Promise<TestResponse> {
    return this.#send('PUT', url, body, options)
  }

  patch(url: string, body?: unknown, options?: SendOptions): Promise<TestResponse> {
    return this.#send('PATCH', url, body, options)
  }

  delete(url: string, body?: unknown, options?: SendOptions): Promise<TestResponse> {
    return this.#send('DELETE', url, body, options)
  }

  async #send(method: string, url: string, body: unknown, options: SendOptions = {}): Promise<TestResponse> {
    const isJson = body !== undefined && !(body instanceof URLSearchParams)
    const headers = new Headers({ 'sec-fetch-site': 'same-origin' })
    if (isJson) headers.set('content-type', 'application/json')
    if (this.#cookies.size > 0) {
      headers.set('cookie', [...this.#cookies].map(([name, value]) => `${name}=${value}`).join('; '))
    }
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (value === null) headers.delete(name)
      else headers.set(name, value)
    }

    const raw = new Request(new URL(url, this.#app.settings.appUrl), {
      method,
      headers,
      body: isJson ? JSON.stringify(body) : (body as URLSearchParams | undefined),
    })
    const response = await this.#app.handle(raw, { remoteAddress: '127.0.0.1' })
    for (const cookie of response.headers.getSetCookie()) this.#keepCookie(cookie)
    return new TestResponse(response.status, response.headers, await response.text())
  }

  #keepCookie(line: string): void {
    const [pair = '', ...parts] = line.split(';')
    const [name, value] = splitAtEquals(pair)
    const attributes = new Map(parts.map(splitAtEquals).map(([key, setting]) => [key.toLowerCase(), setting]))

    const maxAge = attributes.get('max-age')
    const expires = attributes.get('expires')
    const isExpired = maxAge !== undefined ? Number(maxAge) <= 0 : Date.parse(expires ?? '') <= Date.now()
    if (isExpired) this.#cookies.delete(name)
    else this.#cookies.set(name, value)
  }
}

function splitAtEquals(text: string): [name: string, value: string] {
  const at = text.indexOf('=')
  return at === -1 ? [text.trim(), ''] : [text.slice(0, at).trim(), text.slice(at + 1).trim()]
}

const LONGEST_BODY_IN_MESSAGE = 500

export class TestResponse {
  readonly status: number
  readonly headers: Headers
  readonly #body: string

  constructor(status: number, headers: Headers, body: string) {
    this.status = status
    this.headers = headers
    this.#body = body
  }

  text(): string {
    return this.#body
  }

  json(): any {
    return JSON.parse(this.#body)
  }

  assertOk(): this {
    return this.assertStatus(200)
  }

  assertStatus(status: number): this {
    assert.equal(this.status, status, this.#describe(`Expected status ${status}, but got ${this.status}.`))
    return this
  }

  assertRedirect(location?: string): this {
    const actual = this.headers.get('location')
    const isRedirect = this.status >= 300 && this.status < 400 && actual !== null
    assert.ok(isRedirect, this.#describe(`Expected a redirect, but got status ${this.status}.`))
    if (location !== undefined) {
      assert.equal(actual, location, `Expected a redirect to ${location}, but it goes to ${actual}.`)
    }
    return this
  }

  #describe(problem: string): string {
    return `${problem} The body starts with:\n${this.#body.slice(0, LONGEST_BODY_IN_MESSAGE)}`
  }
}
