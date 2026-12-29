import { AsyncLocalStorage } from 'node:async_hooks'
import type { App } from './app.ts'
import type { Request } from './request.ts'

export interface Scope {
  app: App
  request: Request
}

export const scopes = new AsyncLocalStorage<Scope>()

export function currentScope(helper: string): Scope {
  const scope = scopes.getStore()
  if (scope === undefined) {
    throw new Error(
      `${helper} was called outside a request. Call it in a handler, in a middleware, or in code that they call.`,
    )
  }
  return scope
}

export function request(): Request {
  return currentScope('request()').request
}
