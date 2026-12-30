import { Kysely, PostgresDialect, ValueNode } from 'kysely'
import type { InflightQueryAbortStrategy, OperationNodeSource, PostgresPool, RawBuilder } from 'kysely'
import pg from 'pg'
import { parseIntoClientConfig } from 'pg-connection-string'
import type { App } from '../app.ts'
import { CommandError } from '../errors.ts'
import { currentScope, scopes } from '../scope.ts'
import type { Scope } from '../scope.ts'
import type { System } from '../settings.ts'
import { alreadyEnded, Transaction, unlessAborted } from './transaction.ts'
import type { TransactionHandle } from './transaction.ts'

type Row = Record<string, unknown>
export type Statement = RawBuilder<Row>
export type ConnectionOptions = pg.ClientConfig & { database: string }

const CONNECTION_TIMEOUT = 10_000
export const DATABASE_DOES_NOT_EXIST = '3D000'

/** Kysely writes a value that is one of its own expressions into the text. This one always becomes a parameter. */
export function parameter(value: unknown): OperationNodeSource {
  return { toOperationNode: () => ValueNode.create(value) }
}

export class Database {
  readonly #pool: PostgresPool
  readonly #log: System['log']
  readonly #kysely: Kysely<any>
  readonly #abortStrategy: InflightQueryAbortStrategy

  constructor(pool: PostgresPool, log: System['log']) {
    this.#pool = pool
    this.#log = log
    this.#kysely = new Kysely({ dialect: new PostgresDialect({ pool }) })
    // Without a `Client` for a second connection, the cancel would wait for the connection of the statement for ever.
    this.#abortStrategy = pool.Client === undefined ? 'ignore query' : 'cancel query'
  }

  /** `madeIn` is the transaction in which the statement was built, when that can be another one than the current. */
  async run(statement: Statement, madeIn?: Transaction): Promise<Row[]> {
    const scope = currentScope('A query')
    const { transaction, signal } = scope
    assertOpen(scope)
    madeIn?.assertOpen()
    transaction?.assertOpen()

    const runOn = async (connection: Kysely<any>) => {
      const { rows } = await statement.execute(connection, { signal, inflightQueryAbortStrategy: this.#abortStrategy })
      return rows
    }
    if (transaction === undefined) return runOn(this.#kysely)

    const release = await transaction.hold('query', signal)
    try {
      if (transaction.isForTest) return await inSavepoint(transaction.handle, runOn)
      return await runOn(transaction.handle).catch((error) => {
        // With `ignore query`, the statement runs to its end and the transaction stays whole.
        const wasCancelled =
          this.#abortStrategy === 'cancel query' && signal?.aborted === true && error === signal.reason
        if (error instanceof pg.DatabaseError || wasCancelled) transaction.failure ??= error
        throw error
      })
    } finally {
      release()
    }
  }

  async transaction<T>(run: () => Promise<T>): Promise<T> {
    const scope = currentScope('A query')
    const { transaction: outer, signal } = scope
    assertOpen(scope)
    if (outer === undefined) {
      return this.#onConnection(async (handle) => {
        const result = await runInside(scope, new Transaction(handle, undefined, this.#log), run)
        // After every other wait: the deadline can pass, or the request can end, during any of them.
        assertOpen(scope)
        await handle.commit().execute()
        return result
      })
    }

    outer.assertOpen()
    const release = await outer.hold('transaction', signal)
    try {
      return await inSavepoint(outer.handle, async (handle) => {
        const result = await runInside(scope, new Transaction(handle, outer, this.#log), run)
        assertOpen(scope)
        return result
      })
    } finally {
      release()
    }
  }

  /** Always ends with a rollback. */
  async transactionForTest<T>(run: () => Promise<T>): Promise<T> {
    const scope = currentScope('A query')
    assertOpen(scope)
    return this.#onConnection(async (handle) => {
      const result = await runInside(scope, new Transaction(handle, undefined, this.#log, true), run)
      await handle.rollback().execute()
      return result
    })
  }

  /** Resolves when every connection is closed. */
  async close(): Promise<void> {
    await this.#pool.end()
  }

  async #onConnection<T>(run: (handle: TransactionHandle) => Promise<T>): Promise<T> {
    const handle = await this.#kysely.startTransaction().execute()
    try {
      return await run(handle)
    } catch (error) {
      const isOpen = !handle.isCommitted && !handle.isRolledBack
      // The error of a failed rollback would hide the real one.
      if (isOpen) await handle.rollback().execute().catch(() => {})
      throw error
    }
  }
}

/** Resolves when the callback, every query and every nested transaction have ended, and none of them has failed. */
async function runInside<T>(scope: Scope, transaction: Transaction, run: () => Promise<T>): Promise<T> {
  let result: T
  try {
    // The wait for the connection can be longer than the life of the scope.
    assertOpen(scope)
    result = await unlessAborted(scopes.run({ ...scope, transaction }, run), scope.signal)
  } finally {
    await transaction.end()
  }
  if (transaction.failure !== undefined) {
    throw new Error('A query in this transaction failed, so Postgres saves none of its writes.', {
      cause: transaction.failure,
    })
  }
  return result
}

/** The signal comes first: after a deadline the scope is closed too, but no `await` is missing. */
function assertOpen({ signal, state }: Scope): void {
  signal?.throwIfAborted()
  if (state.isClosed) throw alreadyEnded('a request, a command or a test')
}

let savepointCount = 0

async function inSavepoint<T>(outer: TransactionHandle, run: (handle: TransactionHandle) => Promise<T>): Promise<T> {
  const name = `wyvern_${++savepointCount}`
  const handle: TransactionHandle = await outer.savepoint(name).execute()
  try {
    const result = await run(handle)
    await handle.releaseSavepoint(name).execute()
    return result
  } catch (error) {
    // The error of a failed rollback would hide the real one.
    await handle.rollbackToSavepoint(name).execute().catch(() => {})
    throw error
  }
}

/** The types of `pg` leave out `ref`. */
type PooledClient = pg.PoolClient & { ref(): void }

export function openDatabase(options: ConnectionOptions, log: System['log']): Database {
  const pool = new pg.Pool({ ...options, allowExitOnIdle: true })
  const connected = new Set<PooledClient>()
  pool.on('connect', (client) => {
    connected.add(client as PooledClient)
    client.once('end', () => connected.delete(client as PooledClient))
    // The pool listens only to idle connections, and an error without a listener ends the process. The statement or
    // the transaction that uses the connection gets the error too.
    client.on('error', () => {})
  })
  pool.on('error', (error) => log('Postgres closed an idle connection.', error))

  const end = async () => {
    // The pool resolves when it has asked every connection to close.
    await pool.end()
    const closed = [...connected].map((client) => {
      // An idle connection does not keep the process alive, and the process would end before this promise.
      client.ref()
      return new Promise((resolve) => client.once('end', resolve))
    })
    await Promise.all(closed)
  }
  return new Database({ Client: pg.Client, options: pool.options, connect: () => pool.connect(), end }, log)
}

/** Every statement uses this connection. When it is lost, each later statement fails. */
export function databaseOn(client: pg.Client, log: System['log']): Database {
  let lastTurn: Promise<void> = Promise.resolve()
  const connect = async () => {
    const before = lastTurn
    const turn = Promise.withResolvers<void>()
    lastTurn = turn.promise
    await before
    return { query: client.query.bind(client), release: () => turn.resolve() }
  }
  return new Database({ options: {}, connect, end: () => client.end() }, log)
}

const databases = new WeakMap<App, Database>()
let isTestProcess = false

/** From now on, no application in this process reaches its own database by itself. */
export function protectDatabases(): void {
  isTestProcess = true
}

/** Without `DATABASE_URL` there is nothing to protect, and the error must stay the one about the missing setting. */
export function isProtected(app: App): boolean {
  return isTestProcess && app.settings.databaseUrl !== undefined
}

export function databaseOf(app: App): Database {
  if (isProtected(app)) {
    throw new Error(
      'This query ran outside a test, or in another application than the one of the test, ' +
        'so it would reach the real database. Use the client, models and `db` inside a test. ' +
        'A test that needs the real database uses createTest(app, { usesRealDatabase: true }).',
    )
  }
  return realDatabaseOf(app)
}

export function realDatabaseOf(app: App): Database {
  let database = databases.get(app)
  if (database === undefined) {
    database = openDatabase(connectionOptions(app), app.system.log)
    databases.set(app, database)
  }
  return database
}

export async function closeRealDatabase(app: App): Promise<void> {
  const database = databases.get(app)
  // A pool refuses a second `end`, and more than one hook can close the database of an application.
  databases.delete(app)
  await database?.close()
}

export function currentDatabase(): Database {
  const { app, database } = currentScope('A query')
  return database ?? databaseOf(app)
}

export function connectionOptions(app: App): ConnectionOptions {
  const { databaseUrl } = app.settings
  if (databaseUrl === undefined) {
    throw new CommandError('DATABASE_URL is not set. Add it to .env, such as postgres://postgres@127.0.0.1/wyvern')
  }
  // The settings accept only a URL that names a database.
  return parseIntoClientConfig(databaseUrl) as ConnectionOptions
}

/** Opens one connection outside the pool. The caller closes it. */
export async function connect(options: ConnectionOptions): Promise<pg.Client> {
  const client = new pg.Client({ ...options, connectionTimeoutMillis: CONNECTION_TIMEOUT })
  // An error without a listener ends the process, also while the connection is idle.
  client.on('error', () => {})
  try {
    await client.connect()
    const { rows } = await client.query('select current_database() as name')
    if (rows[0].name !== options.database) throw new Error(`Postgres opened "${rows[0].name}" in its place`)
  } catch (error) {
    await client.end()
    throw new CommandError(connectionProblem(options, error))
  }
  return client
}

function connectionProblem({ host, port, database }: ConnectionOptions, error: unknown): string {
  const { code, message } = error as NodeJS.ErrnoException
  if (code === DATABASE_DOES_NOT_EXIST) {
    return `The database "${database}" does not exist. Create it with: create database ${pg.escapeIdentifier(database)}`
  }
  // When a host has several addresses, Node gives an error without a message.
  return `Cannot connect to the database "${database}" on ${host || 'localhost'}:${port ?? 5432}: ${message || code}`
}
