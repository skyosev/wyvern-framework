import assert from 'node:assert/strict'
import { appendFileSync, cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import pg from 'pg'
import type { App } from '../src/app.ts'
import type { Database } from '../src/database/connection.ts'
import { db } from '../src/database/db.ts'
import { schema } from '../src/database/schema.ts'
import { prepareTestDatabases, takeTestDatabase } from '../src/database/test-databases.ts'
import { runInScope } from '../src/scope.ts'
import { databaseApp, inCommand, ownDatabase, queryOnce, runningSleeps, urlOf } from './database.ts'
import { errorOf, eventually, runNode, temporaryFolder } from './helpers.ts'

const FRAMEWORK = JSON.stringify(import.meta.resolve('../src/index.ts'))
const TESTING = JSON.stringify(import.meta.resolve('../src/testing.ts'))
const TWO_DAYS = 2 * 24 * 60 * 60 * 1000

const createPosts = `
  import { schema } from ${FRAMEWORK}
  export const createPosts = () =>
    schema.create('posts', (table) => {
      table.id()
      table.string('title').unique()
    })
`

const appWith = (moreMigrations = '', moreRoutes = '') => `
  import { createApp, db } from ${FRAMEWORK}
  import { createPosts } from './database/migrations/1_posts.ts'
  export const app = createApp({
    config: { trustedProxies: [], trustedHosts: [] },
    routes: {
      web(route) {
        route.get('/add', async () => Response.json(await db.sql\`insert into posts (title) values ('added')\`))
        ${moreRoutes}
      },
      api() {},
    },
    migrations: [{ name: '1_posts', run: createPosts }, ${moreMigrations}],
  })
`

const testsOf = (file: string) => `
  import assert from 'node:assert/strict'
  import { writeFileSync } from 'node:fs'
  import { setTimeout as wait } from 'node:timers/promises'
  import { db } from ${FRAMEWORK}
  import { test } from './test.ts'

  test('same in ${file}', async () => {
    const [{ name }] = await db.sql\`select current_database() as name\`
    writeFileSync('database-${file}.txt', name)
    await db.sql\`insert into posts (title) values ('same')\`
    await wait(250)
    assert.equal((await db.sql\`select from posts\`).length, 1)
  })
  test('other in ${file}', () => {})
`

const PROJECT = {
  'package.json': '{"type":"module"}',
  'main.ts': `
    import { run } from ${FRAMEWORK}
    import { app } from './app.ts'
    await run(app)
  `,
  'app.ts': appWith(),
  'database/migrations/1_posts.ts': createPosts,
  'tests/test.ts': `
    import { createTest } from ${TESTING}
    import { app } from '../app.ts'
    export const test = createTest(app)
  `,
  'tests/a.test.ts': testsOf('a'),
  'tests/b.test.ts': testsOf('b'),
}

async function project(files: Record<string, string> = {}) {
  const { url, client, name } = await ownDatabase()
  const folder = temporaryFolder({ ...PROJECT, '.env': `DATABASE_URL=${url}`, ...files })
  return { url, client, name, folder }
}

async function runTests(folder: string, args: string[] = []) {
  const { status, stdout, stderr } = await runNode(folder, ['main.ts', 'test', ...args])
  return { status, output: stdout + stderr }
}

const countPosts = async (database: string) => (await queryOnce(urlOf(database), 'select from posts')).length

/** A project with a second application, and `realTest` for the tests that use its real database. */
function realProject(testFile: string, second = appWith()) {
  return project({
    'second.ts': second,
    'tests/real.ts': `
      import { createTest } from ${TESTING}
      import { app as second } from '../second.ts'
      export const realTest = createTest(second, { usesRealDatabase: true })
    `,
    'tests/a.test.ts': testFile,
  })
}

/** With `APP_DEBUG`, the answer to a request shows the error of its query. */
async function migrateWithDebug(folder: string) {
  appendFileSync(join(folder, '.env'), '\nAPP_DEBUG=true')
  assert.equal((await runNode(folder, ['main.ts', 'migrate'])).status, 0)
}

type Kind = 'template' | 'database'

function commentFor(kind: Kind, application: string, age = 0): string {
  const date = new Date(Date.now() - age).toISOString()
  return `Test ${kind} of "${application}", made by npm test. It may be dropped at any time. ${date}`
}

async function databasesOf(client: pg.Client, application: string, kind: Kind): Promise<string[]> {
  const startOfComment = commentFor(kind, application).slice(0, -'2026-01-02T03:04:05.678Z'.length)
  const { rows } = await client.query(
    "select datname from pg_database where starts_with(shobj_description(oid, 'pg_database'), $1)",
    [startOfComment],
  )
  return rows.map(({ datname }) => datname)
}

async function exists(client: pg.Client, database: string): Promise<boolean> {
  return (await client.query('select from pg_database where datname = $1', [database])).rows.length > 0
}

interface MadeDatabase {
  name: string
  comment?: string
  hasPost?: boolean
}

async function makeDatabase(client: pg.Client, { name, comment, hasPost = false }: MadeDatabase): Promise<void> {
  const database = pg.escapeIdentifier(name)
  await client.query(`create database ${database}`)
  if (comment !== undefined) await client.query(`comment on database ${database} is ${pg.escapeLiteral(comment)}`)
  if (hasPost) await queryOnce(urlOf(name), "create table posts (title text); insert into posts values ('mine')")
}

/** The same application as in the files, but in this process. */
function appIn(folder: string, url: string): App {
  const run = () => schema.create('posts', (table) => table.string('title').unique())
  return databaseApp(url, { root: folder, migrations: [{ name: '1_posts', run }] }).app
}

async function nameOf(app: App, database?: Database): Promise<string> {
  const [row] = await runInScope({ app, database }, () => db.sql<{ name: string }>`select current_database() as name`)
  return row?.name as string
}

async function untilNobodyUses(client: pg.Client, database: string): Promise<void> {
  const isUnused = async () =>
    (await client.query('select from pg_stat_activity where datname = $1', [database])).rows.length === 0
  await eventually(isUnused, 5000)
}

test('gives each test file its own database', async () => {
  const { url, client, name, folder } = await project()
  assert.equal((await runNode(folder, ['main.ts', 'migrate'])).status, 0)

  const { status, output } = await runTests(folder)

  assert.equal(status, 0, output)
  const [ofA, ofB] = ['a', 'b'].map((file) => readFileSync(join(folder, `database-${file}.txt`), 'utf8'))
  assert.notEqual(ofA, ofB)
  assert.equal((await queryOnce(url, 'select from posts')).length, 0)
  const copies = await databasesOf(client, name, 'database')
  assert.ok(copies.length > 0)
  for (const copy of copies) assert.equal(await countPosts(copy), 0)
})

test('runs twice at the same time', async () => {
  const { folder } = await project()

  const runs = await Promise.all([runTests(folder), wait(100).then(() => runTests(folder))])

  for (const { status, output } of runs) assert.equal(status, 0, output)
})

test('runs one file', async () => {
  const { folder } = await project()
  const namesOfRun = async (...args: string[]) => {
    const { status, output } = await runTests(folder, args)
    assert.equal(status, 0, output)
    return ['same in a', 'other in a', 'same in b', 'other in b'].filter((name) => output.includes(name))
  }

  assert.deepEqual(await namesOfRun('tests/a.test.ts'), ['same in a', 'other in a'])
  assert.deepEqual(await namesOfRun('--test-name-pattern=same'), ['same in a', 'same in b'])
  assert.deepEqual(await namesOfRun('tests/a.test.ts', '--test-name-pattern=same'), ['same in a'])
})

test('passes on a failure', async () => {
  const { folder } = await project({
    'tests/a.test.ts': `
      import { test } from './test.ts'
      test('fails', () => { throw new Error('broken on purpose') })
    `,
  })

  const { status, output } = await runTests(folder)

  assert.equal(status, 1)
  assert.match(output, /broken on purpose/)
})

for (const [place, others] of Object.entries({ alone: [], 'beside another file': ['tests/a.test.ts'] })) {
  test(`ends a file without tests: ${place}`, async () => {
    const { folder } = await project({
      // The timer does not keep the process alive, so it ends only a process that hangs.
      'tests/empty.test.ts': `
        import { test } from './test.ts'
        setTimeout(() => process.exit(1), 5000).unref()
      `,
    })

    const { status, output } = await runTests(folder, ['tests/empty.test.ts', ...others])

    assert.equal(status, 0, output)
  })
}

test('shares one database between the suites of a file', async () => {
  const { client, name, folder } = await project({
    'tests/a.test.ts': `
      import { describe } from 'node:test'
      import { db } from ${FRAMEWORK}
      import { test } from './test.ts'
      for (const suite of ['first', 'second']) {
        describe(suite, () => {
          test('writes', () => db.sql\`insert into posts (title) values ('same')\`)
        })
      }
    `,
  })

  const { status, output } = await runTests(folder, ['tests/a.test.ts'])

  assert.equal(status, 0, output)
  assert.equal((await databasesOf(client, name, 'database')).length, 1)
})

test('says where to put a test that has no database', async () => {
  const { folder } = await project({
    'tests/a.test.ts': `
      import { writeFileSync } from 'node:fs'
      import { test as nodeTest } from 'node:test'
      import { setTimeout as wait } from 'node:timers/promises'
      import { test } from './test.ts'
      nodeTest('outer', async () => {
        test('inner', () => writeFileSync('body.txt', ''))
        // Node cancels an inner test that still runs when the outer one ends.
        await wait(200)
      })
    `,
  })

  const { status, output } = await runTests(folder, ['tests/a.test.ts'])

  const problem =
    'This test has no database, because the first test of the file began inside another test. ' +
    'Put the tests at the top level of the file or in a `describe`.'
  assert.equal(existsSync(join(folder, 'body.txt')), false, 'The body ran.')
  assert.equal(status, 1, output)
  assert.ok(output.includes(problem), output)
})

test('keeps the client in a hook away from the database of the application', async () => {
  const { url, folder } = await project({
    'tests/a.test.ts': `
      import { writeFileSync } from 'node:fs'
      import { after } from 'node:test'
      import { test } from './test.ts'
      let saved
      test('saves the client', ({ client }) => {
        saved = client
      })
      after(async () => writeFileSync('answer.txt', (await saved.get('/add')).text()))
    `,
  })
  await migrateWithDebug(folder)

  await runTests(folder, ['tests/a.test.ts'])

  assert.equal((await queryOnce(url, 'select from posts')).length, 0)
  assert.match(readFileSync(join(folder, 'answer.txt'), 'utf8'), /outside a test/)
})

for (const [place, { importOfTest, pathOfApp }] of Object.entries({
  'inside a test': { importOfTest: "import { test } from './test.ts'", pathOfApp: '../app.ts' },
  'in a test of the real database': {
    importOfTest: "import { realTest as test } from './real.ts'",
    pathOfApp: '../second.ts',
  },
})) {
  test(`refuses migrate ${place}`, async () => {
    const { url, folder } = await realProject(`
      import { writeFileSync } from 'node:fs'
      import { run } from ${FRAMEWORK}
      import { app } from '${pathOfApp}'
      ${importOfTest}
      test('migrates', async () => {
        console.error = (message) => writeFileSync('problem.txt', message)
        await run(app, ['migrate'])
      })
    `)

    const { status } = await runTests(folder, ['tests/a.test.ts'])

    assert.deepEqual(await queryOnce(url, "select tablename from pg_tables where schemaname = 'public'"), [])
    assert.equal(status, 1)
    assert.match(readFileSync(join(folder, 'problem.txt'), 'utf8'), /would change the real database/)
  })
}

test('gives the real database only to the test that asks for it', async () => {
  const { name, folder } = await realProject(`
    import assert from 'node:assert/strict'
    import { writeFileSync } from 'node:fs'
    import { db } from ${FRAMEWORK}
    import { app as second } from '../second.ts'
    import { realTest } from './real.ts'
    import { test } from './test.ts'

    test('does not ask', async () => {
      const answer = await second.handle(new Request('http://localhost/add'))
      writeFileSync('answer.txt', await answer.text())
      assert.equal((await db.sql\`select from posts\`).length, 0)
    })
    realTest('asks', async ({ client }) => {
      ;(await client.get('/add')).assertOk()
    })
  `)
  await migrateWithDebug(folder)

  const { status, output } = await runTests(folder, ['tests/a.test.ts'])

  assert.equal(status, 0, output)
  assert.match(readFileSync(join(folder, 'answer.txt'), 'utf8'), /in another application/)
  assert.equal(await countPosts(name), 1)
})

test('protects a file whose only test uses the real database', async () => {
  const { name, folder } = await realProject(`
    import { writeFileSync } from 'node:fs'
    import { after } from 'node:test'
    import { app } from '../app.ts'
    import { realTest } from './real.ts'

    let saved
    realTest('asks', async ({ client }) => {
      saved = client
      ;(await client.get('/add')).assertOk()
      const answer = await app.handle(new Request('http://localhost/add'))
      writeFileSync('other.txt', await answer.text())
    })
    after(async () => writeFileSync('hook.txt', (await saved.get('/add')).text()))
  `)
  await migrateWithDebug(folder)

  const { status, output } = await runTests(folder, ['tests/a.test.ts'])

  assert.equal(status, 0, output)
  assert.match(readFileSync(join(folder, 'other.txt'), 'utf8'), /in another application/)
  assert.match(readFileSync(join(folder, 'hook.txt'), 'utf8'), /outside a test/)
  assert.equal(await countPosts(name), 1)
})

test('ends the permission of a request with its test', async () => {
  const slowRoute = `
    route.get('/slow', async () => {
      await new Promise((resolve) => setTimeout(resolve, 200))
      return Response.json(await db.sql\`insert into posts (title) values ('slow')\`)
    })
  `
  const { name, folder } = await realProject(
    `
      import assert from 'node:assert/strict'
      import { setTimeout as wait } from 'node:timers/promises'
      import { createTest } from ${TESTING}
      import { app as second } from '../second.ts'
      import { realTest } from './real.ts'

      let slow
      let late
      realTest('leaves two requests behind', ({ client }) => {
        slow = client.get('/slow')
        late = wait(100).then(() => client.get('/add'))
      })
      createTest(second, { usesRealDatabase: true })('asks again', async ({ client }) => {
        for (const answer of [await slow, await late]) assert.match(answer.text(), /a test that already ended/)
        ;(await client.get('/add')).assertOk()
      })
    `,
    appWith('', slowRoute),
  )
  await migrateWithDebug(folder)

  const { status, output } = await runTests(folder, ['tests/a.test.ts'])

  assert.equal(status, 0, output)
  assert.equal(await countPosts(name), 1)
})

test('keeps the real database open for a suite when another suite ends', async () => {
  const { folder } = await realProject(`
    import { after, describe } from 'node:test'
    import { db } from ${FRAMEWORK}
    import { createTest } from ${TESTING}
    import { app as second } from '../second.ts'

    const shortSuite = Promise.withResolvers()
    describe('at the same time', { concurrency: true }, () => {
      describe('short', () => {
        createTest(second, { usesRealDatabase: true })('reads', () => db.sql\`select 1\`)
        // Runs after the hook of \`createTest\`.
        after(() => shortSuite.resolve())
      })
      describe('long', () => {
        createTest(second, { usesRealDatabase: true })('reads', async () => {
          await shortSuite.promise
          await db.sql\`select 1\`
        })
      })
    })
  `)

  const { status, output } = await runTests(folder, ['tests/a.test.ts'])

  assert.equal(status, 0, output)
})

test('stops the queries of a test of the real database at its limit', async () => {
  const { client, name, folder } = await realProject(`
    import { db } from ${FRAMEWORK}
    import { realTest } from './real.ts'
    realTest('writes slowly', { timeout: 1000 }, async () => {
      await db.sql\`insert into posts (title) select 'slow' from pg_sleep(3)\`
    })
  `)
  await migrateWithDebug(folder)

  const ended = runTests(folder, ['tests/a.test.ts'])
  // The write runs in the real database. Else a test that fails before its query would pass too.
  await eventually(async () => (await runningSleeps(client)) === 1, 10_000)
  const { status, output } = await ended

  assert.equal(status, 1, output)
  assert.match(output, /writes slowly/)
  assert.match(output, /test timed out after 1000ms/)
  assert.equal(await runningSleeps(client), 0)
  assert.equal(await countPosts(name), 0)
})

test('names the command when the template is missing', async () => {
  const { folder } = await project()

  const { status, stdout } = await runNode(folder, ['--test', '--test-force-exit', 'tests/a.test.ts'])

  assert.equal(status, 1)
  assert.ok(stdout.includes('npm test -- tests/a.test.ts'), stdout)
})

test('names no file when Node runs all files in one process', async () => {
  const { folder } = await project()

  const { status, stdout } = await runNode(folder, ['--test', '--test-force-exit', '--test-isolation=none'])

  assert.equal(status, 1)
  assert.match(stdout, /Run: npm test$/m)
})

test('leaves a database alone that it did not make', async () => {
  const { client, name, folder } = await project()
  await makeDatabase(client, { name: `${name}_test_1`, hasPost: true })

  const first = await runTests(folder)

  assert.equal(first.status, 0, first.output)
  assert.equal(await countPosts(`${name}_test_1`), 1)

  const [template] = (await databasesOf(client, name, 'template')) as [string]
  await client.query(`drop database ${template}`)
  await makeDatabase(client, { name: template, hasPost: true })

  const second = await runTests(folder)

  assert.equal(second.status, 1)
  const problem = `The database "${template}" exists and was not made by npm test. Rename or drop it yourself.`
  assert.ok(second.output.includes(problem), second.output)
  assert.equal(await countPosts(template), 1)
  assert.deepEqual(await databasesOf(client, name, 'template'), [])
})

test('refuses a long name', async () => {
  const { client, name, folder } = await project()
  const runWithName = async (length: number) => {
    const long = name.padEnd(length, 'x')
    await makeDatabase(client, { name: long })
    writeFileSync(join(folder, '.env'), `DATABASE_URL=${urlOf(long)}`)
    return runTests(folder)
  }

  const refused = await runWithName(50)
  assert.equal(refused.status, 1)
  assert.match(refused.output, /at most 49 bytes/)

  const accepted = await runWithName(49)
  assert.equal(accepted.status, 0, accepted.output)
})

test('works after an interruption', async (t) => {
  const { url, client, name, folder } = await project()
  const app = appIn(folder, url)
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown
  let created: string | undefined
  let isInterrupted = false
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: unknown[]) {
    const statement = String(args[0])
    created ??= /^create database "(wyvern_test_new_\w+)"/.exec(statement)?.[1]
    if (!isInterrupted && statement.startsWith('comment on database')) {
      isInterrupted = true
      return Promise.reject(new Error('interrupted'))
    }
    return query.apply(this, args)
  })

  const error = await errorOf(prepareTestDatabases(app))

  assert.equal(error.message, 'interrupted')
  assert.ok(created)
  assert.equal(await exists(client, created), false)
  const { rows } = await client.query('select from pg_database where starts_with(datname, $1)', [`${name}_test_`])
  assert.equal(rows.length, 0)

  await prepareTestDatabases(app)

  assert.equal((await databasesOf(client, name, 'template')).length, 1)
})

const writeColumns = `
  import { writeFileSync } from 'node:fs'
  import { db } from ${FRAMEWORK}
  import { test } from './test.ts'
  test('reads the columns', async () => {
    const rows = await db.sql\`
      select column_name as name from information_schema.columns where table_name = 'posts' order by ordinal_position
    \`
    writeFileSync('columns.txt', rows.map(({ name }) => name).join())
  })
`

const createPostsWithExtra = createPosts.replace('table.id()', "table.id(); table.text('extra')")

for (const [difference, files] of Object.entries({
  'the files': { 'database/migrations/1_posts.ts': createPostsWithExtra },
  'the list': { 'app.ts': appWith("{ name: '2_extra', run: () => db.sql`alter table posts add extra text` }") },
})) {
  test(`uses another template for other migrations: ${difference}`, async () => {
    const { client, name, folder } = await project({ 'tests/a.test.ts': writeColumns })
    const other = temporaryFolder()
    cpSync(folder, other, { recursive: true })
    for (const [path, content] of Object.entries(files)) writeFileSync(join(other, path), content)
    const columnsIn = (place: string) => readFileSync(join(place, 'columns.txt'), 'utf8').split(',').toSorted()

    for (const place of [folder, other]) {
      const { status, output } = await runTests(place, ['tests/a.test.ts'])
      assert.equal(status, 0, output)
    }
    assert.deepEqual(columnsIn(other), ['extra', 'id', 'title'])
    writeFileSync(join(folder, 'columns.txt'), '')
    const again = await runNode(folder, ['--test', '--test-force-exit', 'tests/a.test.ts'])

    assert.equal(again.status, 0, again.stdout)
    assert.deepEqual(columnsIn(folder), ['id', 'title'])
    assert.equal((await databasesOf(client, name, 'template')).length, 2)
  })
}

test('reads the name of the database once', async () => {
  const { client, name, folder } = await project()
  const [encoded, plain] = [`${name}x%20y`, `${name}x y`]
  await makeDatabase(client, { name: encoded })
  await makeDatabase(client, { name: plain })
  await makeDatabase(client, { name: `${plain}_test_1`, comment: commentFor('database', plain), hasPost: true })
  const [urlOfEncoded, urlOfPlain] = [urlOf(encoded), urlOf(plain)]
  assert.ok(urlOfEncoded.endsWith('x%2520y'))
  assert.ok(urlOfPlain.endsWith('x%20y'))
  const app = appIn(folder, urlOfEncoded)

  await prepareTestDatabases(app)
  const { database, close } = await takeTestDatabase(app)

  assert.ok((await nameOf(app, database)).startsWith(`${encoded}_test_`))
  await close()
  assert.equal(await countPosts(`${plain}_test_1`), 1)
  assert.equal(await nameOf(appIn(folder, urlOfPlain)), plain)
})

test('never reaches the database of another file', async () => {
  const { url, client, folder } = await project()
  const app = appIn(folder, url)
  await prepareTestDatabases(app)
  const first = await takeTestDatabase(app)
  const nameOfFirst = await nameOf(app, first.database)
  await client.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1', [nameOfFirst])
  await untilNobodyUses(client, nameOfFirst)

  const second = await takeTestDatabase(app)
  const nameOfSecond = await nameOf(app, second.database)
  await runInScope({ app, database: second.database }, () => db.sql`insert into posts values ('of the second')`)

  assert.equal((await errorOf(nameOf(app, first.database))).code, '3D000')
  assert.equal(await countPosts(nameOfSecond), 1)
  const { rows } = await client.query('select oid from pg_database where datname = $1', [nameOfSecond])
  assert.ok(nameOfSecond.endsWith(`_test_${rows[0].oid.toString(16).padStart(8, '0')}`), nameOfSecond)
  await Promise.all([first.close(), second.close()])
})

test('keeps a copy that is in use', async () => {
  const { url, client, name, folder } = await project()
  const app = appIn(folder, url)
  await prepareTestDatabases(app)

  const first = await takeTestDatabase(app)
  const second = await takeTestDatabase(app)
  const names = [await nameOf(app, first.database), await nameOf(app, second.database)]
  assert.deepEqual((await databasesOf(client, name, 'database')).toSorted(), names.toSorted())

  await Promise.all([first.close(), second.close()])
  for (const closed of names) await untilNobodyUses(client, closed)
  const third = await takeTestDatabase(app)

  assert.deepEqual(await databasesOf(client, name, 'database'), [await nameOf(app, third.database)])
  await third.close()
})

test('waits for another run that makes or drops databases', async () => {
  const { url, client, name, folder } = await project()
  const app = appIn(folder, url)
  const databases = async () => {
    const { rows } = await client.query('select from pg_database where starts_with(datname, $1)', [`${name}_test_`])
    return rows.length
  }
  const isWaiting = async () => {
    const { rows } = await client.query(`
      select from pg_locks where locktype = 'advisory' and objid = 7410 and not granted
        and database = (select oid from pg_database where datname = current_database())
    `)
    return rows.length === 1
  }
  const holdLock = () => client.query('select pg_advisory_lock(7410)')
  const releaseLock = () => client.query('select pg_advisory_unlock(7410)')

  await holdLock()
  const prepared = prepareTestDatabases(app)
  await eventually(isWaiting, 5000)
  assert.equal(await databases(), 0)
  await releaseLock()
  await prepared

  await holdLock()
  const taken = takeTestDatabase(app)
  await eventually(isWaiting, 5000)
  assert.equal(await databases(), 1)
  await releaseLock()
  await (await taken).close()
})

test('drops old templates', async () => {
  const { client, name, folder } = await project()
  const other = `${name}_other`
  const unused = { name: `${name}_test_0000000a`, comment: commentFor('template', name, TWO_DAYS) }
  const used = { name: `${name}_test_0000000b`, comment: commentFor('template', name, TWO_DAYS) }
  const ofToday = { name: `${name}_test_0000000c`, comment: commentFor('template', name) }
  const templateOfOther = { name: `${other}_test_0000000a`, comment: commentFor('template', other, TWO_DAYS) }
  const copyOfOther = { name: `${other}_test_0000000b`, comment: commentFor('database', other, TWO_DAYS) }
  const all = [unused, used, ofToday, templateOfOther, copyOfOther]
  for (const database of all) await makeDatabase(client, database)
  const user = new pg.Client(urlOf(used.name))
  await user.connect()

  const { status, output } = await runTests(folder)
  await user.end()

  assert.equal(status, 0, output)
  const left = []
  for (const database of all) if (await exists(client, database.name)) left.push(database)
  assert.deepEqual(left, [used, ofToday, templateOfOther, copyOfOther])
})

test('keeps an old template when it takes a copy', async () => {
  const { url, client, name, folder } = await project()
  const app = appIn(folder, url)
  await prepareTestDatabases(app)
  const [template] = (await databasesOf(client, name, 'template')) as [string]
  const old = pg.escapeLiteral(commentFor('template', name, TWO_DAYS))
  await client.query(`comment on database ${pg.escapeIdentifier(template)} is ${old}`)

  const { close } = await takeTestDatabase(app)
  await close()

  assert.equal(await exists(client, template), true)
})

test('names a missing database before the tests', async () => {
  const { url, name, folder } = await project()
  writeFileSync(join(folder, '.env'), `DATABASE_URL=${url}_missing`)

  const { status, output } = await runTests(folder)

  assert.equal(status, 1)
  assert.ok(output.includes(`create database "${name}_missing"`), output)
  assert.doesNotMatch(output, /same in a/)
  assert.equal(existsSync(join(folder, 'database-a.txt')), false)
})
