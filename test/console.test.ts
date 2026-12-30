import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { Agent, request as httpRequest } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { connect, createServer } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { text } from 'node:stream/consumers'
import { setTimeout as wait } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import { ownDatabase } from './database.ts'
import { eventually, temporaryFolder } from './helpers.ts'

const FIXTURE = join(import.meta.dirname, 'fixtures/main.ts')
const KEY = `base64:${Buffer.alloc(32).toString('base64')}`
const TWO_MIB = 2_097_152

interface StartOptions {
  env?: Record<string, string>
  files?: Record<string, string>
}

function start(t: TestContext, args: string[], { env = {}, files }: StartOptions = {}) {
  const folder = temporaryFolder(files)
  const child = spawn(process.execPath, [FIXTURE, ...args], { cwd: folder, env: { PATH: process.env.PATH, ...env } })
  t.after(() => child.kill('SIGKILL'))

  const output = { stdout: '', stderr: '' }
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output.stdout += chunk))
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output.stderr += chunk))
  const exited = once(child, 'close').then(([status, signal]) => ({ status, signal }))

  const printed = async (part: string) => {
    while (!output.stdout.includes(part)) {
      if (child.exitCode !== null) throw new Error(`The process ended before it printed "${part}": ${output.stderr}`)
      await wait(5)
    }
  }
  return { child, folder, output, exited, printed }
}

async function startServer(t: TestContext, env: Record<string, string> = {}, args = ['serve'], files = {}) {
  const server = start(t, args, { env: { APP_ENV: 'local', APP_KEY: KEY, SERVER_PORT: '0', ...env }, files })
  await server.printed('\n')
  const [, address, port] = /^Server running on (http:\/\/127\.0\.0\.1:(\d+))\n/.exec(server.output.stdout) ?? []
  assert.ok(address, server.output.stdout)
  return { ...server, address, port: Number(port) }
}

async function readText(url: string, init?: RequestInit): Promise<string> {
  return (await fetch(url, init)).text()
}

/** Sends the text over a plain socket and returns everything that comes back. */
async function sendRaw(port: number, message: string): Promise<string> {
  const socket = connect(port, '127.0.0.1')
  socket.end(message)
  return text(socket)
}

async function postBody(port: number, body: string, headers: Record<string, string | number>): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>()
  const outgoing = httpRequest({
    port,
    host: '127.0.0.1',
    path: '/echo',
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
  })
  outgoing.on('response', (response) => resolve(response.resume().statusCode ?? 0))
  outgoing.on('error', reject)
  outgoing.end(body)
  return promise
}

async function secondsUntil(event: Promise<unknown>): Promise<number> {
  const begin = performance.now()
  await event
  return (performance.now() - begin) / 1000
}

function assertBetween(value: number, lowest: number, highest: number): void {
  assert.ok(value >= lowest && value <= highest, `${value} is not from ${lowest} to ${highest}`)
}

test('serves over HTTP', async (t) => {
  const { address } = await startServer(t)

  assert.equal(await readText(address), 'ok')
})

test('serves when no command is given', async (t) => {
  const { address } = await startServer(t, {}, [])

  assert.equal(await readText(address), 'ok')
})

test('prefers the environment to .env', async (t) => {
  const { address } = await startServer(t, { APP_NAME: 'host' }, ['serve'], { '.env': 'APP_NAME=file' })

  assert.equal(await readText(`${address}/name`), 'host')
})

for (const key of [undefined, 'base64:abc', 'base64:!!!', Buffer.alloc(32).toString('base64')]) {
  test(`needs a key to serve: ${key}`, async (t) => {
    const env = { SERVER_PORT: '0', ...(key === undefined ? {} : { APP_KEY: key }) }
    const { exited, output } = start(t, ['serve'], { env })

    assert.equal((await exited).status, 1)
    assert.match(output.stderr, /node main\.ts key:generate/)
    assert.doesNotMatch(output.stderr, /\n\s+at /)
  })
}

test('goes on after a rejected promise', async (t) => {
  const { address, output } = await startServer(t)

  await readText(`${address}/late`)

  assert.equal(await readText(address), 'ok')
  assert.match(output.stderr, /nobody waits for this/)
})

test('gives a handler a native request', async (t) => {
  const { address } = await startServer(t)

  assert.equal(await readText(`${address}/raw?a=1`), `${address}/raw?a=1`)
  assert.match(await readText(`${address}/url`, { headers: { 'x-forwarded-proto': 'https' } }), /^https:/)
})

test('answers TRACE itself', async (t) => {
  const { port } = await startServer(t)

  assert.match(await sendRaw(port, 'TRACE / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 501 /)
})

test('sends no body for HEAD', async (t) => {
  const { port } = await startServer(t)
  const head = (path: string) => sendRaw(port, `HEAD ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`)

  assert.match(await head('/'), /^HTTP\/1\.1 200 [^]*\r\n\r\n$/)
  assert.match(await head('/missing'), /^HTTP\/1\.1 404 [^]*\r\n\r\n$/)
})

test('limits a body over HTTP', async (t) => {
  const { port, output } = await startServer(t)
  const bodyOf = (size: number) => `{"a":"${'x'.repeat(size - '{"a":""}'.length)}"}`
  const chunked = { 'transfer-encoding': 'chunked' }

  assert.equal(await postBody(port, bodyOf(TWO_MIB + 1), { 'content-length': TWO_MIB + 1 }), 413)
  assert.equal(await postBody(port, bodyOf(TWO_MIB + 1), chunked), 413)
  assert.doesNotMatch(output.stdout, /echo read/)

  assert.equal(await postBody(port, bodyOf(TWO_MIB), { 'content-length': TWO_MIB }), 200)
  assert.equal(await postBody(port, bodyOf(TWO_MIB), chunked), 200)
})

test('does not log a client that leaves during an upload', async (t) => {
  const { address, port, output, printed } = await startServer(t)
  const socket = connect(port, '127.0.0.1')
  socket.write('POST /echo HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"a":')
  await printed('echo started')

  socket.destroy()
  await wait(100)

  assert.equal(await readText(address), 'ok')
  assert.equal(output.stderr, '')
  assert.doesNotMatch(output.stdout, /echo read/)
})

test('finishes a request after SIGTERM', async (t) => {
  const { child, port, printed, exited } = await startServer(t)
  const agent = new Agent({ keepAlive: true })
  t.after(() => agent.destroy())
  const outgoing = httpRequest({ port, host: '127.0.0.1', path: '/slow', agent }).end()
  const answered = once(outgoing, 'response') as Promise<[IncomingMessage]>
  const [socket] = (await once(outgoing, 'socket')) as [Socket]
  const connectionClosed = once(socket, 'close')
  await printed('slow started')

  child.kill('SIGTERM')
  const ended = secondsUntil(exited)

  await wait(100)
  await assert.rejects(once(connect(port, '127.0.0.1'), 'connect'), { code: 'ECONNREFUSED' })
  const [response] = await answered
  assert.equal(response.headers.connection, 'close')
  assert.equal(await text(response), 'done')
  await connectionClosed
  assertBetween(await ended, 0, 2)
  assert.deepEqual(await exited, { status: 0, signal: null })
})

test('answers every request of busy connections while it stops', async (t) => {
  const { child, port, exited } = await startServer(t)
  const failures: string[] = []
  let answered = 0
  const visitAgainAndAgain = async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    t.after(() => agent.destroy())
    while (true) {
      const outgoing = httpRequest({ port, host: '127.0.0.1', path: '/slow', agent }).end()
      try {
        const [response] = (await once(outgoing, 'response')) as [IncomingMessage]
        await text(response)
        answered++
      } catch (error) {
        failures.push((error as NodeJS.ErrnoException).code ?? String(error))
        return
      }
    }
  }
  const visitors = Array.from({ length: 20 }, visitAgainAndAgain)
  while (answered < 20) await wait(5)

  child.kill('SIGTERM')

  assertBetween(await secondsUntil(exited), 0, 2)
  await Promise.all(visitors)
  assert.deepEqual(new Set(failures), new Set(['ECONNREFUSED']))
})

test('keeps the scope open until the response is sent', async (t) => {
  const { url } = await ownDatabase()
  const { child, address, exited } = await startServer(t, { DATABASE_URL: url })

  assert.equal(await readText(`${address}/stream`), '1')

  child.kill('SIGTERM')
  assertBetween(await secondsUntil(exited), 0, 2)
  assert.deepEqual(await exited, { status: 0, signal: null })
})

test('stops waiting after the limit', async (t) => {
  const { child, address, printed, exited, output } = await startServer(t, { SERVER_SHUTDOWN_TIMEOUT: '1' })
  const cut = assert.rejects(readText(`${address}/hang`))
  await printed('hang started')

  child.kill('SIGTERM')

  assertBetween(await secondsUntil(exited), 1, 3)
  await cut
  assert.deepEqual(await exited, { status: 0, signal: null })
  assert.match(output.stderr, /in progress/)
})

test('stops after the limit when the client is gone', async (t) => {
  const { child, port, printed, exited } = await startServer(t, { SERVER_SHUTDOWN_TIMEOUT: '1' })
  const socket = connect(port, '127.0.0.1')
  socket.write('GET /hang HTTP/1.1\r\nHost: localhost\r\n\r\n')
  await printed('hang started')
  socket.destroy()
  await once(socket, 'close')

  child.kill('SIGTERM')

  assertBetween(await secondsUntil(exited), 1, 3)
  assert.deepEqual(await exited, { status: 0, signal: null })
})

test('ends at once on a second signal', async (t) => {
  const { child, port, address, printed, exited } = await startServer(t)
  const cut = assert.rejects(readText(`${address}/hang`))
  await printed('hang started')

  child.kill('SIGTERM')
  await wait(100)
  await assert.rejects(once(connect(port, '127.0.0.1'), 'connect'), { code: 'ECONNREFUSED' })
  child.kill('SIGINT')

  assertBetween(await secondsUntil(exited), 0, 1)
  await cut
})

test('says that the port is in use', async (t) => {
  const { port } = await startServer(t)
  const { exited, output } = start(t, ['serve'], { env: { APP_KEY: KEY, SERVER_PORT: String(port) } })

  assert.equal((await exited).status, 1)
  assert.ok(output.stderr.includes(`127.0.0.1:${port}`))
  assert.match(output.stderr, /is already in use/)
  assert.doesNotMatch(output.stderr, /\n\s+at /)
})

test('lists the routes', async (t) => {
  const { exited, output } = start(t, ['route:list'])

  assert.equal((await exited).status, 0)
  const lines = output.stdout.split('\n')
  assert.ok(lines.some((line) => /^GET +\/ +home +timing$/.test(line)), output.stdout)
  assert.ok(lines.some((line) => /^GET +\/api\/version$/.test(line)), output.stdout)
})

async function generateKey(t: TestContext, options: StartOptions) {
  const { folder, exited, output } = start(t, ['key:generate'], options)
  const { status } = await exited
  const path = join(folder, '.env')
  return { status, output, path, file: existsSync(path) ? readFileSync(path, 'utf8') : undefined }
}

const NEW_KEY = 'APP_KEY=base64:[A-Za-z0-9+/]{43}='

test('writes a key', async (t) => {
  const { status, file } = await generateKey(t, { files: { '.env': 'APP_NAME=x\nAPP_KEY=\n# end\n' } })

  assert.equal(status, 0)
  assert.match(file ?? '', new RegExp(`^APP_NAME=x\n${NEW_KEY}\n# end\n$`))
})

test('writes a key where the file has only a space', async (t) => {
  const { status, file } = await generateKey(t, { files: { '.env': 'APP_KEY= \nAPP_NAME= \nAPP_DEBUG=true\n' } })

  assert.equal(status, 0)
  assert.match(file ?? '', new RegExp(`^${NEW_KEY}\nAPP_NAME= \nAPP_DEBUG=true\n$`))
})

test('writes another key each time', async (t) => {
  const [first, second] = await Promise.all([generateKey(t, {}), generateKey(t, {})])

  assert.notEqual(first.file, second.file)
})

test('adds a missing key', async (t) => {
  const { status, file } = await generateKey(t, { files: { '.env': 'APP_NAME=x' } })

  assert.equal(status, 0)
  assert.match(file ?? '', new RegExp(`^APP_NAME=x\n${NEW_KEY}\n$`))
})

test('creates .env from .env.example', async (t) => {
  const copied = await generateKey(t, { files: { '.env.example': 'APP_NAME=x\nAPP_KEY=\n' } })
  assert.equal(copied.status, 0)
  assert.match(copied.file ?? '', new RegExp(`^APP_NAME=x\n${NEW_KEY}\n$`))
  assert.equal(statSync(copied.path).mode & 0o777, 0o600)

  const alone = await generateKey(t, {})
  assert.equal(alone.status, 0)
  assert.match(alone.file ?? '', new RegExp(`^${NEW_KEY}\n$`))
})

test('keeps an existing key', async (t) => {
  const environments: Record<string, string>[] = [{}, { APP_KEY: '' }]
  for (const file of [`APP_KEY=${KEY}\n`, 'export APP_KEY = "x"\n']) {
    for (const env of environments) {
      const result = await generateKey(t, { files: { '.env': file }, env })
      assert.equal(result.status, 1)
      assert.equal(result.file, file)
      assert.match(result.output.stderr, /APP_KEY/)
    }
  }
})

test('looks only at the file', async (t) => {
  const { status, file } = await generateKey(t, { files: { '.env': 'APP_KEY=\n' }, env: { APP_KEY: KEY } })

  assert.equal(status, 0)
  assert.match(file ?? '', new RegExp(`^${NEW_KEY}\n$`))
})

test('does not break another value', async (t) => {
  const before = 'TEXT="one\nAPP_KEY=\ntwo"\n'
  assert.equal(parseEnv(before).TEXT, 'one\nAPP_KEY=\ntwo')

  const { status, file, output } = await generateKey(t, { files: { '.env': before } })

  assert.equal(status, 1)
  assert.equal(file, before)
  assert.match(output.stderr, new RegExp(NEW_KEY))
})

test('names the commands after an unknown one', async (t) => {
  for (const name of ['nope', 'constructor']) {
    const { exited, output } = start(t, [name])

    assert.equal((await exited).status, 1)
    const commands = ['serve', 'route:list', 'key:generate', 'migrate', 'db:seed', 'test']
    assert.ok(output.stderr.includes(`The commands are: ${commands.join(', ')}.`), output.stderr)
  }
})

test('asks for an equals sign before a pattern', async (t) => {
  const files = { 'tests/a.test.ts': "import { test } from 'node:test'\ntest('foo', () => {})" }
  for (const [option, args] of Object.entries({
    '--test-name-pattern': ['--test-name-pattern', 'foo'],
    '--test-skip-pattern': ['tests/a.test.ts', '--test-skip-pattern', 'foo'],
  })) {
    const { exited, output } = start(t, ['test', ...args], { files })

    assert.equal((await exited).status, 1)
    assert.equal(output.stderr, `Give ${option} its pattern after an equals sign, such as ${option}=word.\n`)
    assert.equal(output.stdout, '')
  }
})

const SLOW_FILES = {
  'a file that handles the signal': {
    options: [],
    work: "process.on('SIGTERM', () => {}); socket.write('ready'); await wait(10_000)",
  },
  'a file that blocks the runner': {
    options: ['--test-isolation=none'],
    work: "socket.write('ready'); const end = Date.now() + 10_000; while (Date.now() < end);",
  },
}

// The two limits for the end of the processes are together shorter than the slow test, so it fails when that test ends
// by itself, and a process that is left after a failure ends soon.
describe('stops the tests', { concurrency: true }, () => {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    for (const [name, { options, work }] of Object.entries(SLOW_FILES)) {
      test(`stops ${name} on ${signal}`, async (t) => {
        const server = createServer().listen(0, '127.0.0.1')
        t.after(() => server.close())
        await once(server, 'listening')
        const { port } = server.address() as AddressInfo
        const files = {
          'tests/slow.test.ts': `
            import { once } from 'node:events'
            import { connect } from 'node:net'
            import { test } from 'node:test'
            import { setTimeout as wait } from 'node:timers/promises'
            test('is slow', async () => {
              const socket = connect(${port}, '127.0.0.1')
              await once(socket, 'connect')
              ${work}
            })
          `,
        }
        const { child } = start(t, ['test', ...options], { files })
        const [socket] = (await once(server, 'connection')) as [Socket]
        // A signal before the slow work would end the file in any case.
        await once(socket, 'data', { signal: AbortSignal.timeout(5000) })
        socket.resume()

        child.kill(signal)

        // Not `exited`: it waits for every process that holds the output, and has no limit of its own.
        await eventually(() => child.exitCode !== null || child.signalCode !== null, 3000)
        assert.equal(child.exitCode, 1)
        // The socket closes when the process of the file has ended. Its process id can stay in use after that.
        await eventually(() => socket.closed, 2000)
      })
    }
  }
})
