import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inspect } from 'node:util'
import type { Settings } from '../src/settings.ts'
import { makeApp, temporaryFolder } from './helpers.ts'

function settingsOf(file: string | undefined, env: Record<string, string> = {}): Settings {
  const root = temporaryFolder(file === undefined ? {} : { '.env': file })
  return makeApp({ root, env }).app.settings
}

test('uses the defaults without any setting', () => {
  const { appUrl, ...others } = settingsOf(undefined)

  assert.equal(appUrl.origin, 'http://localhost')
  assert.deepEqual(others, {
    appName: 'Wyvern',
    appEnv: 'production',
    appKey: undefined,
    appDebug: false,
    databaseUrl: undefined,
    serverHost: '127.0.0.1',
    serverPort: 8000,
    serverShutdownTimeout: 20,
  })
})

test('reads .env', () => {
  assert.equal(settingsOf('APP_NAME="My App"').appName, 'My App')
})

test('lets the environment win over .env', () => {
  assert.equal(settingsOf('APP_NAME=file', { APP_NAME: 'host' }).appName, 'host')
})

test('treats an empty value as not set', () => {
  assert.equal(settingsOf('APP_KEY=').appKey, undefined)
  assert.equal(settingsOf('APP_NAME=').appName, 'Wyvern')
  assert.equal(settingsOf('APP_NAME=file', { APP_NAME: '' }).appName, 'Wyvern')
})

test('does not read the next line as the value of a key with only a space', () => {
  for (const file of ['APP_KEY= \nAPP_NAME=x\n', 'APP_KEY=\t\r\nAPP_NAME=x\r\n', 'export APP_KEY = \n\nAPP_NAME=x']) {
    const { appKey, appName } = settingsOf(file)
    assert.deepEqual({ appKey, appName }, { appKey: undefined, appName: 'x' }, JSON.stringify(file))
  }
})

const wrongValues: [key: string, value: string][] = [
  ['APP_DEBUG', 'yes'],
  ['SERVER_PORT', '80a'],
  ['SERVER_PORT', '70000'],
  ['SERVER_PORT', '"  "'],
  ['SERVER_SHUTDOWN_TIMEOUT', 'x'],
  ['SERVER_SHUTDOWN_TIMEOUT', '2147484'],
  ['APP_URL', 'example'],
  ['APP_URL', 'localhost:8000'],
]

for (const [key, value] of wrongValues) {
  test(`names the key of a wrong value: ${key}=${value}`, () => {
    assert.throws(() => settingsOf(`${key}=${value}`), new RegExp(key))
  })
}

const wrongDatabaseUrls = [
  'blog',
  'mysql://a:secret-42@h/b',
  'postgres://a:secret-42@h',
  'postgres://a:secret-42@[bad/db',
  'postgres://a:secret-42@h/db?port=abc',
  'postgres://a:secret-42#x@h/b',
  'postgres://a:42/secret-42@h/db',
  'postgres://a:42/secret-42?x@h/db',
  'postgres://a:42/secret-42#x@h/db',
  'postgres://a:secret-42@h/db?application_name=x@y',
]

test('names DATABASE_URL without its value', () => {
  for (const url of wrongDatabaseUrls) {
    assert.throws(
      () => settingsOf(undefined, { DATABASE_URL: url }),
      (error: Error) => {
        assert.match(error.message, /DATABASE_URL.*postgres:\/\//)
        assert.doesNotMatch(inspect(error), /secret-42/)
        return true
      },
      url,
    )
  }
})

test('says how to write an @ in DATABASE_URL', () => {
  const url = 'postgres://a:secret-42@h/db?application_name=x@y'

  assert.throws(() => settingsOf(undefined, { DATABASE_URL: url }), /%40/)
})

test('accepts a database URL with options', () => {
  for (const url of ['postgres://a:b@h/db?sslmode=disable', 'postgres://a:b@h/db?application_name=x%40y']) {
    assert.equal(settingsOf(undefined, { DATABASE_URL: url }).databaseUrl, url)
  }
})

test('stops when .env cannot be read', () => {
  const root = temporaryFolder({ '.env/file': '' })

  assert.throws(() => makeApp({ root }), /EISDIR/)
})

test('does not change process.env', () => {
  const before = process.env.APP_NAME

  settingsOf('APP_NAME=file')

  assert.equal(process.env.APP_NAME, before)
})
