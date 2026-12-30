import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import type { UnderlyingDefaultSource } from 'node:stream/web'
import { beforeEach, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { sql } from 'kysely'
import pg from 'pg'
import {
  connect,
  connectionOptions,
  currentDatabase,
  databaseOf,
  databaseOn,
  openDatabase,
} from '../src/database/connection.ts'
import { db, isUniqueViolation } from '../src/database/db.ts'
import type { Request } from '../src/request.ts'
import type { Handler } from '../src/routing.ts'
import { runInScope } from '../src/scope.ts'
import { databaseApp, inCommand, ownDatabase, recordStatements } from './database.ts'
import { errorOf, eventually, makeApp, send } from './helpers.ts'

const CREATE_TABLE = 'create table t (name text primary key)'
const ENDED_TRANSACTION = /^This query belongs to a transaction that already ended\. Is an `await` missing\?$/
const ENDED_SCOPE =
  /^This query belongs to a request, a command or a test that already ended\. Is an `await` missing\?$/
const WAITING =
  'A query is waiting for a nested transaction to end. Does that transaction wait for work of its outer transaction?'

const { url, client } = await ownDatabase()
await client.query(CREATE_TABLE)
const { app, logs } = databaseApp(url)

beforeEach(async () => {
  await client.query('truncate t')
  logs.length = 0
})

const put = (name: string) => db.sql`insert into t values (${name})`
const putTwice = async (name: string) => {
  await put(name)
  await put(name).catch(() => {})
}

async function names(from = client): Promise<string[]> {
  const { rows } = await from.query('select name from t order by name')
  return rows.map(({ name }) => name)
}

function appWith(handler: Handler, databaseUrl = url) {
  return databaseApp(databaseUrl, { web: (route) => route.get('/', handler) }).app
}

async function endOtherConnections(): Promise<void> {
  await client.query(`
    select pg_terminate_backend(pid) from pg_stat_activity
    where datname = current_database() and pid <> pg_backend_pid()
  `)
}

test('runs SQL with parameters', async () => {
  const rows = await inCommand(app, () => db.sql<{ n: number }>`select ${"a'b"}::text as t, 1 as n`)

  assert.deepEqual(rows, [{ t: "a'b", n: 1 }])
})

test('sends every value as a parameter', async (t) => {
  const statements = recordStatements(t)

  await inCommand(app, () => db.sql`select ${sql`40 + 2`}::text as t`)

  assert.ok(statements.includes('select $1::text as t'), statements.join('\n'))
  assert.ok(!statements.some((statement) => statement.includes('40 + 2')))
})

test('names a query that runs outside a scope', async () => {
  for (const query of [db.sql`select 1`, db.transaction(async () => {})]) {
    assert.match((await errorOf(query)).message, /request.*command.*test/)
  }
})

test('says that DATABASE_URL is missing', async () => {
  const { app: appWithoutDatabase } = makeApp({ web: (route) => route.get('/', () => new Response('ok')) })

  assert.equal((await send(appWithoutDatabase, '/')).status, 200)
  const error = await errorOf(inCommand(appWithoutDatabase, () => db.sql`select 1`))
  assert.match(error.message, /DATABASE_URL/)
})

test('rolls back the writes of the functions that it called', async () => {
  const problem = new Error('no')
  const createA = () => put('a')

  const error = await errorOf(
    inCommand(app, () =>
      db.transaction(async () => {
        await createA()
        throw problem
      }),
    ),
  )

  assert.equal(error, problem)
  assert.deepEqual(await names(), [])
})

test('keeps the outer writes when an inner transaction fails', async () => {
  const problem = new Error('no')

  await inCommand(app, () =>
    db.transaction(async () => {
      await put('a')
      const inner = db.transaction(async () => {
        await put('b')
        throw problem
      })
      assert.equal(await errorOf(inner), problem)
      await put('c')
    }),
  )

  assert.deepEqual(await names(), ['a', 'c'])
})

test('keeps every row of a parallel nested transaction', async () => {
  const results = await inCommand(app, () =>
    db.transaction(() =>
      Promise.allSettled([
        db.transaction(async () => {
          await put('keep')
          await wait(40)
          await put('keep2')
        }),
        db.transaction(async () => {
          await wait(10)
          await put('drop')
          throw new Error('no')
        }),
      ]),
    ),
  )

  assert.deepEqual(
    results.map(({ status }) => status),
    ['fulfilled', 'rejected'],
  )
  assert.deepEqual(await names(), ['keep', 'keep2'])
})

test('keeps a query beside a failing nested transaction', async () => {
  const results = await inCommand(app, () =>
    db.transaction(() =>
      Promise.allSettled([
        db.transaction(async () => {
          await put('child')
          await wait(30)
          throw new Error('no')
        }),
        wait(10).then(() => put('parent')),
      ]),
    ),
  )

  assert.deepEqual(
    results.map(({ status }) => status),
    ['rejected', 'fulfilled'],
  )
  assert.deepEqual(await names(), ['parent'])
})

test('refuses a query after its transaction ended', async () => {
  let late: Promise<Error> | undefined
  const leaveQueryBehind = () => {
    late = errorOf(wait(20).then(() => put('late')))
  }

  await inCommand(app, async () => {
    await db.transaction(async () => leaveQueryBehind())
    assert.match((await late)?.message ?? '', ENDED_TRANSACTION)
  })
  assert.deepEqual(await names(), [])

  await inCommand(app, () =>
    db.transaction(async () => {
      await db.transaction(async () => {
        await put('a')
        leaveQueryBehind()
      })
      await put('b')
      assert.match((await late)?.message ?? '', ENDED_TRANSACTION)
    }),
  )
  assert.deepEqual(await names(), ['a', 'b'])

  await inCommand(app, () =>
    db.transaction(async () => {
      const inner = db.transaction(async () => {
        await put('rolled back')
        leaveQueryBehind()
        throw new Error('no')
      })
      await errorOf(inner)
      await put('c')
      assert.match((await late)?.message ?? '', ENDED_TRANSACTION)
    }),
  )
  assert.deepEqual(await names(), ['a', 'b', 'c'])
})

test('refuses a query of a nested transaction after the outer one ended', async () => {
  const hasStarted = Promise.withResolvers<void>()
  let nested: Promise<Error> | undefined

  await inCommand(app, () =>
    db.transaction(async () => {
      await put('outer')
      const work = db.transaction(async () => {
        await put('nested')
        hasStarted.resolve()
        await wait(20)
        await put('late')
      })
      nested = errorOf(work)
      await hasStarted.promise
    }),
  )

  assert.match((await nested)?.message ?? '', ENDED_TRANSACTION)
  assert.deepEqual(await names(), ['outer'])
})

test('keeps the order when a waiting query gives up', async () => {
  await inCommand(app, () =>
    db.transaction(async () => {
      const nested = db.transaction(async () => {
        await put('nested')
        await wait(60)
        throw new Error('no')
      })
      const impatient = runInScope({ app, signal: AbortSignal.timeout(20) }, () => put('impatient'))
      const patient = put('patient')
      await Promise.all([errorOf(nested), errorOf(impatient), patient])
    }),
  )

  assert.deepEqual(await names(), ['patient'])
})

test('refuses a query after its request ended', async () => {
  const leftBehind: ((responseIsRead: Promise<void>) => Promise<unknown>)[] = [
    () => wait(20).then(() => put('late')),
    (responseIsRead) =>
      db.transaction(async () => {
        await responseIsRead
        await put('late')
      }),
    (responseIsRead) =>
      db.transaction(async () => {
        await put('late')
        await responseIsRead
      }),
  ]

  for (const start of leftBehind) {
    const responseIsRead = Promise.withResolvers<void>()
    let late: Promise<Error> | undefined
    const response = await send(
      appWith(() => {
        late = errorOf(start(responseIsRead.promise))
        return new Response('ok')
      }),
      '/',
    )
    assert.equal(await response.text(), 'ok')
    responseIsRead.resolve()

    assert.match((await late)?.message ?? '', ENDED_SCOPE)
    assert.deepEqual(await names(), [])
  }
})

test('runs a query of a response body in the scope of its request', async () => {
  const readNumber = async () => {
    const [row] = await db.sql<{ n: number }>`select 1 as n`
    return Buffer.from(String(row?.n))
  }
  const pullOnce: UnderlyingDefaultSource<Buffer> = {
    async pull(controller) {
      controller.enqueue(await readNumber())
      controller.close()
    },
  }
  const bodies = [
    async function* () {
      yield await readNumber()
    },
    () => new ReadableStream(pullOnce, { highWaterMark: 0 }),
    () => new ReadableStream(pullOnce),
  ]

  for (const makeBody of bodies) {
    const bodyIsRead = Promise.withResolvers<void>()
    let late: Promise<Error> | undefined
    const response = await send(
      appWith(() => {
        late = errorOf(bodyIsRead.promise.then(() => put('late')))
        return new Response(makeBody())
      }),
      '/',
    )
    assert.equal(await response.text(), '1')
    bodyIsRead.resolve()
    assert.match((await late)?.message ?? '', ENDED_SCOPE)
  }
  assert.deepEqual(await names(), [])
})

/** A handler that leaves a transaction behind. The transaction has written, and it returns when `finish` is called. */
function leaveTransactionBehind(makeResponse: () => Response) {
  const hasWritten = Promise.withResolvers<void>()
  const mayReturn = Promise.withResolvers<void>()
  const late = Promise.withResolvers<Error>()
  const handler = async () => {
    const transaction = db.transaction(async () => {
      await put('late')
      hasWritten.resolve()
      await mayReturn.promise
    })
    late.resolve(errorOf(transaction))
    await hasWritten.promise
    return makeResponse()
  }
  return { handler, finish: mayReturn.resolve, error: late.promise }
}

test('lets a cancelled body clean up', async () => {
  const mayCleanUp = Promise.withResolvers<void>()
  async function* rows() {
    try {
      yield Buffer.from('first')
      await mayCleanUp.promise
    } finally {
      await put('left')
    }
  }
  const transaction = leaveTransactionBehind(() => new Response(rows()))
  const response = await send(appWith(transaction.handler), '/')
  const reader = (response.body as ReadableStream<Uint8Array>).getReader()
  await reader.read()
  const nextRead = reader.read()
  // A live stream is nearly always waiting for its next part when its client leaves.
  await wait(10)

  const cancelled = reader.cancel()
  transaction.finish()
  assert.match((await transaction.error).message, ENDED_SCOPE)
  mayCleanUp.resolve()
  await cancelled
  await nextRead

  assert.deepEqual(await names(), ['left'])
})

test('stops the work behind a HEAD while a clone of its response is held', async () => {
  let clone: Response | undefined
  const transaction = leaveTransactionBehind(() => {
    const response = new Response('ok')
    clone = response.clone()
    return response
  })

  await send(appWith(transaction.handler), '/', { method: 'HEAD' })
  transaction.finish()

  assert.match((await transaction.error).message, ENDED_SCOPE)
  assert.deepEqual(await names(), [])
  assert.ok(clone)
})

test('lets the cancel of a stream clean up', async () => {
  const response = await send(
    appWith(
      () =>
        new Response(
          new ReadableStream({
            async cancel() {
              await wait(20)
              await put('left')
            },
          }),
        ),
    ),
    '/',
  )

  await response.body?.cancel()

  assert.deepEqual(await names(), ['left'])
})

test('finishes the work of a client that has gone', async () => {
  const visitor = new AbortController()
  const isAborted = ({ raw, signal }: Request) => ({ raw: raw.signal.aborted, request: signal.aborted })
  let seen: ReturnType<typeof isAborted> | undefined
  const handler: Handler = async (request) => {
    await db.transaction(async () => {
      await put('a')
      visitor.abort()
      seen = isAborted(request)
      await put('b')
    })
    return new Response('ok')
  }

  await send(appWith(handler), '/', { signal: visitor.signal })

  assert.deepEqual(seen, { raw: true, request: false })
  assert.deepEqual(await names(), ['a', 'b'])
})

test('joins a transaction only within its own application', async () => {
  const other = await ownDatabase()
  await other.client.query(CREATE_TABLE)
  const putX: Handler = async () => {
    await put('x')
    return new Response('ok')
  }
  const apps = [appWith(putX), appWith(putX, other.url)] as const

  await errorOf(
    inCommand(apps[0], () =>
      db.transaction(async () => {
        for (const each of apps) assert.equal((await send(each, '/')).status, 200)
        throw new Error('no')
      }),
    ),
  )

  assert.deepEqual(await names(), [])
  assert.deepEqual(await names(other.client), ['x'])
})

test('does not join a transaction on another database', async () => {
  const other = await ownDatabase()
  await other.client.query(CREATE_TABLE)
  const database = databaseOf(databaseApp(other.url).app)

  await errorOf(
    inCommand(app, () =>
      db.transaction(async () => {
        await runInScope({ app, database }, () => put('x'))
        throw new Error('no')
      }),
    ),
  )

  assert.deepEqual(await names(other.client), ['x'])
})

function assertReportsFailure(error: Error & { cause?: { code?: string } }): void {
  assert.match(error.message, /failed/)
  assert.equal(error.cause?.code, '23505')
}

test('does not report a success when a query failed', async () => {
  assertReportsFailure(await errorOf(inCommand(app, () => db.transaction(() => putTwice('a')))))
  assert.deepEqual(await names(), [])

  await inCommand(app, () =>
    db.transaction(async () => {
      await put('outer')
      assertReportsFailure(await errorOf(db.transaction(() => putTwice('a'))))
    }),
  )
  assert.deepEqual(await names(), ['outer'])

  const failsAtTheEnd = async () => {
    await put('a')
    put('a').catch(() => {})
  }
  assertReportsFailure(await errorOf(inCommand(app, () => db.transaction(failsAtTheEnd))))
  assert.deepEqual(await names(), ['outer'])
})

test('recognizes a unique violation', async () => {
  const error = await inCommand(app, async () => {
    await put('a')
    return errorOf(put('a'))
  })

  assert.equal(isUniqueViolation(error), true)
  assert.equal(isUniqueViolation(error, 't_pkey'), true)
  assert.equal(isUniqueViolation(error, 'other'), false)
  assert.equal(isUniqueViolation(new Error('x')), false)
  assert.equal(isUniqueViolation(undefined), false)
})

test('isolates each failed query in a transaction for tests', async () => {
  await inCommand(app, () =>
    currentDatabase().transactionForTest(async () => {
      await putTwice('a')
      assert.deepEqual(await db.sql`select name from t`, [{ name: 'a' }])

      assertReportsFailure(await errorOf(db.transaction(() => putTwice('b'))))
      assert.deepEqual(await db.sql`select name from t`, [{ name: 'a' }])
    }),
  )

  assert.deepEqual(await names(), [])
})

test('does not save the late transaction of a request in a transaction for tests', async () => {
  const transaction = leaveTransactionBehind(() => new Response('ok'))
  const appOfTest = appWith(transaction.handler)

  await inCommand(appOfTest, () =>
    currentDatabase().transactionForTest(async () => {
      await (await send(appOfTest, '/')).text()
      transaction.finish()
      assert.match((await transaction.error).message, ENDED_SCOPE)
      assert.deepEqual(await db.sql`select name from t`, [])
    }),
  )
})

test('survives a lost connection', async () => {
  await inCommand(app, () => put('before'))
  await endOtherConnections()
  await eventually(() => logs.length > 0)
  assert.equal(logs[0]?.message, 'Postgres closed an idle connection.')

  await errorOf(
    inCommand(app, () =>
      db.transaction(async () => {
        await put('lost')
        await endOtherConnections()
        await put('lost too')
      }),
    ),
  )
  await inCommand(app, () => put('after'))
  assert.deepEqual(await names(), ['after', 'before'])

  const idle = await connect(connectionOptions(app))
  const isLost = new Promise((resolve) => idle.once('end', resolve))
  await endOtherConnections()
  await isLost
  await idle.end()
})

test('resolves close when every connection is closed', async (t) => {
  let openConnections = 0
  const original = pg.Client.prototype.connect as (...args: unknown[]) => unknown
  t.mock.method(pg.Client.prototype, 'connect', function (this: pg.Client, ...args: unknown[]) {
    openConnections++
    this.once('end', () => openConnections--)
    return original.apply(this, args)
  })
  const database = openDatabase(connectionOptions(app), () => {})
  await runInScope({ app, database }, () => Promise.all([put('a'), put('b')]))
  assert.equal(openConnections, 2)

  await database.close()

  assert.equal(openConnections, 0)
})

test('runs every statement of a single connection in turn', async () => {
  const single = await connect(connectionOptions(app))
  const database = databaseOn(single, () => {})

  await runInScope({ app, database }, async () => {
    const failing = db.transaction(async () => {
      await put('rolled back')
      await wait(20)
      throw new Error('no')
    })
    await Promise.all([errorOf(failing), wait(10).then(() => Promise.all([put('a'), put('b')]))])

    const limited = { app, database, signal: AbortSignal.timeout(20) }
    await errorOf(runInScope(limited, () => db.sql`select pg_sleep(0.1)`))
    await put('c')

    await endOtherConnections()
    await errorOf(put('lost'))
    await errorOf(put('lost too'))
  })
  await database.close()

  assert.deepEqual(await names(), ['a', 'b', 'c'])
})

test('commits on a single connection after a query that nobody waits for', async () => {
  const { app } = databaseApp(url, {
    web(route) {
      route
        .get('/', async () => {
          await db.sql`select pg_sleep(0.3)`
          return new Response('ok')
        })
        .timeout(80)
    },
  })
  const database = databaseOn(await connect(connectionOptions(app)), app.system.log)

  await runInScope({ app, database }, () =>
    db.transaction(async () => {
      await put('a')
      assert.equal((await send(app, '/')).status, 503)
    }),
  )
  await database.close()

  assert.deepEqual(await names(), ['a'])
})

test('does not collect listeners', async (t) => {
  const warnings: Error[] = []
  const keepWarning = (warning: Error) => warnings.push(warning)
  process.on('warning', keepWarning)
  t.after(() => process.off('warning', keepWarning))
  const { signal } = new AbortController()

  await runInScope({ app, signal }, () =>
    db.transaction(async () => {
      for (let index = 0; index < 60; index++) await put(`one by one ${index}`)
      await Promise.all(Array.from({ length: 40 }, (_, index) => put(`together ${index}`)))
    }),
  )
  await wait(10)

  assert.equal((await names()).length, 100)
  assert.deepEqual(warnings, [])
  // Node gives no warning for a signal, whatever the number of its listeners.
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('warns once about a long wait without a deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const hasStarted = Promise.withResolvers<void>()
  const mayEnd = Promise.withResolvers<void>()

  await inCommand(app, () =>
    db.transaction(async () => {
      const nested = db.transaction(async () => {
        await put('nested')
        hasStarted.resolve()
        await mayEnd.promise
      })
      await hasStarted.promise
      const waiting = put('outer')
      t.mock.timers.tick(30_000)
      t.mock.timers.tick(30_000)
      mayEnd.resolve()
      await Promise.all([nested, waiting])
    }),
  )

  assert.deepEqual(
    logs.map(({ message }) => message),
    [WAITING],
  )
  assert.deepEqual(await names(), ['nested', 'outer'])
})
