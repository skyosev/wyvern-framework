import { randomBytes } from 'node:crypto'
import { after } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import pg from 'pg'
import type { App } from '../src/app.ts'
import type { CreateOf } from '../src/database/model.ts'
import { schema } from '../src/database/schema.ts'
import { runInScope } from '../src/scope.ts'
import { makeApp } from './helpers.ts'
import type { AppParts, LogEntry } from './helpers.ts'
import { Post } from './types/post.ts'
import { User } from './types/user.ts'

const SERVER = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:55432/wyvern'

/** A new database, and a client that sees it from outside the application. */
export async function ownDatabase(): Promise<{ url: string; client: pg.Client; name: string }> {
  const name = `wyvern_framework_${randomBytes(4).toString('hex')}`
  await queryOnce(SERVER, `create database ${name}`)
  const url = urlOf(name)
  const client = await connected(url)
  after(async () => {
    await client.end()
    await dropDatabases(name)
  })
  return { url, client, name }
}

/** Also drops the test databases that an application made from this one, because their names start with its name. */
export async function dropDatabases(start: string): Promise<void> {
  const databases = await queryOnce(SERVER, 'select datname from pg_database where starts_with(datname, $1)', [start])
  for (const { datname } of databases) {
    await queryOnce(SERVER, `drop database ${pg.escapeIdentifier(datname)} with (force)`)
  }
}

export function urlOf(database: string): string {
  const url = new URL(SERVER)
  url.pathname = encodeURIComponent(database)
  return url.href
}

export async function queryOnce(url: string, statement: string, values: unknown[] = []): Promise<any[]> {
  const client = await connected(url)
  try {
    return (await client.query(statement, values)).rows
  } finally {
    await client.end()
  }
}

async function connected(url: string): Promise<pg.Client> {
  const client = new pg.Client(url)
  try {
    await client.connect()
  } catch (error) {
    throw new Error('The tests cannot reach Postgres. Run: docker compose up -d --wait', { cause: error })
  }
  return client
}

export function databaseApp(url: string, parts: AppParts = {}): { app: App; logs: LogEntry[] } {
  return makeApp({ ...parts, env: { ...parts.env, DATABASE_URL: url } })
}

export function inCommand<T>(app: App, run: () => Promise<T>): Promise<T> {
  return runInScope({ app }, run)
}

/** No column has a foreign key, so that a test can make a row whose parent does not exist. */
export async function createTables(): Promise<void> {
  await schema.create('users', (table) => {
    table.id()
    table.string('name')
    table.string('email').unique()
    table.string('password').nullable()
    table.timestamps()
  })
  await schema.create('posts', (table) => {
    table.id()
    table.bigint('user_id').index()
    table.bigint('editor_id').nullable()
    table.string('title').unique()
    table.text('body')
    table.integer('votes').default(0)
    table.boolean('is_pinned').default(false)
    table.decimal('price', 20, 4).nullable()
    table.json('meta').nullable()
    table.timestamp('published_at').nullable()
    table.timestamps()
  })
  await schema.create('comments', (table) => {
    table.id()
    table.bigint('post_id')
    table.bigint('parent_id').nullable()
    table.text('body')
  })
}

let added = 0

export function addUser(values: Partial<CreateOf<User>> = {}): Promise<User> {
  const n = ++added
  return User.create({ name: `User ${n}`, email: `user${n}@example.com`, ...values })
}

export function addPost(values: Partial<CreateOf<Post>> = {}): Promise<Post> {
  return Post.create({ userId: 1, title: `Post ${++added}`, body: 'Text', ...values })
}

export async function runningSleeps(client: pg.Client): Promise<number> {
  const { rows } = await client.query(`
    select count(*)::int as count from pg_stat_activity
    where datname = current_database() and state = 'active' and pid <> pg_backend_pid() and query like '%pg_sleep%'
  `)
  return rows[0].count
}

/** Returns when `count` connections run a statement that matches, and wait for a lock. */
export async function untilWaiting(client: pg.Client, statement: RegExp, count = 1): Promise<void> {
  while (true) {
    // Inside a transaction, Postgres otherwise shows the activity of the first look again.
    await client.query('select pg_stat_clear_snapshot()')
    const { rows } = await client.query(`
      select query from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
    `)
    if (rows.filter(({ query }) => statement.test(query)).length >= count) return
    await wait(5)
  }
}

/** The list grows with each statement that any connection of this process sends. */
export function recordStatements(t: TestContext): string[] {
  const statements: string[] = []
  watchStatements(t, (text) => statements.push(text))
  return statements
}

/** Calls `onStatement` before each statement that any connection of this process sends, until it is restored. */
export function watchStatements(t: TestContext, onStatement: (text: string, values?: unknown[]) => void) {
  const original = pg.Client.prototype.query as (...args: unknown[]) => unknown
  const { mock } = t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: unknown[]) {
    const [statement, values] = args as [string | { text: string; values?: unknown[] }, unknown[]?]
    if (typeof statement === 'string') onStatement(statement, values)
    else onStatement(statement.text, statement.values)
    return original.apply(this, args)
  })
  return mock
}

/** Keeps the answer to the first statement that contains `part` from its caller, until `release` is called. */
export function holdAnswer(t: TestContext, part: string): { isAnswered: Promise<void>; release: () => void } {
  const original = pg.Client.prototype.query as (...args: unknown[]) => unknown
  const answered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  let isHeld = false
  t.mock.method(pg.Client.prototype, 'query', async function (this: pg.Client, ...args: unknown[]) {
    const answer = await original.apply(this, args)
    if (!isHeld && typeof args[0] === 'string' && args[0].includes(part)) {
      isHeld = true
      answered.resolve()
      await released.promise
    }
    return answer
  })
  t.after(() => released.resolve())
  return { isAnswered: answered.promise, release: released.resolve }
}
