import assert from 'node:assert/strict'
import { AsyncResource } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { beforeEach, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { db } from '../src/database/db.ts'
import type { Handler } from '../src/routing.ts'
import { runInScope } from '../src/scope.ts'
import { databaseApp, ownDatabase, runningSleeps } from './database.ts'
import { errorOf, eventually, send } from './helpers.ts'

const DEADLINE_LINE = 'GET / took longer than 80 ms.'
const WAITING =
  'A query is waiting for a nested transaction to end. Does that transaction wait for work of its outer transaction?'

const { url, client } = await ownDatabase()
await client.query('create table t (name text primary key)')

beforeEach(async () => {
  await client.query('truncate t')
})

const put = (name: string) => db.sql`insert into t values (${name})`

async function names(): Promise<string[]> {
  const { rows } = await client.query('select name from t order by name')
  return rows.map(({ name }) => name)
}

function appWith(handler: Handler, { limit = 80, databaseUrl = url } = {}) {
  const { app, logs } = databaseApp(databaseUrl, { web: (route) => route.get('/', handler).timeout(limit) })
  return { app, messages: () => logs.map(({ message }) => message) }
}

async function assertStopsWithin(milliseconds: number, answer: Promise<Response>): Promise<void> {
  const begin = performance.now()
  assert.equal((await answer).status, 503)
  const duration = performance.now() - begin
  assert.ok(duration < milliseconds, `The answer took ${duration} ms.`)
}

const hasNoSleep = async () => (await runningSleeps(client)) === 0

test('leaves no row of a transaction that passes its deadline', async () => {
  const lateError = Promise.withResolvers<Error>()
  const { app } = appWith(async () => {
    await db.transaction(async () => {
      await put('a')
      await wait(150)
      const late = put('b')
      lateError.resolve(errorOf(late))
      await late
    })
    return new Response('ok')
  })

  assert.equal((await send(app, '/')).status, 503)
  await wait(200)

  assert.deepEqual(await names(), [])
  assert.equal((await lateError.promise).message, 'Service Unavailable')
})

test('cancels a running query', async () => {
  const sleep = appWith(async () => {
    await db.sql`select pg_sleep(3)`
    return new Response('ok')
  })
  await assertStopsWithin(600, send(sleep.app, '/'))
  await eventually(hasNoSleep)

  const slowWrite = appWith(async () => {
    await db.transaction(() => db.sql`insert into t select 'w' from pg_sleep(1)`)
    return new Response('ok')
  })
  await assertStopsWithin(600, send(slowWrite.app, '/'))
  await eventually(hasNoSleep)
  await wait(1200)
  assert.deepEqual(await names(), [])
})

test('does not start a transaction that got its connection too late', async () => {
  let hasStarted = false
  const { app } = databaseApp(url, {
    web(route) {
      route
        .get('/hold', async () => {
          await db.sql`select pg_sleep(0.3)`
          return new Response('ok')
        })
        .timeout(0)
      route
        .get('/', async () => {
          await db.transaction(async () => {
            hasStarted = true
          })
          return new Response('ok')
        })
        .timeout(80)
    },
  })
  const holders = Array.from({ length: 10 }, () => send(app, '/hold'))
  await eventually(async () => (await runningSleeps(client)) === 10)

  assert.equal((await send(app, '/')).status, 503)
  for (const response of await Promise.all(holders)) assert.equal(response.status, 200)
  await wait(100)

  assert.equal(hasStarted, false)
})

test('does not commit when the deadline passes while a nested transaction ends', async () => {
  let outerHasReturned = false
  const { app } = appWith(async () => {
    const nestedHasWritten = Promise.withResolvers<void>()
    await db.transaction(async () => {
      await put('outer')
      const nested = db.transaction(async () => {
        await put('nested')
        nestedHasWritten.resolve()
        await wait(150)
      })
      nested.catch(() => {})
      await nestedHasWritten.promise
      outerHasReturned = true
    })
    return new Response('ok')
  })

  assert.equal((await send(app, '/')).status, 503)
  assert.equal(outerHasReturned, true)
  await wait(200)

  assert.deepEqual(await names(), [])
})

test('stops a response body at the deadline', async () => {
  async function* rows(seconds: number) {
    yield Buffer.from('first')
    await db.sql`select pg_sleep(${seconds})`
    yield Buffer.from(' last')
  }

  const slow = appWith(() => new Response(rows(3)))
  const begin = performance.now()
  const response = await send(slow.app, '/')
  assert.equal(response.status, 200)
  const reader = (response.body as ReadableStream<Uint8Array>).getReader()
  assert.equal(Buffer.from((await reader.read()).value ?? []).toString(), 'first')
  await errorOf(reader.read())
  assert.ok(performance.now() - begin < 600)
  await eventually(hasNoSleep)
  assert.deepEqual(slow.messages(), [DEADLINE_LINE])

  async function* rowsThatWait() {
    yield Buffer.from('first')
    await wait(1000)
  }
  const waiting = await send(appWith(() => new Response(rowsThatWait())).app, '/')
  const beginOfWait = performance.now()
  await errorOf(waiting.text())
  assert.ok(performance.now() - beginOfWait < 600)

  const unlimited = appWith(() => new Response(rows(0.15)), { limit: 0 })
  assert.equal(await (await send(unlimited.app, '/')).text(), 'first last')

  const quick = appWith(() => new Response(rows(0)))
  assert.equal(await (await send(quick.app, '/')).text(), 'first last')
  await wait(180)
  assert.deepEqual(quick.messages(), [])
})

test('stops a request when the time of the scope around it is over', async () => {
  const { app } = appWith(
    async () => {
      await db.sql`select pg_sleep(3)`
      return new Response('ok')
    },
    { limit: 5000 },
  )

  const begin = performance.now()
  const response = await runInScope({ app, signal: AbortSignal.timeout(80) }, () => send(app, '/'))

  assert.equal(response.status, 500)
  assert.ok(performance.now() - begin < 600)
  await eventually(hasNoSleep)
})

test('names a deadlock with the outer transaction', async () => {
  const { app, messages } = appWith(async () => {
    await db.transaction(async () => {
      const putInOuter = AsyncResource.bind(() => put('a'))
      await db.transaction(() => putInOuter())
    })
    return new Response('ok')
  })

  assert.equal((await send(app, '/')).status, 503)

  await eventually(() => messages().includes(WAITING))
})

test('does not blame a nested transaction for slow queries', async () => {
  const { app, messages } = appWith(async () => {
    await db.transaction(() => Promise.all([1, 2, 3].map(() => db.sql`select pg_sleep(1)`)))
    return new Response('ok')
  })

  assert.equal((await send(app, '/')).status, 503)
  await eventually(hasNoSleep)

  assert.deepEqual(messages(), [DEADLINE_LINE])
})

test('answers in time when Postgres refuses the connection for the cancel', async (t) => {
  const role = `wyvern_limited_${randomBytes(4).toString('hex')}`
  await client.query(`create role ${role} login password '${role}' connection limit 1`)
  t.after(async () => {
    await client.query(`drop owned by ${role}`)
    await client.query(`drop role ${role}`)
  })
  await client.query(`grant insert on t to ${role}`)
  const limitedUrl = new URL(url)
  limitedUrl.username = role
  limitedUrl.password = role
  const { app } = appWith(
    async () => {
      await db.transaction(() => db.sql`insert into t select 'w' from pg_sleep(0.6)`)
      return new Response('ok')
    },
    { databaseUrl: limitedUrl.href },
  )

  await assertStopsWithin(400, send(app, '/'))
  await wait(1000)

  assert.deepEqual(await names(), [])
})

test('names the cancelled query that ended a transaction', async () => {
  const { app } = appWith(async () => {
    await db.sql`select pg_sleep(3)`
    return new Response('ok')
  })

  const outer = runInScope({ app }, () =>
    db.transaction(async () => {
      await put('a')
      assert.equal((await send(app, '/')).status, 503)
    }),
  )
  const error = await errorOf(outer)

  assert.equal(error.message, 'A query in this transaction failed, so Postgres saves none of its writes.')
  assert.equal(error.cause.status, 503)
  assert.deepEqual(await names(), [])
})

test('commits around a request that lost its own transaction', async () => {
  const { app } = appWith(async () => {
    await db.transaction(() => db.sql`select pg_sleep(3)`)
    return new Response('ok')
  })

  await runInScope({ app }, () =>
    db.transaction(async () => {
      await put('a')
      assert.equal((await send(app, '/')).status, 503)
    }),
  )

  assert.deepEqual(await names(), ['a'])
})

test('commits when a query gave up before it started', async () => {
  const { app } = appWith(async () => {
    await put('b')
    return new Response('ok')
  })

  await runInScope({ app }, () =>
    db.transaction(async () => {
      await put('a')
      const sleep = db.sql`select pg_sleep(0.3)`
      assert.equal((await send(app, '/')).status, 503)
      await sleep
    }),
  )

  assert.deepEqual(await names(), ['a'])
})

test('commits when the log of a timeout tries a query', async () => {
  const { app } = appWith(async () => {
    await wait(300)
    return new Response('ok')
  })
  let audit: Promise<Error> | undefined
  app.system.log = () => {
    audit = errorOf(put('audit'))
  }

  await runInScope({ app }, () =>
    db.transaction(async () => {
      await put('a')
      assert.equal((await send(app, '/')).status, 503)
    }),
  )

  assert.equal((await audit)?.message, 'Service Unavailable')
  assert.deepEqual(await names(), ['a'])
})

test('logs a HEAD that passes its deadline before its answer', async () => {
  const { app, messages } = appWith(async () => {
    await wait(150)
    return new Response('ok')
  })

  assert.equal((await send(app, '/', { method: 'HEAD' })).status, 503)

  assert.deepEqual(messages(), [DEADLINE_LINE])
})

test('limits the cleanup behind a HEAD', async () => {
  const { app, messages } = appWith(
    () =>
      new Response(
        new ReadableStream({
          async cancel() {
            await db.sql`select pg_sleep(3)`
          },
        }),
      ),
    // Long enough for the sleep to reach Postgres on a busy machine.
    { limit: 1000 },
  )

  assert.equal((await send(app, '/', { method: 'HEAD' })).status, 200)
  await eventually(async () => !(await hasNoSleep()))
  await eventually(hasNoSleep, 1500)

  assert.deepEqual(messages(), [])
})
