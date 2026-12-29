import { TrieRouter } from 'hono/router/trie-router'
import { HttpError } from './errors.ts'
import type { Middleware } from './middleware.ts'
import type { Request } from './request.ts'

export type Handler = (request: Request) => Response | Promise<Response>

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
const DEFAULT_TIMEOUT = 30_000
const LONGEST_TIMER = 2_147_483_647

export class Route {
  readonly method: string
  readonly path: string
  readonly handler: Handler
  #name: string | undefined
  #middleware: readonly Middleware[]
  #timeLimit: number

  constructor(method: string, path: string, handler: Handler, middleware: readonly Middleware[], timeLimit: number) {
    this.method = method
    this.path = path
    this.handler = handler
    this.#middleware = middleware
    this.#timeLimit = timeLimit
  }

  get routeName(): string | undefined {
    return this.#name
  }

  get middlewareList(): readonly Middleware[] {
    return this.#middleware
  }

  get middlewareNames(): string[] {
    return this.#middleware.map((middleware) => middleware.name || '(anonymous)')
  }

  /** In milliseconds. 0 means no limit. */
  get timeLimit(): number {
    return this.#timeLimit
  }

  name(name: string): this {
    this.#name = name
    return this
  }

  middleware(...list: Middleware[]): this {
    this.#middleware = [...this.#middleware, ...list]
    return this
  }

  timeout(ms: number): this {
    this.#timeLimit = checkedTimeLimit(ms)
    return this
  }
}

export class Router {
  readonly #routes: Route[]
  readonly #prefix: string
  readonly #middleware: readonly Middleware[]
  readonly #timeLimit: number

  /** Every router that comes from this one adds its routes to the same list. */
  constructor(
    routes: Route[],
    prefix = '',
    middleware: readonly Middleware[] = [],
    timeLimit: number = DEFAULT_TIMEOUT,
  ) {
    this.#routes = routes
    this.#prefix = prefix
    this.#middleware = middleware
    this.#timeLimit = timeLimit
  }

  get(path: string, handler: Handler): Route {
    return this.#add('GET', path, handler)
  }

  post(path: string, handler: Handler): Route {
    return this.#add('POST', path, handler)
  }

  put(path: string, handler: Handler): Route {
    return this.#add('PUT', path, handler)
  }

  patch(path: string, handler: Handler): Route {
    return this.#add('PATCH', path, handler)
  }

  delete(path: string, handler: Handler): Route {
    return this.#add('DELETE', path, handler)
  }

  prefix(path: string): Router {
    return new Router(this.#routes, `${this.#prefix}/${path}`, this.#middleware, this.#timeLimit)
  }

  middleware(...list: Middleware[]): Router {
    return new Router(this.#routes, this.#prefix, [...this.#middleware, ...list], this.#timeLimit)
  }

  timeout(ms: number): Router {
    return new Router(this.#routes, this.#prefix, this.#middleware, checkedTimeLimit(ms))
  }

  group(register: (route: Router) => void): void {
    register(this)
  }

  #add(method: (typeof METHODS)[number], path: string, handler: Handler): Route {
    const route = new Route(method, joinPath(this.#prefix, path), handler, this.#middleware, this.#timeLimit)
    this.#routes.push(route)
    return route
  }
}

function checkedTimeLimit(ms: number): number {
  if (!Number.isInteger(ms) || ms < 0 || ms > LONGEST_TIMER) {
    throw new RangeError(`A timeout must be a whole number of milliseconds from 0 to ${LONGEST_TIMER}, not ${ms}.`)
  }
  return ms
}

function joinPath(prefix: string, path: string): string {
  const segments = `${prefix}/${path}`.split('/').filter((segment) => segment !== '')
  const joined = `/${segments.join('/')}`

  for (const segment of segments) {
    const isParameter = /^:[A-Za-z][A-Za-z0-9_]*$/.test(segment)
    const isFixedText = /^[^:*?#{}%\\\s]+$/.test(segment) && segment !== '.' && segment !== '..'
    if (!isParameter && !isFixedText) {
      throw new Error(`The route path "${joined}" has the part "${segment}". Use ":name" or plain text, not encoded.`)
    }
  }
  const names = parameterNames(joined)
  if (new Set(names).size < names.length) throw new Error(`The route path "${joined}" has one parameter twice.`)
  return joined
}

export function parameterNames(path: string): string[] {
  return path
    .split('/')
    .filter((segment) => segment.startsWith(':'))
    .map((segment) => segment.slice(1))
}

/** The path as a URL writes it: `/café` becomes `/caf%C3%A9`. Parameters stay as they are. */
export function encodePath(path: string): string {
  return new URL(path, 'http://localhost').pathname
}

export class RouteTable {
  // Hono's RegExpRouter misreads fixed text such as `a|b` and `@1`.
  readonly #router = new TrieRouter<Route>()

  constructor(routes: readonly Route[]) {
    const named = new Map<string, Route>()
    for (const route of routes) {
      this.#router.add(route.method, encodePath(route.path), route)
      if (route.routeName === undefined) continue
      const other = named.get(route.routeName)
      if (other) throw new Error(`The routes ${other.path} and ${route.path} have the same name "${route.routeName}".`)
      named.set(route.routeName, route)
    }
  }

  /** Throws a 404 or a 405 when no route answers this request. */
  find(method: string, encodedPath: string): { route: Route; params: Record<string, string> } {
    let path = encodedPath
    while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)

    const found = this.#match(method === 'HEAD' ? 'GET' : method, path)
    if (found) return { route: found[0], params: decodeParams(found[1]) }

    const allowed = METHODS.filter((other) => this.#match(other, path))
    if (allowed.length === 0) throw new HttpError(404)
    const allow = allowed.flatMap((other) => (other === 'GET' ? ['GET', 'HEAD'] : [other])).join(', ')
    throw new HttpError(405, undefined, { allow })
  }

  #match(method: string, path: string): [route: Route, encodedParams: Record<string, string>] | undefined {
    const [matches] = this.#router.match(method, path)
    // Hono's type also allows positions in a list, which only its other routers give.
    return (matches as [Route, Record<string, string>][])[0]
  }
}

function decodeParams(params: Record<string, string>): Record<string, string> {
  try {
    return Object.fromEntries(Object.entries(params).map(([name, encoded]) => [name, decodeURIComponent(encoded)]))
  } catch {
    throw new HttpError(404)
  }
}
