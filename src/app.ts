import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import type { Migration } from './database/migrations.ts'
import { HttpError } from './errors.ts'
import { addSecurityHeaders, checkHost, pipeline, trustProxies } from './middleware.ts'
import type { Next } from './middleware.ts'
import { BODY_LIMIT, Request } from './request.ts'
import { Router, RouteTable } from './routing.ts'
import type { Route } from './routing.ts'
import { openScope, scopes } from './scope.ts'
import type { Scope } from './scope.ts'
import { readSettings } from './settings.ts'
import type { Settings, System } from './settings.ts'

export interface AppConfig {
  trustedProxies: string[]
  trustedHosts: string[]
}

export interface AppOptions {
  config: AppConfig
  routes: { web: (route: Router) => void; api: (route: Router) => void }
  migrations?: readonly Migration[]
  seed?: () => Promise<unknown>
}

export interface Connection {
  remoteAddress?: string | undefined
}

export interface App {
  readonly settings: Settings
  readonly system: System
  readonly routes: readonly Route[]
  readonly migrations: readonly Migration[]
  readonly seed: (() => Promise<unknown>) | undefined
  handle(raw: globalThis.Request, connection?: Connection): Promise<Response>
}

/** The limit of a route includes its response body, so the timer runs until the body has ended. */
interface Deadline {
  readonly controller: AbortController
  timer: NodeJS.Timeout | undefined
  /** Set when the answer is out and the timer only limits the cleanup of the body, as after a `HEAD` request. */
  isAnswered: boolean
}

export function createApp(
  { config, routes: register, migrations = [], seed }: AppOptions,
  replaced: Partial<System> = {},
): App {
  const system: System = { env: process.env, root: process.cwd(), log: console.error, ...replaced }
  const settings = readSettings(system)

  const routes: Route[] = []
  const router = new Router(routes)
  register.web(router)
  register.api(router.prefix('/api'))
  const table = new RouteTable(routes)

  const trustProxiesOf = trustProxies(config)
  const checkTrustedHost = checkHost(settings, config)
  const findPublicFile = publicFiles(join(system.root, 'public'))

  const dispatch = async (request: Request, deadline: Deadline): Promise<Response> => {
    const file = await findPublicFile(request)
    if (file) return file

    const { route, params } = table.find(request.method, request.url.pathname)
    setParams(request, params)
    if (Number(request.headers.get('content-length')) > BODY_LIMIT) throw new HttpError(413)
    return withDeadline(system, route, deadline, pipeline(app, route.middlewareList, route.handler))(request)
  }

  const app: App = {
    settings,
    system,
    routes,
    migrations,
    seed,
    async handle(raw, connection = {}) {
      const deadline: Deadline = { controller: new AbortController(), timer: undefined, isAnswered: false }
      const scope = openScope({ app, signal: deadline.controller.signal })
      const request = new Request(raw, scope.signal as AbortSignal)
      scope.request = request
      const globalMiddleware = [trustProxiesOf(connection), addSecurityHeaders, checkTrustedHost]
      const answer = pipeline(app, globalMiddleware, (current) => dispatch(current, deadline))

      const response = closeAfterBody(scope, deadline, await scopes.run(scope, () => answer(request)))
      if (raw.method !== 'HEAD') return response
      deadline.isAnswered = true
      return withoutBody(response)
    },
  }
  return app
}

/** `params` is read-only for applications, and it is known only after the route is matched. */
function setParams(request: { params: Request['params'] }, params: Request['params']): void {
  request.params = params
}

/**
 * Whoever reads a body also decides in which scope its code runs, so each read enters the scope of the request again.
 * The body has a state of its own, because its cleanup can still query after its reader has left.
 */
function closeAfterBody(scope: Scope, deadline: Deadline, response: Response): Response {
  const bodyScope: Scope = { ...scope, state: { isClosed: false } }
  const close = () => {
    scope.state.isClosed = true
    bodyScope.state.isClosed = true
    clearTimeout(deadline.timer)
  }
  if (response.body === null || response.body.locked) {
    close()
    return response
  }

  const reader = response.body.getReader()
  let isCancelled = false
  const cancel = async (reason: unknown) => {
    // First, because `reader.cancel` ends a waiting read, and `pull` would take that for the end of the body.
    isCancelled = true
    scope.state.isClosed = true
    await scopes.run(bodyScope, () => reader.cancel(reason)).finally(close)
  }
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const stop = () => {
          controller.error(scope.signal?.reason)
          cancel(scope.signal?.reason).catch(() => {})
        }
        scope.signal?.addEventListener('abort', stop, { once: true })
      },
      async pull(controller) {
        try {
          const { done, value } = await scopes.run(bodyScope, () => reader.read())
          if (isCancelled) return
          if (!done) return controller.enqueue(value)
          close()
          controller.close()
        } catch (error) {
          if (isCancelled) return
          close()
          controller.error(error)
        }
      },
      cancel,
    },
    { highWaterMark: 0 },
  )
  return new Response(body, response)
}

function withoutBody(response: Response): Response {
  // Nobody waits for this: while a clone of the response is held, it stays pending.
  response.body?.cancel().catch(() => {})
  return new Response(null, response)
}

function publicFiles(folder: string): (request: Request) => Promise<Response | undefined> {
  if (!existsSync(folder)) return async () => undefined

  const files = new Hono().use(serveStatic({ root: folder }))
  return async ({ method, raw }) => {
    if (method !== 'GET' && method !== 'HEAD') return undefined
    const response = await files.fetch(raw)
    return response.status === 404 ? undefined : response
  }
}

function withDeadline(system: System, route: Route, deadline: Deadline, answer: Next): Next {
  if (route.timeLimit === 0) return answer

  return async (request) => {
    const expired = new HttpError(503)
    const { promise: isOver, reject } = Promise.withResolvers<never>()
    deadline.timer = setTimeout(() => {
      // Abort first. `log` is code of the application: a query that it starts must be refused, not cancelled, because
      // a cancelled query ends the transaction around the request.
      deadline.controller.abort(expired)
      if (!deadline.isAnswered) system.log(`${route.method} ${route.path} took longer than ${route.timeLimit} ms.`)
      reject(expired)
    }, route.timeLimit)
    return Promise.race([answer(request), isOver])
  }
}
