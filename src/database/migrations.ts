import { setTimeout as wait } from 'node:timers/promises'
import type pg from 'pg'
import type { App } from '../app.ts'
import { CommandError } from '../errors.ts'
import { runInScope } from '../scope.ts'
import { connect, databaseOn } from './connection.ts'
import type { ConnectionOptions, Database } from './connection.ts'
import { db } from './db.ts'

const MIGRATION_LOCK = 7412
const LOCK_RETRY = 100

export interface Migration {
  name: string
  run: () => Promise<unknown>
  /** `false` for statements that Postgres refuses in a transaction. Such a migration can run again after a failure. */
  transaction?: boolean
}

/** Runs the migrations of the application that the database has no record of, in the order of the list. */
export async function runMigrations(
  app: App,
  options: ConnectionOptions,
  report: (line: string) => void,
): Promise<void> {
  assertUniqueNames(app.migrations)
  // One connection for the lock and the migrations: when it is lost, nothing can go on without the lock.
  const client = await connect(options)
  try {
    await takeLock(client, report)
    await client.query(`create table if not exists migrations (
      name text primary key,
      ran_at timestamptz(3) not null default current_timestamp
    )`)
    const { rows } = await client.query<{ name: string }>('select name from migrations')
    const recorded = new Set(rows.map(({ name }) => name))
    const pending = app.migrations.filter(({ name }) => !recorded.has(name))

    const database = databaseOn(client, app.system.log)
    for (const migration of pending) {
      await apply(migration, app, database)
      report(`Migrated ${migration.name}`)
    }
    if (pending.length === 0) report('Nothing to migrate.')
  } finally {
    await client.end()
  }
}

function assertUniqueNames(migrations: readonly Migration[]): void {
  const names = new Set<string>()
  for (const { name } of migrations) {
    if (names.has(name)) throw new CommandError(`Two migrations have the name "${name}".`)
    names.add(name)
  }
}

/** Never waits inside a statement: `create index concurrently` of the holder would wait for that statement to end. */
async function takeLock(client: pg.Client, report: (line: string) => void): Promise<void> {
  let isWaiting = false
  while (!(await client.query('select pg_try_advisory_lock($1) as taken', [MIGRATION_LOCK])).rows[0].taken) {
    if (!isWaiting) report('Waiting for another migration to end.')
    isWaiting = true
    await wait(LOCK_RETRY)
  }
}

async function apply({ name, run, transaction = true }: Migration, app: App, database: Database): Promise<void> {
  const runAndRecord = async () => {
    await run()
    await db.sql`insert into migrations (name) values (${name})`
  }
  try {
    await runInScope({ app, database }, () => (transaction ? db.transaction(runAndRecord) : runAndRecord()))
  } catch (error) {
    throw new Error(`The migration "${name}" failed.`, { cause: error })
  }
}
