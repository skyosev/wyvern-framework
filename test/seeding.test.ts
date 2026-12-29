import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run } from '../src/console.ts'
import { addUser, createTables, databaseApp, inCommand, ownDatabase } from './database.ts'
import { errorOf, makeApp } from './helpers.ts'
import { User } from './types/user.ts'

async function appWithSeeder(seed: () => Promise<unknown>) {
  const { url, client } = await ownDatabase()
  const { app } = databaseApp(url, { seed })
  await inCommand(app, createTables)
  const countUsers = async () => (await client.query('select count(*)::int as count from users')).rows[0].count
  return { app, countUsers }
}

test('runs the seeder', async () => {
  const { app, countUsers } = await appWithSeeder(async () => {
    if (await User.query().exists()) return
    await addUser()
  })

  await run(app, ['db:seed'])
  assert.equal(await countUsers(), 1)

  await run(app, ['db:seed'])
  assert.equal(await countUsers(), 1)
})

test('keeps nothing of a seeder that fails', async () => {
  const problem = new Error('no')
  const { app, countUsers } = await appWithSeeder(async () => {
    await addUser()
    throw problem
  })

  assert.equal(await errorOf(run(app, ['db:seed'])), problem)

  assert.equal(await countUsers(), 0)
})

test('says that there is no seeder', async (t) => {
  const { exitCode } = process
  t.after(() => (process.exitCode = exitCode))
  const print = t.mock.method(console, 'error', () => {})

  await run(makeApp().app, ['db:seed'])

  assert.equal(process.exitCode, 1)
  assert.match(String(print.mock.calls[0]?.arguments[0]), /seed/)
  assert.doesNotMatch(String(print.mock.calls[0]?.arguments[0]), /There is no command/)
})
