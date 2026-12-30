import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import pg from 'pg'
import type { App } from '../app.ts'
import { CommandError } from '../errors.ts'
import { connect, connectionOptions, DATABASE_DOES_NOT_EXIST, openDatabase } from './connection.ts'
import type { ConnectionOptions, Database } from './connection.ts'
import { runMigrations } from './migrations.ts'

const TEST_DATABASE_LOCK = 7410
/** Postgres cuts off a name after 63 bytes, and a test database adds `_test_` and 8 characters. */
const LONGEST_NAME = 49
const LIFE_OF_TEMPLATE = 24 * 60 * 60 * 1000
const DATABASE_IS_IN_USE = '55006'

const { escapeIdentifier, escapeLiteral } = pg

type Kind = 'template' | 'database'

/** Makes the database that every test file copies, with the tables of the migrations. */
export async function prepareTestDatabases(app: App): Promise<void> {
  const options = connectionOptions(app)
  const template = templateName(app, options)
  await underLock(options, async (client) => {
    await dropUnused(client, (comment) => isCopy(comment, options) || isOldTemplate(comment, options))
    await makeDatabase(client, 'template1', commentStart('template', options), async (fresh) => {
      await runMigrations(app, { ...options, database: fresh }, () => {})
      await dropTemplate(client, template, options)
      return template
    })
  })
}

/** Gives a new copy of the template. No other test file uses it or drops it before `close`. */
export async function takeTestDatabase(app: App): Promise<{ database: Database; close(): Promise<void> }> {
  const options = connectionOptions(app)
  const template = templateName(app, options)
  const { copy, holder } = await underLock(options, async (client) => {
    // An old template stays: a test file that runs alone, without npm test, still needs it.
    await dropUnused(client, (comment) => isCopy(comment, options))
    const nameOfCopy = async (fresh: string) => {
      // Postgres does not give this number again, so a file that lost its connections cannot reach a later copy.
      const { rows } = await client.query('select oid from pg_database where datname = $1', [fresh])
      return testName(options, rows[0].oid.toString(16).padStart(8, '0'))
    }
    const name = await makeDatabase(client, template, commentStart('database', options), nameOfCopy).catch((error) => {
      throw error.code === DATABASE_DOES_NOT_EXIST ? missingTemplate(app) : error
    })
    const copy = { ...options, database: name }
    // Marks the copy as used, also while the pool has no connection.
    return { copy, holder: await connect(copy) }
  })

  const database = openDatabase(copy, app.system.log)
  const close = async () => {
    await database.close()
    await holder.end()
  }
  return { database, close }
}

async function underLock<T>(options: ConnectionOptions, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(options)
  try {
    await client.query('select pg_advisory_lock($1)', [TEST_DATABASE_LOCK])
    return await run(client)
  } finally {
    // Postgres gives up the lock with the connection.
    await client.end()
  }
}

/** Names the list and the files, so that two checkouts with other migrations do not share a template. */
function templateName(app: App, options: ConnectionOptions): string {
  if (Buffer.byteLength(options.database) > LONGEST_NAME) {
    throw new CommandError(
      `The database name "${options.database}" is too long for test databases. Use at most ${LONGEST_NAME} bytes.`,
    )
  }
  const hash = createHash('sha256')
  const add = (part: string | Buffer) => hash.update(part).update('\0')
  for (const { name } of app.migrations) add(name)

  const folder = join(app.system.root, 'database/migrations')
  const entries = existsSync(folder) ? readdirSync(folder).sort() : []
  for (const name of entries) {
    const path = join(folder, name)
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue
    add(name)
    add(readFileSync(path))
  }
  return testName(options, hash.digest('hex').slice(0, 8))
}

function testName({ database }: ConnectionOptions, end: string): string {
  return `${database}_test_${end}`
}

/** Only a database whose comment starts with this text belongs to the application. The date follows it. */
function commentStart(kind: Kind, { database }: ConnectionOptions): string {
  return `Test ${kind} of "${database}", made by npm test. It may be dropped at any time. `
}

/**
 * The database has another name until it is complete and has its comment, so an interruption never leaves the final
 * name without a comment. Postgres refuses the final name when it is taken, so this never replaces a database.
 */
async function makeDatabase(
  client: pg.Client,
  source: string,
  comment: string,
  complete: (fresh: string) => Promise<string>,
): Promise<string> {
  const fresh = `wyvern_test_new_${randomBytes(8).toString('hex')}`
  await client.query(`create database ${escapeIdentifier(fresh)} template ${escapeIdentifier(source)}`)
  try {
    const dated = escapeLiteral(comment + new Date().toISOString())
    await client.query(`comment on database ${escapeIdentifier(fresh)} is ${dated}`)
    const name = await complete(fresh)
    await client.query(`alter database ${escapeIdentifier(fresh)} rename to ${escapeIdentifier(name)}`)
    return name
  } catch (error) {
    // The error of a failed drop would hide the real one.
    await client.query(`drop database ${escapeIdentifier(fresh)} with (force)`).catch(() => {})
    throw error
  }
}

async function dropTemplate(client: pg.Client, name: string, options: ConnectionOptions): Promise<void> {
  const existing = (await listDatabases(client)).find((database) => database.name === name)
  if (existing === undefined) return
  if (!existing.comment.startsWith(commentStart('template', options))) {
    throw new CommandError(`The database "${name}" exists and was not made by npm test. Rename or drop it yourself.`)
  }
  await client.query(`drop database ${escapeIdentifier(name)} with (force)`)
}

function isCopy(comment: string, options: ConnectionOptions): boolean {
  return comment.startsWith(commentStart('database', options))
}

function isOldTemplate(comment: string, options: ConnectionOptions): boolean {
  const template = commentStart('template', options)
  return comment.startsWith(template) && Date.now() - Date.parse(comment.slice(template.length)) > LIFE_OF_TEMPLATE
}

/** Drops the databases that nobody is connected to and that `mayDrop` picks by their comment. */
async function dropUnused(client: pg.Client, mayDrop: (comment: string) => boolean): Promise<void> {
  for (const { name, comment, isUsed } of await listDatabases(client)) {
    if (isUsed || !mayDrop(comment)) continue
    try {
      await client.query(`drop database ${escapeIdentifier(name)}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== DATABASE_IS_IN_USE) throw error
    }
  }
}

async function listDatabases(client: pg.Client): Promise<{ name: string; comment: string; isUsed: boolean }[]> {
  const { rows } = await client.query(`
    select datname as name, coalesce(shobj_description(oid, 'pg_database'), '') as comment,
      exists (select from pg_stat_activity where datid = pg_database.oid) as "isUsed"
    from pg_database
  `)
  return rows
}

function missingTemplate({ system }: App): CommandError {
  // Node gives no file when it runs all of them in one process.
  const file = process.argv[1]
  const command = file === undefined ? 'npm test' : `npm test -- ${relative(system.root, file)}`
  return new CommandError(`The test databases are not prepared. Run: ${command}`)
}
