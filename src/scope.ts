import { AsyncLocalStorage } from 'node:async_hooks'
import type { App } from './app.ts'
import type { Database } from './database/connection.ts'
import type { Transaction } from './database/transaction.ts'
import type { Request } from './request.ts'

/** The values that belong to the current request, command or test. */
export interface Scope {
  app: App
  request?: Request | undefined
  /** Aborted when the time of the scope is over. */
  signal?: AbortSignal | undefined
  transaction?: Transaction | undefined
  /** When it is not set, the scope uses the database of its application. */
  database?: Database | undefined
  /** An object, so that every copy of the scope learns that it has closed. */
  readonly state: { isClosed: boolean }
}

export const scopes = new AsyncLocalStorage<Scope>()

/** Inside another scope of the same application, the new one joins its transaction, its database and its deadline. */
export function openScope(values: Omit<Scope, 'state'> & { signal: AbortSignal }): Scope & { signal: AbortSignal }
export function openScope(values: Omit<Scope, 'state'>): Scope
export function openScope(values: Omit<Scope, 'state'>): Scope {
  const state = { isClosed: false }
  const outer = scopes.getStore()
  if (outer === undefined || outer.app !== values.app) return { ...values, state }

  const signals = [outer.signal, values.signal].filter((signal) => signal !== undefined)
  return {
    // A transaction belongs to a connection of its own database.
    transaction: values.database === undefined ? outer.transaction : undefined,
    database: outer.database,
    ...values,
    signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    state,
  }
}

export async function runInScope<T>(values: Omit<Scope, 'state'>, run: () => Promise<T>): Promise<T> {
  const scope = openScope(values)
  try {
    return await scopes.run(scope, run)
  } finally {
    scope.state.isClosed = true
  }
}

export function currentScope(helper: string): Scope {
  const scope = scopes.getStore()
  if (scope === undefined) throw calledOutside(helper)
  return scope
}

export function request(): Request {
  const helper = 'request()'
  const { request } = currentScope(helper)
  if (request === undefined) throw calledOutside(helper)
  return request
}

function calledOutside(helper: string): Error {
  return new Error(`${helper} was called outside a request, a command and a test.`)
}
