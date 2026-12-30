import assert, { AssertionError } from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test as nodeTest } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import pg from 'pg'
import { run } from '../src/console.ts'
import { db, isUniqueViolation } from '../src/database/db.ts'
import { prepareTestDatabases } from '../src/database/test-databases.ts'
import type { Handler } from '../src/routing.ts'
import { createTest } from '../src/testing.ts'
import {
  addPost,
  addUser,
  createTables,
  databaseApp,
  inCommand,
  ownDatabase,
  runningSleeps,
  urlOf,
} from './database.ts'
import { errorOf, eventually, makeApp, runNode, temporaryFolder } from './helpers.ts'
import { Post } from './types/post.ts'
import { User } from './types/user.ts'

const echoInput: Handler = async (request) => Response.json(await request.input())
const echoHeader = (name: string): Handler => (request) => Response.json(request.headers.get(name))
const withCookies = (...cookies: string[]): Handler => () => {
  const headers = new Headers()
  for (const cookie of cookies) headers.append('set-cookie', cookie)
  return new Response('', { headers })
}

// Before the first test: with `--test-force-exit`, a file ends when the tests that it has registered so far have ended.
const { url, client: outside } = await ownDatabase()
const { app: appWithDatabase } = databaseApp(url, {
  migrations: [{ name: 'create_tables', run: createTables }],
  seed: () => addUser({ name: 'Seeded' }),
  web(route) {
    route.get('/posts/:post', async (request) => Response.json(await request.model(Post)))
    route.post('/posts', async () => Response.json(await addPost({ title: 'Of a handler' })))
  },
})
await inCommand(appWithDatabase, createTables)
await prepareTestDatabases(appWithDatabase)
const testWithDatabase = createTest(appWithDatabase)

let hasAborted: boolean | undefined
const { app } = makeApp({
  env: { APP_URL: 'https://example.com' },
  web(route) {
    route.get('/posts', () => Response.json([{ id: 1 }]))
    route.post('/echo', echoInput)
    route.put('/echo', echoInput)
    route.patch('/echo', echoInput)
    route.delete('/echo', echoInput)
    route.get('/cookie', echoHeader('cookie'))
    route.get('/fetch-site', echoHeader('sec-fetch-site'))
    route.get('/login', withCookies('a=1; Path=/; HttpOnly'))
    route.get('/logout', withCookies('a=; Max-Age=0'))
    route.get('/expire', withCookies('a=; Expires=Thu, 01 Jan 1970 00:00:00 GMT'))
    route.get('/two', withCookies('b=2; Expires=Wed, 01 Jan 2200 00:00:00 GMT', 'c=x=y'))
    route.get('/fail', () => new Response('the start of the body', { status: 500 }))
    route.get('/go', () => new Response(null, { status: 303, headers: { location: '/posts/1' } }))
    route.get('/listen', (request) => {
      hasAborted = false
      request.signal.addEventListener('abort', () => {
        hasAborted = true
      })
      return new Response('ok')
    })
  },
})
const test = createTest(app)

test('sends a request', async ({ client }) => {
  const response = await client.get('/posts')

  response.assertOk()
  assert.deepEqual(response.json(), [{ id: 1 }])
  assert.equal(response.text(), '[{"id":1}]')
})

test('says that DATABASE_URL is missing', async () => {
  assert.match((await errorOf(db.sql`select 1`)).message, /DATABASE_URL is not set/)
})

test('sends an object as JSON and URLSearchParams as a form', async ({ client }) => {
  assert.deepEqual((await client.post('/echo', { a: 1 })).json(), { a: 1 })
  assert.deepEqual((await client.post('/echo', new URLSearchParams({ a: '1' }))).json(), { a: '1' })
  assert.deepEqual((await client.put('/echo', { a: 2 })).json(), { a: 2 })
  assert.deepEqual((await client.patch('/echo', { a: 3 })).json(), { a: 3 })
  assert.deepEqual((await client.delete('/echo')).json(), {})
})

test('keeps cookies', async ({ client }) => {
  const sentCookies = async () => (await client.get('/cookie')).json()

  await client.get('/login')
  assert.equal(await sentCookies(), 'a=1')

  await client.get('/logout')
  assert.equal(await sentCookies(), null)

  await client.get('/two')
  assert.equal(await sentCookies(), 'b=2; c=x=y')

  await client.get('/login')
  await client.get('/expire')
  assert.equal(await sentCookies(), 'b=2; c=x=y')
})

test('does not share cookies with another test', async ({ client }) => {
  assert.equal((await client.get('/cookie')).json(), null)
})

test('sends Sec-Fetch-Site', async ({ client }) => {
  assert.equal((await client.get('/fetch-site')).json(), 'same-origin')
  assert.equal((await client.get('/fetch-site', { headers: { 'sec-fetch-site': 'cross-site' } })).json(), 'cross-site')
  assert.equal((await client.get('/fetch-site', { headers: { 'sec-fetch-site': null } })).json(), null)
  assert.equal((await client.get('/fetch-site', { headers: { 'Sec-Fetch-Site': null } })).json(), null)
})

test('fails with the body in the message', async ({ client }) => {
  const response = await client.get('/fail')

  assert.throws(
    () => response.assertOk(),
    (error: unknown) =>
      error instanceof AssertionError &&
      ['200', '500', 'the start of the body'].every((part) => error.message.includes(part)),
  )
  response.assertStatus(500)
})

test('checks where a redirect goes', async ({ client }) => {
  const redirected = await client.get('/go')
  redirected.assertRedirect().assertRedirect('/posts/1')
  assert.throws(() => redirected.assertRedirect('/x'), AssertionError)

  const shown = await client.get('/posts')
  assert.throws(() => shown.assertRedirect(), AssertionError)
})

describe('does not abort the signal of a request when its test passes', () => {
  // Not `afterEach`: it runs before Node aborts its own signal of the test.
  after(() => assert.equal(hasAborted, false))

  test('leaves a listener on the signal of a request', async ({ client }) => {
    ;(await client.get('/listen')).assertOk()
  })
})

for (const turn of ['first', 'second']) {
  testWithDatabase(`runs a test in a transaction that is never committed: ${turn}`, async () => {
    assert.equal(await Post.query().count(), 0)
    await addPost()
    assert.equal(await Post.query().count(), 1)
  })
}

testWithDatabase('lets a request join the test', async ({ client }) => {
  const post = await addPost({ title: 'Of the test' })
  const response = await client.get(`/posts/${post.id}`)
  assert.equal(response.assertOk().json().title, 'Of the test')

  const { id } = (await client.post('/posts')).assertOk().json()
  assert.equal((await Post.findOrFail(id)).title, 'Of a handler')
})

testWithDatabase('continues after a query that failed', async () => {
  await addPost({ title: 'same' })

  assert.ok(isUniqueViolation(await errorOf(addPost({ title: 'same' }))))

  assert.equal(await Post.query().count(), 1)
})

let lateQuery: Promise<unknown> | undefined
testWithDatabase('starts a query without await', async () => {
  lateQuery = errorOf(wait(20).then(() => Post.query().count()))
})
nodeTest('names a query without await', async () => {
  assert.match(((await lateQuery) as Error).message, /Is an `await` missing\?/)
})

testWithDatabase('seeds inside a test', async () => {
  await run(appWithDatabase, ['db:seed'])

  assert.deepEqual((await User.query().get()).map(({ name }) => name), ['Seeded'])
})
testWithDatabase('keeps nothing of a seeder that ran inside a test', async () => {
  assert.equal(await User.query().count(), 0)
  assert.equal((await outside.query('select from users')).rows.length, 0)
})

const moduleUrl = (path: string) => JSON.stringify(import.meta.resolve(path))
const RUN_TESTS = ['--test', '--test-force-exit']

nodeTest('stops the queries of a test at its limit', async () => {
  const folder = temporaryFolder({
    'package.json': '{"type":"module"}',
    'slow.test.ts': `
      import { writeFileSync } from 'node:fs'
      import { db } from ${moduleUrl('../src/index.ts')}
      import { createTest } from ${moduleUrl('../src/testing.ts')}
      import { createTables, databaseApp } from ${moduleUrl('./database.ts')}
      const { app } = databaseApp(process.env.URL, { migrations: [{ name: 'create_tables', run: createTables }] })
      createTest(app)('sleeps', { timeout: 1000 }, async () => {
        const [{ name }] = await db.sql\`select current_database() as name\`
        writeFileSync('database.txt', name)
        await db.sql\`select pg_sleep(10)\`
      })
    `,
  })
  const nameFile = join(folder, 'database.txt')

  const begin = performance.now()
  const ended = runNode(folder, [...RUN_TESTS, 'slow.test.ts'], { URL: url })
  await eventually(() => existsSync(nameFile) && readFileSync(nameFile, 'utf8') !== '', 5000)
  const observer = new pg.Client(urlOf(readFileSync(nameFile, 'utf8')))
  await observer.connect()
  await eventually(async () => (await runningSleeps(observer)) === 1)
  const { status, stdout } = await ended

  assert.equal(status, 1, stdout)
  assert.ok(performance.now() - begin < 5000)
  assert.equal(await runningSleeps(observer), 0)
  await observer.end()
})

nodeTest('ends a test that never ends', async () => {
  const folder = temporaryFolder({
    'package.json': '{"type":"module"}',
    'stuck.test.ts': `
      import { writeFileSync } from 'node:fs'
      import { createTest } from ${moduleUrl('../src/testing.ts')}
      import { makeApp } from ${moduleUrl('./helpers.ts')}
      createTest(makeApp().app)('never ends', { timeout: 100 }, () => {
        writeFileSync('began.txt', '')
        setInterval(() => {}, 1000)
        return new Promise(() => {})
      })
    `,
  })

  const begin = performance.now()
  const { status } = await runNode(folder, [...RUN_TESTS, 'stuck.test.ts'])

  assert.equal(status, 1)
  assert.ok(existsSync(join(folder, 'began.txt')))
  assert.ok(performance.now() - begin < 5000)
})
