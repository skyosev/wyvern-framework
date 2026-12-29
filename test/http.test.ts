import assert from 'node:assert/strict'
import { symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { abort } from '../src/errors.ts'
import type { Middleware } from '../src/middleware.ts'
import { redirect } from '../src/redirect.ts'
import type { Handler } from '../src/routing.ts'
import { request as currentRequest } from '../src/scope.ts'
import { makeApp, send, temporaryFolder } from './helpers.ts'

const ok: Handler = () => new Response('ok')

function assertSecurityHeaders(response: Response): void {
  assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
}

test('stops at a middleware that returns a response', async () => {
  let called = false
  const { app } = makeApp({
    web(route) {
      route
        .get('/', () => {
          called = true
          return new Response()
        })
        .middleware(() => new Response('no', { status: 403 }))
    },
  })

  assert.equal((await send(app, '/')).status, 403)
  assert.equal(called, false)
})

test('lets a middleware add a header to a redirect', async () => {
  const { app } = makeApp({
    web(route) {
      route.get('/', ok).name('home')
      route
        .get('/go', () => redirect('home'))
        .middleware(async (request, next) => {
          const response = await next(request)
          response.headers.set('x-added', '1')
          return response
        })
    },
  })

  const response = await send(app, '/go')

  assert.equal(response.status, 303)
  assert.equal(response.headers.get('x-added'), '1')
})

test('shows a thrown error to the middleware around it', async () => {
  let seen: number | undefined
  const watch: Middleware = async (request, next) => {
    const response = await next(request)
    seen = response.status
    return response
  }
  const { app } = makeApp({ web: (route) => route.get('/', () => abort(404)).middleware(watch) })

  assert.equal((await send(app, '/')).status, 404)
  assert.equal(seen, 404)
})

test('catches an error of a middleware in the layer around it', async () => {
  let seen: number | undefined
  const outer: Middleware = async (request, next) => {
    const response = await next(request)
    seen = response.status
    return response
  }
  const inner: Middleware = () => {
    throw new Error('inner')
  }
  const { app } = makeApp({ web: (route) => route.get('/', ok).middleware(outer, inner) })

  await send(app, '/')

  assert.equal(seen, 500)
})

test('keeps the scopes of 40 parallel requests apart', async () => {
  const readHeader = () => currentRequest().headers.get('x-n')
  const { app } = makeApp({
    web(route) {
      route.get('/', async () => {
        await wait(5)
        return new Response(readHeader())
      })
    },
  })
  const numbers = Array.from({ length: 40 }, (_, index) => String(index))

  const answers = await Promise.all(
    numbers.map(async (n) => (await send(app, '/', { headers: { 'x-n': n } })).text()),
  )

  assert.deepEqual(answers, numbers)
})

test('names a helper that is called outside a scope', () => {
  assert.throws(() => currentRequest(), /request\(\)/)
  assert.throws(() => redirect('x'), /redirect\(\)/)
})

test('gives 404 for an unknown path', async () => {
  const response = await send(makeApp().app, '/unknown')

  assert.equal(response.status, 404)
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8')
  assertSecurityHeaders(response)
})

test('gives 405 for another method', async () => {
  const { app } = makeApp({ web: (route) => route.get('/only-get', ok) })

  const response = await send(app, '/only-get', { method: 'POST' })

  assert.equal(response.status, 405)
  assert.equal(response.headers.get('allow'), 'GET, HEAD')
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8')
  assertSecurityHeaders(response)
})

test('answers errors under /api with JSON', async () => {
  const { app } = makeApp({ api: (route) => route.get('/only-get', ok) })

  const missing = await send(app, '/api/unknown')
  assert.equal(missing.status, 404)
  assert.deepEqual(await missing.json(), { message: 'Not Found' })
  assertSecurityHeaders(missing)

  const wrongMethod = await send(app, '/api/only-get', { method: 'POST' })
  assert.equal(wrongMethod.status, 405)
  assert.deepEqual(await wrongMethod.json(), { message: 'Method Not Allowed' })
  assertSecurityHeaders(wrongMethod)
})

test('answers with JSON when Accept prefers it', async () => {
  const { app } = makeApp()
  const typeFor = async (headers: Record<string, string>) =>
    (await send(app, '/unknown', { headers })).headers.get('content-type')
  const json = 'application/json'
  const html = 'text/html; charset=utf-8'

  assert.equal(await typeFor({ accept: 'application/json, text/html' }), json)
  assert.equal(await typeFor({ accept: 'application/json, text/html', 'x-inertia': 'true' }), html)
  assert.equal(await typeFor({ accept: 'text/html, application/json' }), html)
  assert.equal(await typeFor({ accept: 'application/json;q=0.1, text/html' }), html)
  assert.equal(await typeFor({ accept: 'application/json;q=0' }), html)
  assert.equal(await typeFor({ accept: 'text/html;q=0.5, application/json; charset=utf-8' }), json)
  assert.equal(await typeFor({ accept: 'application/problem+json' }), json)
})

test('uses the message of abort', async () => {
  const { app } = makeApp({ web: (route) => route.get('/', () => abort(403, 'Not <b>yours</b>')) })

  const response = await send(app, '/')

  assert.equal(response.status, 403)
  assert.match(await response.text(), /Not &lt;b&gt;yours&lt;\/b&gt;/)
})

test('refuses to abort with a status that is not an error', async () => {
  const { app, logs } = makeApp({ web: (route) => route.get('/', () => abort(200)) })

  assert.equal((await send(app, '/')).status, 500)
  assert.match(String(logs[0]?.error), /200/)
})

const failWithSecret: Handler = () => {
  throw new Error('secret-42')
}
const acceptJson = { headers: { accept: 'application/json' } }

test('hides the text of an error', async () => {
  const { app, logs } = makeApp({ web: (route) => route.get('/', failWithSecret), env: { APP_DEBUG: 'false' } })

  const html = await send(app, '/')
  assert.equal(html.status, 500)
  assert.doesNotMatch(await html.text(), /secret-42/)
  assert.equal(logs.length, 1)
  assert.match(String(logs[0]?.error), /secret-42/)

  const json = await send(app, '/', acceptJson)
  assert.equal(json.status, 500)
  assert.deepEqual(await json.json(), { message: 'Server Error' })
})

test('shows the error with APP_DEBUG=true', async () => {
  const { app } = makeApp({ web: (route) => route.get('/', failWithSecret), env: { APP_DEBUG: 'true' } })

  assert.match(await (await send(app, '/')).text(), /secret-42/)
  assert.deepEqual(await (await send(app, '/', acceptJson)).json(), { message: 'secret-42' })
})

test('answers when the thrown value is not an error', async () => {
  for (const thrown of [undefined, null, 'text', Object.create(null)]) {
    const { app } = makeApp({
      web(route) {
        route.get('/', () => {
          throw thrown
        })
      },
      env: { APP_DEBUG: 'true' },
    })

    assert.equal((await send(app, '/')).status, 500)
    assert.equal((await send(app, '/', acceptJson)).status, 500)
  }
})

const notResponses: [name: string, value: unknown][] = [
  ['undefined', undefined],
  ['a plain object', { a: 1 }],
  ['Response.error()', Response.error()],
]

for (const [name, value] of notResponses) {
  test(`names the mistake when a handler or a middleware returns ${name}`, async () => {
    const { app, logs } = makeApp({
      web(route) {
        route.get('/handler', () => value as Response)
        route.get('/middleware', ok).middleware(() => value as Response)
      },
    })

    for (const path of ['/handler', '/middleware']) {
      const response = await send(app, path)
      assert.equal(response.status, 500)
      assertSecurityHeaders(response)
    }
    assert.equal(logs.length, 2)
    for (const { error } of logs) assert.match(String(error), /must return a Response/)
  })
}

test('serves a file of public/', async () => {
  const root = temporaryFolder({ 'public/build/a.css': 'a {}', 'public/my file é.txt': 'ok' })
  const { app } = makeApp({ root })

  const response = await send(app, '/build/a.css')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/css; charset=utf-8')
  assertSecurityHeaders(response)
  assert.equal(await response.text(), 'a {}')

  const head = await send(app, '/build/a.css', { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-type'), 'text/css; charset=utf-8')
  assertSecurityHeaders(head)
  assert.equal(head.body, null)

  assert.equal(await (await send(app, '/my file é.txt')).text(), 'ok')
})

test('follows a link in public/', async () => {
  const root = temporaryFolder({ 'public/a.css': '', 'uploads/a.txt': 'linked' })
  symlinkSync(join(root, 'uploads'), join(root, 'public/storage'))
  const { app } = makeApp({ root })

  const response = await send(app, '/storage/a.txt')

  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'linked')
})

test('does not leave public/', async () => {
  const root = temporaryFolder({ 'public/build/a.css': '', 'secret.txt': 'secret' })
  const { app } = makeApp({ root })

  for (const path of ['/..%2fsecret.txt', '/build/%2e%2e%2f%2e%2e%2fsecret.txt', '/build/..%5c..%5csecret.txt']) {
    assert.equal((await send(app, path)).status, 404, path)
  }
})

test('works without a public folder', async () => {
  const { app } = makeApp({ root: temporaryFolder(), web: (route) => route.get('/', ok) })

  assert.equal((await send(app, '/')).status, 200)
})

test('stops waiting at the deadline', async () => {
  let abortedAfterwards: boolean | undefined
  const finished = Promise.withResolvers<void>()
  const { app, logs } = makeApp({
    web(route) {
      route
        .get('/slow', async (request) => {
          await wait(200)
          abortedAfterwards = request.signal.aborted
          finished.resolve()
          return new Response('late')
        })
        .timeout(50)
    },
  })
  const start = performance.now()

  const response = await send(app, '/slow')

  assert.equal(response.status, 503)
  assert.ok(performance.now() - start < 150)
  assertSecurityHeaders(response)
  await finished.promise
  assert.equal(abortedAfterwards, true)
  assert.equal(logs.length, 1)
  assert.match(logs[0]?.message ?? '', /GET \/slow/)
})

test('does not log a handler that stops at the deadline', async () => {
  const { app, logs } = makeApp({
    web(route) {
      route.timeout(50).group((short) => {
        short.get('/waits', async (request) => {
          await wait(200, undefined, { signal: request.signal })
          return new Response()
        })
        short.get('/checks', async (request) => {
          await wait(100)
          request.signal.throwIfAborted()
          return new Response()
        })
        short.get('/fails', async () => {
          await wait(100)
          throw new Error('another cause')
        })
      })
    },
  })

  await Promise.all([send(app, '/waits'), send(app, '/checks')])
  await wait(100)
  assert.deepEqual(logs.map((log) => log.message.includes('/waits') || log.message.includes('/checks')), [true, true])
  assert.deepEqual(logs.map((log) => log.error), [undefined, undefined])

  await send(app, '/fails')
  await wait(100)
  assert.equal(logs.length, 4)
  assert.match(String(logs[3]?.error), /another cause/)
})

test('has no deadline with timeout(0)', async () => {
  const { app } = makeApp({
    web(route) {
      route.timeout(30).group((short) => {
        short
          .get('/', async () => {
            await wait(60)
            return new Response()
          })
          .timeout(0)
      })
    },
  })

  assert.equal((await send(app, '/')).status, 200)
})
