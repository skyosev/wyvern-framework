import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type pg from 'pg'
import { isUniqueViolation } from '../src/index.ts'
import { addUser, createBlogTables } from './blog.ts'
import { databaseApp, inCommand, ownDatabase } from './database.ts'
import { errorOf } from './helpers.ts'
import { Role, User } from './types/blog.ts'

const LIMIT = { timeout: 10_000 }

const { url, client } = await ownDatabase()
const { app } = databaseApp(url)
await inCommand(app, createBlogTables)
await client.query('alter table role_user add constraint small_role check (role_id < 100)')

let user: User

beforeEach(async () => {
  // A test that failed can have left a transaction open, whose locks would hold up the next one.
  await client.query('rollback')
  await client.query('truncate users, roles, role_user restart identity')
  await inCommand(app, async () => {
    user = await addUser()
    for (const name of ['Billing', 'Support', 'Sales']) await Role.create({ name })
  })
})

async function linksOfUser(): Promise<string[]> {
  const { rows } = await client.query('select role_id, level from role_user order by role_id')
  return rows.map(({ role_id, level }) => `${role_id} ${level}`)
}

/** Returns when `count` connections run a statement that matches, and wait for a lock. */
async function untilWaiting(client: pg.Client, statement: RegExp, count = 1): Promise<void> {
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

/** Links role 3 as `member` on the other connection, and commits when `write` waits for the unique index. */
async function whileAnotherLinks<T>(write: () => Promise<T>): Promise<T> {
  await client.query('begin')
  await client.query("insert into role_user (user_id, role_id, level, created_at) values (1, 3, 'member', now())")
  const written = write()
  // The test looks at the error only after the commit.
  written.catch(() => {})
  await untilWaiting(client, /insert into "role_user"/)
  await client.query('commit')
  return written
}

test('runs two syncs of one owner in turn', LIMIT, async () => {
  await inCommand(app, async () => {
    for (let round = 0; round < 10; round++) {
      await client.query('truncate role_user')
      await client.query('begin')
      await client.query('select 1 from users where id = 1 for no key update')
      const syncs = Promise.all([
        user.roles.sync([{ roleId: 1, level: 'owner' }]),
        user.roles.sync([{ roleId: 2, level: 'owner' }]),
      ])
      await untilWaiting(client, /for no key update/, 2)
      await client.query('commit')
      await syncs

      assert.equal((await linksOfUser()).length, 1)
    }
  })
})

test('accepts the same new role twice at once', LIMIT, async () => {
  await inCommand(app, async () => {
    const sync = () => user.roles.sync([{ roleId: 3, level: 'owner' }])

    const results = await Promise.all([sync(), sync()])

    const attached = { attached: [3], detached: [], updated: [] }
    const updated = { attached: [], detached: [], updated: [3] }
    assert.deepEqual(results.toSorted((a, b) => b.attached.length - a.attached.length), [attached, updated])
    assert.deepEqual(await linksOfUser(), ['3 owner'])
  })
})

test('writes the given level over another writer', LIMIT, async () => {
  await inCommand(app, async () => {
    for (const method of ['sync', 'toggle', 'attachMissing'] as const) {
      await client.query('truncate role_user')

      const changes = await whileAnotherLinks(() => user.roles[method]([{ roleId: 3, level: 'owner' }]))

      assert.deepEqual(changes, { attached: [], detached: [], updated: [3] })
      assert.deepEqual(await linksOfUser(), ['3 owner'])
    }

    await client.query('truncate role_user')
    const error = await errorOf(whileAnotherLinks(() => user.ownedRoles.sync([3])))
    assert.ok(isUniqueViolation(error, 'role_user_user_id_role_id_unique'), error)
    assert.deepEqual(await linksOfUser(), ['3 member'])
  })
})

test('adds links in one order, so that two writers do not block each other', LIMIT, async () => {
  const insert = "insert into role_user (user_id, role_id, level, created_at) values (1, $1, 'member', now())"
  const linkOnTheOtherConnection = (roleId: number) => client.query(insert, [roleId])

  await inCommand(app, async () => {
    await client.query('begin')
    await linkOnTheOtherConnection(1)
    const written = user.roles.attachMissing([{ roleId: 3, level: 'owner' }, { roleId: 1, level: 'owner' }])
    // The test looks at the error only after the commit.
    written.catch(() => {})
    await untilWaiting(client, /insert into "role_user"/)
    // If the waiting call had added role 3 before role 1, each of the two would now wait for the other.
    await linkOnTheOtherConnection(3)
    await client.query('commit')

    assert.deepEqual(await written, { attached: [], detached: [], updated: [1, 3] })
    assert.deepEqual(await linksOfUser(), ['1 owner', '3 owner'])
  })
})

test('changes nothing when the last insert fails', LIMIT, async () => {
  await inCommand(app, async () => {
    await user.roles.attach({ roleId: 1, level: 'member' })

    const failing = user.roles.sync([{ roleId: 2, level: 'owner' }, { roleId: 100, level: 'owner' }])

    await assert.rejects(failing, /small_role/)
    assert.deepEqual(await linksOfUser(), ['1 member'])
  })
})
