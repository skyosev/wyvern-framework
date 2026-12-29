import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { App, AppConfig, Connection } from '../src/app.ts'
import { makeApp } from './helpers.ts'

interface Seen {
  status: number
  url: string
  forwardedProto: string | null
}

function makeWatcher(config: Partial<AppConfig> = {}, env: Record<string, string> = { APP_ENV: 'local' }) {
  const { app } = makeApp({
    config,
    env,
    web(route) {
      route.get('/x', (request) =>
        Response.json({ url: request.url.href, forwardedProto: request.headers.get('x-forwarded-proto') }),
      )
    },
  })
  return app
}

async function visit(app: App, url: string, headers: Record<string, string> = {}, connection?: Connection): Promise<Seen> {
  const response = await app.handle(new Request(url, { headers }), connection)
  const body = response.status === 200 ? await response.json() : { url: '', forwardedProto: null }
  return { status: response.status, ...(body as Omit<Seen, 'status'>) }
}

const proxy = { remoteAddress: '10.0.0.5' }
const behindProxy = { trustedProxies: ['10.0.0.0/8'] }
const production = { APP_URL: 'https://example.com' }

test('refuses another host in production', async () => {
  const app = makeWatcher({}, production)

  const refused = await app.handle(new Request('http://evil.test/'))
  assert.equal(refused.status, 400)
  assert.equal(refused.headers.get('x-frame-options'), 'SAMEORIGIN')
  assert.equal(refused.headers.get('x-content-type-options'), 'nosniff')

  for (const host of ['example.com', 'example.com:8000', 'app.example.com']) {
    assert.equal((await visit(app, `http://${host}/x`)).status, 200, host)
  }
  assert.equal((await visit(app, 'http://badexample.com/x')).status, 400)
})

test('accepts the hosts of the configuration', async () => {
  const app = makeWatcher({ trustedHosts: ['Example.org', '*.example.net'] }, production)

  for (const host of ['example.org', 'a.example.net', 'example.com']) {
    assert.equal((await visit(app, `http://${host}/x`)).status, 200, host)
  }
  assert.equal((await visit(app, 'http://example.net/x')).status, 400)
  assert.equal((await visit(app, 'http://a.example.org/x')).status, 400)
})

test('accepts every host outside production', async () => {
  assert.equal((await visit(makeWatcher(), 'http://evil.test/x')).status, 200)
})

test('believes a listed proxy', async () => {
  const app = makeWatcher({ trustedProxies: ['10.0.0.0/8', '2001:db8::1'] })

  for (const remoteAddress of ['10.0.0.5', '::ffff:10.0.0.5', '2001:db8::1']) {
    const seen = await visit(app, 'http://example.com/x', { 'x-forwarded-proto': 'https' }, { remoteAddress })
    assert.equal(seen.url, 'https://example.com/x', remoteAddress)
  }
})

test('removes the headers of any other sender', async () => {
  const app = makeWatcher(behindProxy)

  for (const connection of [{ remoteAddress: '192.0.2.1' }, { remoteAddress: 'fe80::1%eth0' }, {}, undefined]) {
    const seen = await visit(app, 'http://example.com/x', { 'x-forwarded-proto': 'https' }, connection)
    assert.equal(seen.url, 'http://example.com/x')
    assert.equal(seen.forwardedProto, null)
  }
})

for (const entry of ['proxy.internal', '10.0.0.0/', '10.0.0.0/8/9', '10.0.0.0/33', '']) {
  test(`refuses a proxy that is not an address or a range: "${entry}"`, () => {
    assert.throws(() => makeWatcher({ trustedProxies: [entry] }), /trustedProxies/)
  })
}

test('checks the forwarded host', async () => {
  const app = makeWatcher(behindProxy, production)

  const seen = await visit(app, 'http://example.com/x', { 'x-forwarded-host': 'evil.test' }, proxy)

  assert.equal(seen.status, 400)
})

test('uses the first forwarded value', async () => {
  const headers = { 'x-forwarded-proto': 'https, http', 'x-forwarded-host': 'example.com, inner.test' }

  const seen = await visit(makeWatcher(behindProxy), 'http://127.0.0.1/x', headers, proxy)

  assert.equal(seen.url, 'https://example.com/x')
})

test('replaces the port with the host', async () => {
  const app = makeWatcher(behindProxy)
  const urlFor = async (host: string) => {
    const headers = { 'x-forwarded-proto': 'https', 'x-forwarded-host': host }
    return (await visit(app, 'http://127.0.0.1:8000/x?a=1', headers, proxy)).url
  }

  assert.equal(await urlFor('example.com'), 'https://example.com/x?a=1')
  assert.equal(await urlFor('example.com:8443'), 'https://example.com:8443/x?a=1')
})

test('ignores a forwarded value that is not valid', async () => {
  const app = makeWatcher(behindProxy)

  for (const host of ['bad host', 'evil.test/x', 'a@evil.test', 'evil.test:99999', '']) {
    const seen = await visit(app, 'http://example.com:8000/x', { 'x-forwarded-host': host }, proxy)
    assert.equal(seen.url, 'http://example.com:8000/x', host)
  }
  const seen = await visit(app, 'http://example.com/x', { 'x-forwarded-proto': 'ftp' }, proxy)
  assert.equal(seen.url, 'http://example.com/x')
})

test('keeps a header that the handler set', async () => {
  const { app } = makeApp({
    web: (route) => route.get('/', () => new Response('', { headers: { 'x-frame-options': 'DENY' } })),
  })

  const response = await app.handle(new Request('http://localhost/'))

  assert.equal(response.headers.get('x-frame-options'), 'DENY')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
})

test('adds the headers to a response that cannot be changed', async () => {
  const { app } = makeApp({ web: (route) => route.get('/', () => Response.redirect('http://localhost/x')) })

  const response = await app.handle(new Request('http://localhost/'))

  assert.equal(response.status, 302)
  assert.equal(response.headers.get('location'), 'http://localhost/x')
  assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
})

for (const entry of ['a b', 'http://example.org', 'a@example.org', '*', '.example.org', '*.*.example.org', '']) {
  test(`refuses a trusted host that is not a host name: "${entry}"`, () => {
    assert.throws(() => makeWatcher({ trustedHosts: [entry] }), /trustedHosts/)
  })
}
