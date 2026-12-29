import assert from 'node:assert/strict'
import { test as nodeTest } from 'node:test'
import type { App } from './app.ts'

const DEFAULT_TIMEOUT = 30_000

export type TestBody = (context: { client: TestClient }) => void | Promise<void>

export interface TestFunction {
  (name: string, run: TestBody): void
  (name: string, options: { timeout?: number }, run: TestBody): void
}

export interface SendOptions {
  /** `null` leaves out a header that the client sends by itself. */
  headers?: Record<string, string | null>
}

export function createTest(app: App): TestFunction {
  return (name: string, ...rest: [TestBody] | [{ timeout?: number }, TestBody]) => {
    const [options, run] = rest.length === 1 ? [{}, rest[0]] : rest
    void nodeTest(name, { timeout: options.timeout ?? DEFAULT_TIMEOUT }, () => run({ client: new TestClient(app) }))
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
