import { sql } from 'kysely'
import pg from 'pg'
import { currentDatabase, parameter } from './connection.ts'

const UNIQUE_VIOLATION = '23505'

export const db = {
  /** Every query in `run`, and in the functions that it calls, joins the transaction. */
  async transaction<T>(run: () => Promise<T>): Promise<T> {
    return currentDatabase().transaction(run)
  },

  /** Gives the rows, with the names of the database. Each value is sent as a parameter and never becomes SQL. */
  async sql<T = Record<string, unknown>>(text: TemplateStringsArray, ...values: unknown[]): Promise<T[]> {
    return (await currentDatabase().run(sql(text, ...values.map(parameter)))) as T[]
  },
}

/** Tells whether a write failed because another row has the same value in a unique index. */
export function isUniqueViolation(error: unknown, index?: string): boolean {
  if (!(error instanceof pg.DatabaseError) || error.code !== UNIQUE_VIOLATION) return false
  return index === undefined || error.constraint === index
}
