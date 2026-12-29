import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { HttpError } from './errors.ts'
import { addSecurityHeaders, checkHost, pipeline, trustProxies } from './middleware.ts'
import type { Next } from './middleware.ts'
import { BODY_LIMIT, Request } from './request.ts'
import { Router, RouteTable } from './routing.ts'
import type { Route } from './routing.ts'
import { scopes } from './scope.ts'
import { readSettings } from './settings.ts'
import type { Settings, System } from './settings.ts'

export interface AppConfig {
  trustedProxies: string[]
  trustedHosts: string[]
}

export interface AppOptions {
  config: AppConfig
  routes: { web: (route: Router) => void; api: (route: Router) => void }
}

export interface Connection {
  remoteAddress?: string | undefined
}

export interface App {
  readonly settings: Settings
  readonly system: System
  readonly routes: readonly Route[]
  handle(raw: globalThis.Request, connection?: Connection): Promise<Response>
}

export function createApp({ config, routes: register }: AppOptions, replaced: Partial<System> = {}): App {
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

  const dispatch = async (request: Request, controller: AbortController): Promise<Response> => {
    const file = await findPublicFile(request)
    if (file) return file

    const { route, params } = table.find(request.method, request.url.pathname)
    setParams(request, params)
    if (Number(request.headers.get('content-length')) > BODY_LIMIT) throw new HttpError(413)
    return withDeadline(system, route, controller, pipeline(app, route.middlewareList, route.handler))(request)
  }

  const app: App = {
    settings,
    system,
    routes,
    async handle(raw, connection = {}) {
      const controller = new AbortController()
      const request = new Request(raw, controller.signal)
      const globalMiddleware = [trustProxiesOf(connection), addSecurityHeaders, checkTrustedHost]
      const answer = pipeline(app, globalMiddleware, (current) => dispatch(current, controller))

      const response = await scopes.run({ app, request }, () => answer(request))
      return raw.method === 'HEAD' ? withoutBody(response) : response
    },
  }
  return app
}

/** `params` is read-only for applications, and it is known only after the route is matched. */
function setParams(request: { params: Request['params'] }, params: Request['params']): void {
  request.params = params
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

function withDeadline(system: System, route: Route, controller: AbortController, answer: Next): Next {
  if (route.timeLimit === 0) return answer

  return async (request) => {
    const expired = new HttpError(503)
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        system.log(`${route.method} ${route.path} took longer than ${route.timeLimit} ms.`)
        controller.abort(expired)
        reject(expired)
      }, route.timeLimit)
    })
    try {
      return await Promise.race([answer(request), deadline])
    } finally {
      clearTimeout(timer)
    }
  }
}
