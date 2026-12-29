import { parseWholeNumber } from './database/columns.ts'
import type { ModelClass } from './database/model.ts'
import { Query } from './database/query.ts'
import { HttpError } from './errors.ts'

export const BODY_LIMIT = 2 * 1024 * 1024

export class Request {
  readonly raw: globalThis.Request
  readonly url: URL
  readonly params: Readonly<Record<string, string>> = {}
  /** Aborted when the time of the route is over. */
  readonly signal: AbortSignal
  #input: Promise<Record<string, unknown>> | undefined

  constructor(raw: globalThis.Request, signal: AbortSignal) {
    this.raw = raw
    this.url = new URL(raw.url)
    this.signal = signal
  }

  get method(): string {
    return this.raw.method
  }

  get headers(): Headers {
    return this.raw.headers
  }

  /** The fields of the body, or of the query string for GET and HEAD. */
  input(): Promise<Record<string, unknown>> {
    this.#input ??= readInput(this)
    return this.#input
  }

  /** The model whose id is in the route parameter with the name of its class: `:post` for `Post`. */
  model<M, R>(query: Query<M, R>): Promise<M>
  model<T extends ModelClass>(model: T): Promise<InstanceType<T>>
  async model(target: Query<unknown, unknown> | ModelClass): Promise<unknown> {
    const query = target instanceof Query ? target : new Query(target)
    const className = Query.modelName(query)
    const parameter = className.charAt(0).toLowerCase() + className.slice(1)
    const text = this.params[parameter]
    if (text === undefined) {
      throw new Error(`request.model(${className}) needs a route with the parameter ":${parameter}".`)
    }

    const id = parseWholeNumber(text)
    if (id === undefined) throw new HttpError(404)
    return query.findOrFail(id)
  }
}

async function readInput(request: Request): Promise<Record<string, unknown>> {
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
  const input = hasBody ? await readBody(request) : Object.fromEntries(request.url.searchParams)
  if (!isStorable(input)) throw new HttpError(400)
  return input
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const bytes = await readBytes(request.raw)
  if (bytes.length === 0) return {}

  const contentType = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
  if (contentType === 'application/json') return parseJsonObject(decode(bytes))
  // An assignment to __proto__ would lose the field. Object.fromEntries keeps it.
  if (contentType === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(decode(bytes)))
  throw new HttpError(415)
}

async function readBytes(raw: globalThis.Request): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for await (const chunk of raw.body ?? []) {
      size += chunk.byteLength
      if (size > BODY_LIMIT) throw new HttpError(413)
      chunks.push(chunk)
    }
  } catch (error) {
    // The client has gone. That is not a failure of the server, so it must not reach the log as one.
    if (raw.signal.aborted) throw new HttpError(400)
    throw error
  }
  return Buffer.concat(chunks)
}

function decode(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new HttpError(400)
  }
}

function parseJsonObject(text: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new HttpError(400)
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400)
  return value as Record<string, unknown>
}

/** Postgres refuses a NUL character, and half of a surrogate pair comes back changed. */
function isStorable(input: Record<string, unknown>): boolean {
  // A list and not recursion, because a small body can be nested deeply enough to overflow the stack.
  const unchecked: unknown[] = [input]
  while (unchecked.length > 0) {
    const value = unchecked.pop()
    if (typeof value === 'string') {
      if (!isStorableText(value)) return false
    } else if (Array.isArray(value)) {
      for (const item of value) unchecked.push(item)
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, item] of Object.entries(value)) unchecked.push(key, item)
    }
  }
  return true
}

function isStorableText(text: string): boolean {
  return text.isWellFormed() && !text.includes('\0')
}
