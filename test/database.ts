import { randomBytes } from 'node:crypto'
import { after } from 'node:test'
import type { TestContext } from 'node:test'
import pg from 'pg'
import type { App } from '../src/app.ts'
import type { CreateOf } from '../src/database/model.ts'
import { schema } from '../src/database/schema.ts'
import { runInScope } from '../src/scope.ts'
import { makeApp } from './helpers.ts'
import type { AppParts, LogEntry } from './helpers.ts'
import { Post } from './types/post.ts'
import { User } from './types/user.ts'

const SERVER = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:55432/laravel'

/** A new database, and a client that sees it from outside the application. */
export async function ownDatabase(): Promise<{ url: string; client: pg.Client }> {
  const name = `laravel_framework_${randomBytes(4).toString('hex')}`
  await onServer(`create database ${name}`)
  const url = new URL(SERVER)
  url.pathname = name
  const client = await connected(url.href)
  after(async () => {
    await client.end()
    await onServer(`drop database ${name} with (force)`)
  })
  return { url: url.href, client }
}

async function onServer(statement: string): Promise<void> {
  const client = await connected(SERVER)
  await client.query(statement)
  await client.end()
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

/** The list grows with each statement that any connection of this process sends. */
export function recordStatements(t: TestContext): string[] {
  const statements: string[] = []
  const original = pg.Client.prototype.query as (...args: unknown[]) => unknown
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: unknown[]) {
    const [statement] = args as [string | { text: string }]
    statements.push(typeof statement === 'string' ? statement : statement.text)
    return original.apply(this, args)
  })
  return statements
}
