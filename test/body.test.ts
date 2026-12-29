import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { App } from '../src/app.ts'
import { makeApp, send } from './helpers.ts'

const TWO_MIB = 2_097_152

function makeEcho(): { app: App; wasRead: () => boolean } {
  let read = false
  const { app } = makeApp({
    web(route) {
      const echo = async (request: { input(): Promise<Record<string, unknown>> }) => {
        const input = await request.input()
        read = true
        return Response.json(input)
      }
      route.get('/', echo)
      route.post('/', echo)
      route.post('/size', async (request) => {
        const input = await request.input()
        read = true
        return new Response(String(Object.keys(input).length))
      })
      route.post('/ignore', () => new Response('ok'))
    },
  })
  return { app, wasRead: () => read }
}

function postJson(app: App, body: RequestInit['body'], path = '/', headers: Record<string, string> = {}): Promise<Response> {
  return send(app, path, {
    method: 'POST',
    body,
    duplex: 'half',
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function jsonOfSize(size: number): string {
  const frame = '{"a":""}'
  return `{"a":"${'x'.repeat(size - frame.length)}"}`
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream({
    start(controller) {
      for (let at = 0; at < bytes.length; at += 65_536) controller.enqueue(bytes.subarray(at, at + 65_536))
      controller.close()
    },
  })
}

test('reads JSON', async () => {
  const { app } = makeEcho()

  const response = await postJson(app, '{"a":1,"b":["é"]}', '/', { 'content-type': 'Application/JSON; charset=utf-8' })

  assert.deepEqual(await response.json(), { a: 1, b: ['é'] })
})

test('reads a URL-encoded form', async () => {
  const { app } = makeEcho()

  const response = await send(app, '/', { method: 'POST', body: new URLSearchParams('a=1&b=x+y&a=2') })

  assert.deepEqual(await response.json(), { a: '2', b: 'x y' })
})

test('reads the query string of a GET', async () => {
  const { app } = makeEcho()

  assert.deepEqual(await (await send(app, '/?a=1')).json(), { a: '1' })
})

test('treats an empty body as an empty input', async () => {
  const { app } = makeEcho()

  assert.deepEqual(await (await postJson(app, '')).json(), {})
  assert.deepEqual(await (await send(app, '/', { method: 'POST' })).json(), {})
  assert.deepEqual(await (await postJson(app, '', '/', { 'content-type': 'text/plain' })).json(), {})
})

test('gives the same input twice', async () => {
  let first: unknown
  const { app } = makeApp({
    web(route) {
      route
        .post('/', async (request) => Response.json(await request.input()))
        .middleware(async (request, next) => {
          first = await request.input()
          return next(request)
        })
    },
  })

  const response = await postJson(app, '{"a":1}')

  assert.deepEqual(first, { a: 1 })
  assert.deepEqual(await response.json(), { a: 1 })
})

const brokenBodies: [name: string, body: RequestInit['body']][] = [
  ['{"a":', '{"a":'],
  ['null', 'null'],
  ['[1]', '[1]'],
  ['"x"', '"x"'],
  ['invalid UTF-8', new Uint8Array([...new TextEncoder().encode('{"a":"'), 0xff, ...new TextEncoder().encode('"}')])],
]

for (const [name, body] of brokenBodies) {
  test(`refuses broken input: ${name}`, async () => {
    const { app, wasRead } = makeEcho()

    assert.equal((await postJson(app, body)).status, 400)
    assert.equal(wasRead(), false)
  })
}

test('refuses text that Postgres cannot store', async () => {
  const { app, wasRead } = makeEcho()

  for (const body of ['{"a":"x\\u0000"}', '{"a":{"b":["\\ud800"]}}', '{"a\\u0000":1}']) {
    assert.equal((await postJson(app, body)).status, 400, body)
  }
  assert.equal((await send(app, '/?a=%00')).status, 400)
  assert.equal(wasRead(), false)
})

test('reads deeply nested JSON', async () => {
  const { app } = makeEcho()
  const depth = 100_000

  const response = await postJson(app, `{"a":${'['.repeat(depth)}${']'.repeat(depth)}}`, '/size')

  assert.equal(response.status, 200)
})

test('keeps a field named __proto__', async () => {
  let kept: boolean | undefined
  const { app } = makeApp({
    web(route) {
      route.post('/', async (request) => {
        kept = Object.hasOwn(await request.input(), '__proto__')
        return new Response()
      })
    },
  })

  await send(app, '/', { method: 'POST', body: new URLSearchParams('__proto__=x') })

  assert.equal(kept, true)
})

test('accepts 2 MiB', async () => {
  const { app } = makeEcho()

  assert.equal((await postJson(app, jsonOfSize(TWO_MIB), '/size')).status, 200)
})

test('refuses one byte more', async () => {
  const { app, wasRead } = makeEcho()
  const body = jsonOfSize(TWO_MIB + 1)

  const declared = await postJson(app, body, '/ignore', { 'content-length': String(TWO_MIB + 1) })
  assert.equal(declared.status, 413)

  const streamed = await postJson(app, streamOf(body), '/size')
  assert.equal(streamed.status, 413)
  assert.equal(wasRead(), false)
})

test('counts only what is read', async () => {
  const { app } = makeEcho()

  assert.equal((await postJson(app, streamOf(jsonOfSize(TWO_MIB + 1)), '/ignore')).status, 200)
})

test('refuses another content type', async () => {
  const { app, wasRead } = makeEcho()

  assert.equal((await postJson(app, 'a', '/', { 'content-type': 'text/plain' })).status, 415)
  assert.equal(wasRead(), false)
})
