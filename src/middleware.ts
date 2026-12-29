import { BlockList, isIP } from 'node:net'
import type { App, AppConfig, Connection } from './app.ts'
import { HttpError, renderError } from './errors.ts'
import type { Request } from './request.ts'
import type { Handler } from './routing.ts'
import type { Settings } from './settings.ts'

export type Next = (request: Request) => Promise<Response>
export type Middleware = (request: Request, next: Next) => Response | Promise<Response>

/** Every layer turns its own errors into a response, so that the middleware around it can see and change it. */
export function pipeline(app: App, list: readonly Middleware[], handler: Handler): Next {
  const guarded = (layer: Handler): Next => async (request) => {
    try {
      const response: unknown = await layer(request)
      const isUsable = response instanceof Response && response.type !== 'error'
      if (!isUsable) {
        throw new TypeError('A handler or a middleware must return a Response, and not Response.error(). Is a `return` missing?')
      }
      return response
    } catch (error) {
      return renderError(error, request, app)
    }
  }
  return list.reduceRight<Next>(
    (next, middleware) => guarded((request) => middleware(request, next)),
    guarded(handler),
  )
}

/** Uses the `X-Forwarded-*` headers of a listed proxy, and removes those of any other sender. */
export function trustProxies(config: AppConfig): (connection: Connection) => Middleware {
  const proxies = new BlockList()
  for (const entry of config.trustedProxies) addProxy(proxies, entry)

  return ({ remoteAddress }) => (request, next) => {
    if (isListed(proxies, remoteAddress)) {
      useForwardedAddress(request)
    } else {
      for (const name of [...request.headers.keys()]) {
        if (name.startsWith('x-forwarded-')) request.headers.delete(name)
      }
    }
    return next(request)
  }
}

function addProxy(proxies: BlockList, entry: string): void {
  const [, address = '', prefix] = /^([^/]+)(?:\/(\d+))?$/.exec(entry) ?? []
  const version = isIP(address)
  const longestPrefix = version === 4 ? 32 : 128
  if (version === 0 || Number(prefix ?? 0) > longestPrefix) {
    throw new Error(`trustedProxies has "${entry}", which is not an IP address or a range such as 10.0.0.0/8.`)
  }
  const family = version === 4 ? 'ipv4' : 'ipv6'
  if (prefix === undefined) proxies.addAddress(address, family)
  else proxies.addSubnet(address, Number(prefix), family)
}

function isListed(proxies: BlockList, remoteAddress = ''): boolean {
  const version = isIP(remoteAddress)
  return version !== 0 && proxies.check(remoteAddress, version === 4 ? 'ipv4' : 'ipv6')
}

function useForwardedAddress({ headers, url }: Request): void {
  const firstValue = (name: string) => headers.get(name)?.split(',')[0]?.trim() ?? ''

  const protocol = firstValue('x-forwarded-proto').toLowerCase()
  if (protocol === 'http' || protocol === 'https') url.protocol = protocol

  const host = firstValue('x-forwarded-host')
  if (parseHost(host) !== null) {
    // A host without a port would keep the port of the request.
    url.port = ''
    url.host = host
  }
}

/** Gives `null` for text that is more or less than a host, because a URL would use only a part of it. */
function parseHost(host: string): URL | null {
  return /^\.|[/\\?#@*\s]/.test(host) ? null : URL.parse(`http://${host}`)
}

const SECURITY_HEADERS = { 'x-frame-options': 'SAMEORIGIN', 'x-content-type-options': 'nosniff' }

export const addSecurityHeaders: Middleware = async (request, next) => {
  const response = await next(request)
  try {
    return withSecurityHeaders(response)
  } catch {
    // The headers of a native redirect and of an answer of fetch are locked.
    return withSecurityHeaders(new Response(response.body, response))
  }
}

function withSecurityHeaders(response: Response): Response {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!response.headers.has(name)) response.headers.set(name, value)
  }
  return response
}

export function checkHost(settings: Settings, config: AppConfig): Middleware {
  const appHost = settings.appUrl.hostname
  const exact = new Set([appHost])
  const suffixes = [`.${appHost}`]
  for (const entry of config.trustedHosts) {
    const isWildcard = entry.startsWith('*.')
    // The name as a URL writes it, in lower case and with other letters encoded.
    const hostname = parseHost(isWildcard ? entry.slice('*.'.length) : entry)?.hostname
    if (hostname === undefined) {
      throw new Error(`trustedHosts has "${entry}", which is not a host name such as example.org or *.example.org.`)
    }
    if (isWildcard) suffixes.push(`.${hostname}`)
    else exact.add(hostname)
  }

  return (request, next) => {
    const { hostname } = request.url
    const isTrusted = exact.has(hostname) || suffixes.some((suffix) => hostname.endsWith(suffix))
    if (settings.appEnv === 'production' && !isTrusted) throw new HttpError(400)
    return next(request)
  }
}
