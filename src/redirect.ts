import { encodePath, parameterNames } from './routing.ts'
import { currentScope } from './scope.ts'

type RouteValues = { readonly id: number } | Record<string, string | number>

/** Redirects to a named route. A model fills the only parameter of the route with its id. */
export function redirect(name: string, params: RouteValues = {}): Response {
  const route = currentScope('redirect()').app.routes.find((candidate) => candidate.routeName === name)
  if (route === undefined) throw new Error(`No route has the name "${name}".`)

  const values = valuesFor(name, parameterNames(route.path), params)
  const path = encodePath(route.path)
    .split('/')
    .map((segment) => (segment.startsWith(':') ? takeSegment(name, segment.slice(1), values) : segment))
    .join('/')
  const query = new URLSearchParams([...values].map(([key, value]) => [key, String(value)])).toString()

  return new Response(null, { status: 303, headers: { location: query === '' ? path : `${path}?${query}` } })
}

/**
 * Only the id of a model is used. A hidden column, such as a password, is a normal property on the server, and it
 * must not reach the query string.
 */
function valuesFor(route: string, names: string[], params: RouteValues): Map<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(params)
  const isInstance = prototype !== Object.prototype && prototype !== null
  const [onlyName] = names.length === 1 ? names : []
  const hasId = typeof params.id === 'number'

  if (isInstance && (onlyName === undefined || !hasId)) {
    throw new Error(`redirect("${route}") got a model. That needs a number "id" and a route with exactly one parameter.`)
  }
  const isModel = isInstance || (onlyName !== undefined && hasId && !Object.hasOwn(params, onlyName))
  if (isModel && onlyName !== undefined) return new Map([[onlyName, params.id]])
  return new Map(Object.entries(params))
}

/** Removes the value from the map, so that what is left becomes the query string. */
function takeSegment(route: string, name: string, values: Map<string, unknown>): string {
  const value = values.get(name)
  if (value === undefined) throw new Error(`The route "${route}" needs a value for ":${name}".`)
  // A browser removes such a segment from the path and then asks for another page.
  if (/^\.{0,2}$/.test(String(value))) {
    throw new Error(`The route "${route}" cannot have the value "${value}" for ":${name}".`)
  }
  values.delete(name)
  return encodeURIComponent(String(value))
}
