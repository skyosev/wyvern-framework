import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import pg from 'pg'
import { connectionOptions } from '../src/database/connection.ts'
import { db } from '../src/database/db.ts'
import { runMigrations } from '../src/database/migrations.ts'
import type { Migration } from '../src/database/migrations.ts'
import { schema } from '../src/database/schema.ts'
import { databaseApp, ownDatabase } from './database.ts'
import { errorOf, eventually, runNode, temporaryFolder } from './helpers.ts'

const FIXTURE = join(import.meta.dirname, 'fixtures/migrate.ts')
const NAMES = ['create_users', 'create_posts', 'index_posts']
const WAITING = 'Waiting for another migration to end.'
const STACK_LINE = /^\s+at /m

function migrateInProcess(url: string | undefined, onOutput?: (text: string) => void) {
  return runNode(temporaryFolder(), [FIXTURE, 'migrate'], { DATABASE_URL: url }, onOutput)
}

async function migrate(url: string, migrations: Migration[]): Promise<string[]> {
  const lines: string[] = []
  const { app } = databaseApp(url, { migrations })
  await runMigrations(app, connectionOptions(app), (line) => lines.push(line))
  return lines
}

async function recorded(client: pg.Client): Promise<{ name: string; ran_at: Date }[]> {
  const { rows } = await client.query('select name, ran_at from migrations order by ran_at')
  return rows
}

async function recordedNames(client: pg.Client): Promise<string[]> {
  return (await recorded(client)).map(({ name }) => name)
}

async function tableExists(client: pg.Client, name: string): Promise<boolean> {
  const { rows } = await client.query('select to_regclass($1) is not null as exists', [name])
  return rows[0].exists
}

/** `undefined` when there is no index of this name. */
async function isValidIndex(client: pg.Client, name: string): Promise<boolean | undefined> {
  const { rows } = await client.query('select indisvalid from pg_index where indexrelid = to_regclass($1)', [name])
  return rows[0]?.indisvalid
}

const tableMigration = (table: string): Migration => ({
  name: `create_${table}`,
  run: () => schema.create(table, (columns) => columns.id()),
})

test('creates the tables', async () => {
  const { url, client } = await ownDatabase()

  const { status, stdout, stderr } = await migrateInProcess(url)

  assert.equal(status, 0, stderr)
  assert.equal(stdout, NAMES.map((name) => `Migrated ${name}\n`).join(''))
  assert.ok(await tableExists(client, 'users'))
  assert.ok(await tableExists(client, 'posts'))
  const { rows } = await client.query("select indexdef from pg_indexes where indexname = 'posts_title_unique'")
  assert.match(rows[0]?.indexdef ?? '', /^CREATE UNIQUE INDEX /)
})

test('changes nothing the second time', async () => {
  const { url, client } = await ownDatabase()
  await migrateInProcess(url)
  const before = await recorded(client)

  const { status, stdout, stderr } = await migrateInProcess(url)

  assert.equal(status, 0, stderr)
  assert.equal(stdout, 'Nothing to migrate.\n')
  assert.deepEqual(before.map(({ name }) => name), NAMES)
  assert.deepEqual(await recorded(client), before)
})

test('applies each migration once when two processes start together', async () => {
  const { url, client } = await ownDatabase()

  // The lock of `migrate`, held until both processes wait for it. Else one can end before the other starts.
  await client.query('select pg_advisory_lock(7412)')
  const outputs = ['', '']
  const runs = Promise.all(outputs.map((_, i) => migrateInProcess(url, (text) => (outputs[i] += text))))
  await eventually(() => outputs.every((output) => output.includes(`${WAITING}\n`)), 5000)
  await client.query('select pg_advisory_unlock(7412)')

  for (const { status, stdout, stderr } of await runs) {
    assert.equal(status, 0, stderr)
    assert.equal(stdout.split(WAITING).length - 1, 1, stdout)
  }
  assert.deepEqual(await recordedNames(client), NAMES)
  assert.equal(await isValidIndex(client, 'posts_body'), true)
})

test('says once that it waits for another migration', async () => {
  const { url, client } = await ownDatabase()
  await client.query('select pg_advisory_lock(7412)')
  const lines: string[] = []
  const { app } = databaseApp(url, { migrations: [{ name: 'nothing', run: async () => {} }] })

  const run = runMigrations(app, connectionOptions(app), (line) => lines.push(line))
  await eventually(() => lines.length > 0, 5000)
  // Long enough for several more attempts to take the lock.
  await wait(350)
  assert.deepEqual(lines, [WAITING])
  await client.query('select pg_advisory_unlock(7412)')
  await run

  assert.deepEqual(lines, [WAITING, 'Migrated nothing'])
})

test('rolls back a migration that fails', async () => {
  const { url, client } = await ownDatabase()
  const failure = new Error('broken')
  const second: Migration = {
    name: 'create_second',
    run: async () => {
      await db.sql`create table second ()`
      throw failure
    },
  }
  const list = (middle: Migration) => [tableMigration('first'), middle, tableMigration('third')]

  const error = await errorOf(migrate(url, list(second)))

  assert.equal(error.message, 'The migration "create_second" failed.')
  assert.equal(error.cause, failure)
  assert.deepEqual(await recordedNames(client), ['create_first'])
  assert.equal(await tableExists(client, 'second'), false)
  assert.equal(await tableExists(client, 'third'), false)

  const lines = await migrate(url, list(tableMigration('second')))

  assert.deepEqual(lines, ['Migrated create_second', 'Migrated create_third'])
  assert.ok(await tableExists(client, 'second'))
})

test('stops when its connection is lost', async () => {
  const { url, client } = await ownDatabase()
  const reached = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const twoTables: Migration = {
    name: 'two_tables',
    transaction: false,
    run: async () => {
      await db.sql`create table a ()`
      reached.resolve()
      await released.promise
      await db.sql`create table b ()`
    },
  }

  const error = errorOf(migrate(url, [twoTables]))
  await reached.promise
  // `pg_locks` also shows the locks of other databases, where other tests migrate.
  const { rows } = await client.query(`
    select pg_terminate_backend(pid, 5000) as ended from pg_locks
    where locktype = 'advisory' and objid = 7412
      and database = (select oid from pg_database where datname = current_database())
  `)
  released.resolve()

  assert.deepEqual(rows, [{ ended: true }])
  assert.equal((await error).message, 'The migration "two_tables" failed.')
  assert.equal(await tableExists(client, 'b'), false)
  assert.deepEqual(await recordedNames(client), [])

  const run = async () => {
    await db.sql`drop table a`
    await twoTables.run()
  }
  await migrate(url, [{ ...twoTables, run }])

  assert.ok(await tableExists(client, 'b'))
  assert.deepEqual(await recordedNames(client), ['two_tables'])
})

const indexOfPosts: Migration = {
  name: 'index_posts',
  transaction: false,
  run: async () => {
    await db.sql`drop index concurrently if exists posts_title`
    await db.sql`create unique index concurrently posts_title on posts (title)`
  },
}

test('repairs a failed concurrent build', async () => {
  const { url, client } = await ownDatabase()
  await client.query("create table posts (title text); insert into posts values ('a'), ('a')")

  await errorOf(migrate(url, [indexOfPosts]))

  assert.equal(await isValidIndex(client, 'posts_title'), false)
  assert.deepEqual(await recordedNames(client), [])

  await client.query('delete from posts where ctid = (select min(ctid) from posts)')
  await migrate(url, [indexOfPosts])

  assert.equal(await isValidIndex(client, 'posts_title'), true)
  assert.deepEqual(await recordedNames(client), ['index_posts'])
})

test('runs a migration again after an interruption before its record', async (t) => {
  const { url, client } = await ownDatabase()
  await client.query('create table posts (title text)')
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown
  let isInterrupted = false
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: unknown[]) {
    const [statement, values] = args
    if (!isInterrupted && String(statement).startsWith('insert into migrations')) {
      assert.deepEqual(values, ['index_posts'])
      isInterrupted = true
      return Promise.reject(new Error('interrupted'))
    }
    return query.apply(this, args)
  })

  await errorOf(migrate(url, [indexOfPosts]))

  assert.ok(isInterrupted)
  assert.equal(await isValidIndex(client, 'posts_title'), true)
  assert.deepEqual(await recordedNames(client), [])

  await migrate(url, [indexOfPosts])

  assert.equal(await isValidIndex(client, 'posts_title'), true)
  assert.deepEqual(await recordedNames(client), ['index_posts'])
})

test('refuses two migrations with one name', async () => {
  const { url, client } = await ownDatabase()

  const error = await errorOf(migrate(url, [tableMigration('a'), tableMigration('b'), tableMigration('a')]))

  assert.match(error.message, /"create_a"/)
  assert.equal(await tableExists(client, 'a'), false)
  assert.equal(await tableExists(client, 'migrations'), false)
})

test('names the statement for a missing database', async () => {
  const { url } = await ownDatabase()

  const { status, stderr } = await migrateInProcess(`${url}_missing`)

  assert.equal(status, 1)
  assert.ok(stderr.includes(`create database "${new URL(url).pathname.slice(1)}_missing"`), stderr)
  assert.doesNotMatch(stderr, STACK_LINE)
})

test('says why it cannot connect', async () => {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')

  const { status, stderr } = await migrateInProcess(`postgres://postgres:hunter2@127.0.0.1:${port}/wyvern`)

  assert.equal(status, 1)
  assert.match(stderr, /ECONNREFUSED/)
  assert.match(stderr, /127\.0\.0\.1/)
  assert.doesNotMatch(stderr, /hunter2/)
  assert.doesNotMatch(stderr, STACK_LINE)
})

test('needs DATABASE_URL to migrate', async () => {
  const { status, stderr } = await migrateInProcess(undefined)

  assert.equal(status, 1)
  assert.match(stderr, /DATABASE_URL/)
  assert.doesNotMatch(stderr, STACK_LINE)
})
