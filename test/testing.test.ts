import assert, { AssertionError } from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import type { Handler } from '../src/routing.ts'
import { createTest } from '../src/testing.ts'
import { makeApp, temporaryFolder } from './helpers.ts'

const echoInput: Handler = async (request) => Response.json(await request.input())
const echoHeader = (name: string): Handler => (request) => Response.json(request.headers.get(name))
const withCookies = (...cookies: string[]): Handler => () => {
  const headers = new Headers()
  for (const cookie of cookies) headers.append('set-cookie', cookie)
  return new Response('', { headers })
}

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
  },
})
const test = createTest(app)

test('sends a request', async ({ client }) => {
  const response = await client.get('/posts')

  response.assertOk()
  assert.deepEqual(response.json(), [{ id: 1 }])
  assert.equal(response.text(), '[{"id":1}]')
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

nodeTest('ends a test that never ends', () => {
  const testing = JSON.stringify(import.meta.resolve('../src/testing.ts'))
  const helpers = JSON.stringify(import.meta.resolve('./helpers.ts'))
  const folder = temporaryFolder({
    'package.json': '{"type":"module"}',
    'stuck.test.ts': `
      import { createTest } from ${testing}
      import { makeApp } from ${helpers}
      createTest(makeApp().app)('never ends', { timeout: 100 }, () => {
        setInterval(() => {}, 1000)
        return new Promise(() => {})
      })
    `,
  })
  const { NODE_TEST_CONTEXT, ...env } = process.env

  const run = spawnSync(process.execPath, ['--test', '--test-force-exit', join(folder, 'stuck.test.ts')], {
    env,
    encoding: 'utf8',
    timeout: 5000,
  })

  assert.equal(run.status, 1)
  assert.match(run.stdout, /timed out/)
})
