import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type { Middleware } from '../src/middleware.ts'
import { redirect } from '../src/redirect.ts'
import type { Handler, Router } from '../src/routing.ts'
import { makeApp, send } from './helpers.ts'

const say = (text: string): Handler => () => new Response(text)
const ok = say('ok')

class Post {
  id: number
  title = 'x'

  constructor(id: number) {
    this.id = id
  }
}

test('matches in the order of registration', async () => {
  const { app } = makeApp({
    web(route) {
      route.get('/posts/create', say('create'))
      route.get('/posts/:post', say('show'))
      route.get('/:page/create', say('page'))
    },
  })

  assert.equal(await (await send(app, '/posts/create')).text(), 'create')
  assert.equal(await (await send(app, '/posts/1')).text(), 'show')
  assert.equal(await (await send(app, '/users/create')).text(), 'page')
})

test('decodes a parameter', async () => {
  const { app } = makeApp({ web: (route) => route.get('/posts/:post', (request) => new Response(request.params.post)) })

  assert.equal(await (await send(app, '/posts/a%20b')).text(), 'a b')
  assert.equal(await (await send(app, '/posts/a%2Fb')).text(), 'a/b')
})

test('gives 404 for a broken escape', async () => {
  let called = false
  const { app } = makeApp({
    web(route) {
      route.get('/posts/:post', () => {
        called = true
        return new Response()
      })
    },
  })

  assert.equal((await send(app, '/posts/%E0%A4%A')).status, 404)
  assert.equal(called, false)
})

test('ignores a slash at the end', async () => {
  const { app } = makeApp({
    web(route) {
      route.get('/', say('root'))
      route.get('/posts', say('posts'))
    },
  })

  assert.equal(await (await send(app, '/posts/')).text(), 'posts')
  assert.equal(await (await send(app, '/')).text(), 'root')
})

test('joins a prefix and a path', () => {
  const { app } = makeApp({
    web(route) {
      route.get('/', ok)
      route.prefix('/posts').get('/', ok)
      route.prefix('/admin/').get('/x/', ok)
    },
    api: (route) => route.get('/', ok),
  })

  assert.deepEqual(
    app.routes.map((route) => route.path),
    ['/', '/posts', '/admin/x', '/api'],
  )
})

test('matches a path with other letters', async () => {
  const { app } = makeApp({
    web(route) {
      route.get('/café', ok).name('café')
      route.get('/go', () => redirect('café'))
    },
  })

  assert.equal((await send(app, '/café')).status, 200)
  assert.equal((await send(app, '/go')).headers.get('location'), '/caf%C3%A9')
})

test('takes the signs of a regular expression as they are written', async () => {
  const { app } = makeApp({
    web(route) {
      route.get('/v1.0/:x', ok)
      route.get('/a+(b)|[c]$^/:x', ok)
      route.get('/@1/:x', ok)
    },
  })

  assert.equal((await send(app, '/v1.0/1')).status, 200)
  assert.equal((await send(app, '/v1x0/1')).status, 404)
  assert.equal((await send(app, '/a+(b)|[c]$^/1')).status, 200)
  assert.equal((await send(app, '/aa/1')).status, 404)
  assert.equal((await send(app, '/@1/1')).status, 200)
})

test('answers HEAD from the GET route', async () => {
  const { app } = makeApp({
    web: (route) => route.get('/posts', () => new Response('body', { headers: { 'x-a': '1' } })),
  })

  const response = await send(app, '/posts', { method: 'HEAD' })

  assert.equal(response.status, 200)
  assert.equal(response.headers.get('x-a'), '1')
  assert.equal(response.body, null)
})

test('sends no body for HEAD', async () => {
  let cancelled = false
  let clone: Response | undefined
  const { app, logs } = makeApp({
    web(route) {
      route.get('/stream', () => new Response(new ReadableStream({ cancel: () => void (cancelled = true) })))
      route
        .get('/cloned', () => {
          const response = new Response(new ReadableStream())
          clone = response.clone()
          return response
        })
        .timeout(20)
    },
  })

  const missing = await send(app, '/missing', { method: 'HEAD' })
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get('x-frame-options'), 'SAMEORIGIN')
  assert.equal(missing.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(missing.body, null)

  assert.equal((await send(app, '/stream', { method: 'HEAD' })).body, null)
  assert.equal(cancelled, true)

  assert.equal((await send(app, '/cloned', { method: 'HEAD' })).status, 200)
  await wait(60)
  assert.deepEqual(logs, [])
  assert.ok(clone)
})

test('puts api routes under /api', async () => {
  const { app } = makeApp({ api: (route) => route.get('/version', ok) })

  assert.equal((await send(app, '/api/version')).status, 200)
  assert.equal((await send(app, '/version')).status, 404)
})

test('gives a group its prefix, middleware and timeout', async () => {
  const order: string[] = []
  const note = (name: string): Middleware => (request, next) => {
    order.push(name)
    return next(request)
  }
  const { app } = makeApp({
    web(route) {
      route
        .prefix('/admin')
        .middleware(note('a'))
        .timeout(20)
        .group((admin) => {
          admin
            .prefix('/x')
            .middleware(note('b'))
            .group((x) => {
              x.get('/y', ok).middleware(note('c'))
              x.get('/slow', () => new Promise(() => {}))
            })
        })
    },
  })

  assert.equal((await send(app, '/admin/x/y')).status, 200)
  assert.deepEqual(order, ['a', 'b', 'c'])
  assert.equal((await send(app, '/admin/x/slow')).status, 503)
})

test('does not change the router that a group came from', () => {
  const { app } = makeApp({
    web(route) {
      route
        .prefix('/admin')
        .middleware((request, next) => next(request))
        .group((admin) => admin.get('/a', ok))
      route.get('/b', ok)
    },
  })

  assert.deepEqual(
    app.routes.map((route) => [route.path, route.middlewareNames.length]),
    [
      ['/admin/a', 1],
      ['/b', 0],
    ],
  )
})

test('names the middleware of a route', () => {
  const named: Middleware = (request, next) => next(request)
  const { app } = makeApp({ web: (route) => route.get('/', ok).middleware(named, (request, next) => next(request)) })

  assert.deepEqual(app.routes[0]?.middlewareNames, ['named', '(anonymous)'])
})

test('refuses two routes with one name', () => {
  const start = () =>
    makeApp({
      web(route) {
        route.get('/a', ok).name('same')
        route.get('/b', ok).name('same')
      },
    })

  assert.throws(start, (error: Error) => ['same', '/a', '/b'].every((part) => error.message.includes(part)))
})

const refusedPaths = [
  '/a/:x?',
  '/a/:x{[0-9]+}',
  '/a/*',
  '/a:b',
  '/a/../b',
  '/a/%2E/b',
  '/a?b',
  '/a b',
  '/a/:__proto__',
  '/a/:x/:x',
]

for (const path of refusedPaths) {
  test(`refuses path syntax other than :name: ${path}`, () => {
    assert.throws(
      () => makeApp({ web: (route) => route.get(path, ok) }),
      (error: Error) => error.message.includes(path),
    )
  })
}

for (const limit of [-1, 1.5, Infinity, 2_147_483_648]) {
  test(`refuses a timeout that a timer cannot hold: ${limit}`, () => {
    assert.throws(() => makeApp({ web: (route) => route.get('/', ok).timeout(limit) }), /timeout/)
    assert.throws(() => makeApp({ web: (route) => route.timeout(limit) }), /timeout/)
  })
}

async function locationOf(answer: Handler): Promise<string | null> {
  const { app, logs } = makeApp({
    web(route: Router) {
      route.get('/go', answer)
      route.get('/posts/:post', ok).name('posts.show')
      route.get('/users/:id', ok).name('users.show')
      route.prefix('/admin').group((admin) => admin.get('/posts/:post', ok).name('admin.posts.show'))
      route.get('/about', ok).name('about')
    },
  })
  const response = await send(app, '/go')
  if (response.status === 500) throw logs[0]?.error
  assert.equal(response.status, 303)
  return response.headers.get('location')
}

test('redirects to a named route', async () => {
  assert.equal(await locationOf(() => redirect('about')), '/about')
  assert.equal(await locationOf(() => redirect('posts.show', new Post(7))), '/posts/7')
  assert.equal(await locationOf(() => redirect('posts.show', { id: 7, title: 'x' })), '/posts/7')
  assert.equal(await locationOf(() => redirect('users.show', new Post(7))), '/users/7')
  assert.equal(await locationOf(() => redirect('users.show', { id: 7, page: 2 })), '/users/7?page=2')
})

test('redirects to a route in a group', async () => {
  assert.equal(await locationOf(() => redirect('admin.posts.show', new Post(7))), '/admin/posts/7')
})

test('puts other values in the query string', async () => {
  assert.equal(await locationOf(() => redirect('posts.show', { post: 1, page: 2 })), '/posts/1?page=2')
})

test('escapes a value in the path', async () => {
  assert.equal(await locationOf(() => redirect('posts.show', { post: 'a/b' })), '/posts/a%2Fb')
})

test('names what is wrong with a redirect', async () => {
  await assert.rejects(locationOf(() => redirect('nowhere')), /nowhere/)
  await assert.rejects(locationOf(() => redirect('posts.show')), /posts\.show.*post/)
  await assert.rejects(locationOf(() => redirect('about', new Post(7))), /about/)
})

for (const value of ['', '.', '..']) {
  test(`refuses a value that a path cannot hold: "${value}"`, async () => {
    await assert.rejects(locationOf(() => redirect('posts.show', { post: value })), /posts\.show.*post/)
  })
}
