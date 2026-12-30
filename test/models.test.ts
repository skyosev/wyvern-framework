import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { beforeEach, test } from 'node:test'
import { promisify } from 'node:util'
import { db } from '../src/database/db.ts'
import { schema } from '../src/database/schema.ts'
import { HttpError, id, integer, json, model, string } from '../src/index.ts'
import { addPost, addUser, createTables, databaseApp, inCommand, ownDatabase, recordStatements } from './database.ts'
import { errorOf } from './helpers.ts'
import { Comment } from './types/comment.ts'
import { Post } from './types/post.ts'
import { User } from './types/user.ts'

const NOW = new Date('2026-01-02T03:04:05.678Z')
const NOT_SAFE = [2 ** 53, 1.5, NaN]

const { url, client } = await ownDatabase()
const { app } = databaseApp(url)
await inCommand(app, createTables)

beforeEach(async () => {
  await client.query('truncate users, posts, comments restart identity')
})

test('creates a model with the values of the database', async () => {
  const post = await inCommand(app, () => Post.create({ userId: 1, title: 'First', body: 'Text' }))

  assert.ok(post instanceof Post)
  assert.equal(post.id, 1)
  assert.equal(post.title, 'First')
  assert.equal(post.votes, 0)
  assert.equal(post.isPinned, false)
  assert.equal(post.publishedAt, null)
})

test('fills createdAt and updatedAt', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const before = new Date('2020-01-01T00:00:00.000Z')

  await inCommand(app, async () => {
    const post = await addPost()
    assert.deepEqual([post.createdAt, post.updatedAt], [NOW, NOW])

    const older = await addPost({ createdAt: before })
    assert.deepEqual([older.createdAt, older.updatedAt], [before, NOW])
  })
})

test('names find and findOrFail outside a scope', async () => {
  const fromFind = await errorOf(Post.find(1))
  const fromFindOrFail = await errorOf(Post.findOrFail(1))

  assert.equal(fromFind.message, 'Post.find() was called outside a request, a command and a test.')
  assert.equal(fromFindOrFail.message, 'Post.findOrFail() was called outside a request, a command and a test.')
})

test('finds a row by its id', async () => {
  await inCommand(app, async () => {
    await addPost({ title: 'First' })

    assert.equal((await Post.find(1))?.title, 'First')
    assert.equal(await Post.find(9), null)
    assert.equal((await Post.findOrFail(1)).title, 'First')
    const error = await errorOf(Post.findOrFail(9))
    assert.ok(error instanceof HttpError)
    assert.equal(error.status, 404)
  })
})

test('updates a row', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })

  await inCommand(app, async () => {
    const post = await addPost({ title: 'Old' })
    const other = await addPost({ title: 'Other' })
    t.mock.timers.tick(60_000)

    const updated = await post.update({ title: 'New' })

    assert.equal(updated, post)
    assert.equal(post.title, 'New')
    assert.deepEqual(post.createdAt, NOW)
    assert.deepEqual(post.updatedAt, new Date(NOW.getTime() + 60_000))
    assert.deepEqual(await Post.find(post.id), post)
    assert.deepEqual(await Post.find(other.id), other)
  })
})

test('leaves out undefined', async () => {
  class Counter extends model('counters', { id: id(), count: integer().default() }) {}

  await inCommand(app, async () => {
    const post = await addPost({ title: 'Old', votes: undefined })
    assert.equal(post.votes, 0)
    await post.update({ title: undefined })
    assert.equal(post.title, 'Old')

    await schema.create('counters', (table) => {
      table.id()
      table.integer('count').default(7)
    })
    assert.equal((await Counter.create({ count: undefined })).count, 7)
  })
})

test('says that the row is gone', async () => {
  await inCommand(app, async () => {
    const post = await addPost()
    const comment = await Comment.create({ postId: 1, body: 'Text' })
    assert.equal(await comment.update({}), comment)
    await post.delete()
    await comment.delete()

    assert.match((await errorOf(post.update({ title: 'x' }))).message, /Post 1\b/)
    assert.match((await errorOf(post.update({}))).message, /Post 1\b/)
    assert.match((await errorOf(comment.update({}))).message, /Comment 1\b/)
  })
})

test('deletes a row twice', async () => {
  await inCommand(app, async () => {
    const post = await addPost()
    const other = await addPost()

    await post.delete()
    await post.delete()

    assert.deepEqual(await Post.query().get(), [other])
  })
})

test('keeps every digit', async () => {
  await inCommand(app, async () => {
    const post = await addPost({ price: '12345678901234.5678' })
    assert.equal(post.price, '12345678901234.5678')
    assert.equal((await Post.findOrFail(post.id)).price, '12345678901234.5678')

    await db.sql`insert into posts (id, user_id, title, body) values (9007199254740993, 1, 'Large', '')`
    const error = await errorOf(Post.query().get())
    assert.match(error.message, /Post\.id.*9007199254740993/)
  })
})

test('refuses a number that is not a safe integer', async () => {
  await inCommand(app, async () => {
    const post = await addPost()

    for (const number of NOT_SAFE) {
      const inCreate = await errorOf(addPost({ votes: number }))
      const inUpdate = await errorOf(post.update({ votes: number }))
      for (const error of [inCreate, inUpdate]) {
        assert.ok(error instanceof RangeError)
        assert.match(error.message, /Post\.votes/)
      }
      assert.throws(() => Post.query().where('id', number), { name: 'RangeError', message: /Post\.id/ })
      assert.throws(() => Post.query().where('id', 'in', [number]), { name: 'RangeError', message: /Post\.id/ })
    }
  })
})

test('names the column of an invalid date', async (t) => {
  await inCommand(app, async () => {
    const statements = recordStatements(t)
    const expected = { name: 'RangeError', message: 'Post.publishedAt cannot be an invalid date.' }

    await assert.rejects(addPost({ publishedAt: new Date('x') }), expected)
    assert.throws(() => Post.query().where('publishedAt', new Date('x')), expected)

    assert.deepEqual(statements, [])
  })
})

test('writes back a time that Postgres holds as infinity', async () => {
  await inCommand(app, async () => {
    const { id } = await addPost()
    await db.sql`update posts set published_at = 'infinity'`

    const post = await Post.findOrFail(id)
    await post.update({ publishedAt: post.publishedAt })
  })

  const { rows } = await client.query("select published_at = 'infinity' as is_infinity from posts")
  assert.deepEqual(rows, [{ is_infinity: true }])
})

test('reads back the same moment', async () => {
  const moment = '2026-03-29T01:30:00.123Z'
  const time = Date.parse(moment)
  const script = `
    import { databaseApp, inCommand } from './database.ts'
    import { Post } from './types/post.ts'

    const { app } = databaseApp(process.env.DATABASE_URL)
    const publishedAt = new Date('${moment}')
    await inCommand(app, async () => {
      const { id } = await Post.create({ userId: 1, title: process.env.TZ, body: '', publishedAt })
      const post = await Post.findOrFail(id)
      const found = await Post.query().where('publishedAt', publishedAt).where('id', id).count()
      const minutesFromUtc = -new Date('2026-01-01').getTimezoneOffset()
      console.log(JSON.stringify({ time: post.publishedAt.getTime(), found, minutesFromUtc }))
    })
  `
  const readIn = async (timeZone: string) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: import.meta.dirname,
      env: { PATH: process.env.PATH, TZ: timeZone, DATABASE_URL: url },
      timeout: 10_000,
    })
    return JSON.parse(stdout)
  }

  assert.deepEqual(await readIn('UTC'), { time, found: 1, minutesFromUtc: 0 })
  assert.deepEqual(await readIn('Europe/Sofia'), { time, found: 1, minutesFromUtc: 120 })
  const { rows } = await client.query('select extract(epoch from published_at) * 1000 as time from posts')
  assert.deepEqual(rows.map((row) => Number(row.time)), [time, time])
})

test('stores JSON without changing it', async () => {
  class List extends model('lists', { id: id(), numbers: json<number[]>() }) {}
  const meta = { tags: ['a'], userId: 1 }

  await inCommand(app, async () => {
    const post = await addPost({ meta })
    assert.deepEqual(post.meta, meta)
    assert.deepEqual((await Post.findOrFail(post.id)).meta, meta)

    await schema.create('lists', (table) => {
      table.id()
      table.json('numbers')
    })
    assert.deepEqual((await List.create({ numbers: [1, 2] })).numbers, [1, 2])

    await post.update({ meta: null })
    assert.equal(post.meta, null)
    assert.deepEqual(await db.sql`select meta is null as is_null from posts`, [{ is_null: true }])
  })
})

test('writes names in snake_case', async () => {
  class Address extends model('addresses', { id: id(), address2Line: string(), userID: integer() }) {}

  await inCommand(app, async () => {
    await schema.create('addresses', (table) => {
      table.id()
      table.text('address2_line')
      table.integer('user_i_d')
    })
    const address = await Address.create({ address2Line: 'Second', userID: 3 })

    assert.deepEqual({ ...address }, { id: 1, address2Line: 'Second', userID: 3 })
    assert.deepEqual(await db.sql`select * from addresses`, [{ id: '1', address2_line: 'Second', user_i_d: 3 }])
  })
})

test('names an unknown column', async (t) => {
  await inCommand(app, async () => {
    const post = await addPost()
    const statements = recordStatements(t)
    const values = { userId: 1, title: 'a', body: 'b', nope: 1 } as any

    assert.match((await errorOf(Post.create(values))).message, /Post.*nope/)
    assert.match((await errorOf(post.update(values))).message, /Post.*nope/)
    assert.deepEqual(statements, [])
  })
})

test('sends a value that is an expression of Kysely as a parameter', async (t) => {
  const { sql } = await import('kysely')
  const statements = recordStatements(t)

  await inCommand(app, async () => {
    const injected = sql`40 + 2` as any
    const post = await addPost({ body: injected })
    await post.update({ body: injected })
    await Post.query().where('body', injected).where('body', 'in', [injected]).get()
  })

  assert.ok(statements.length >= 3)
  assert.ok(!statements.some((statement) => statement.includes('40 + 2')), statements.join('\n'))
})

test('refuses to change the id', async (t) => {
  await inCommand(app, async () => {
    const post = await addPost({ id: 7, title: 'Old' })
    const statements = recordStatements(t)

    for (const id of [50, post.id]) {
      // The compiler refuses an extra property only in an object that is written in the call.
      const values = { id, title: 'New' }
      assert.match((await errorOf(post.update(values))).message, /Post\.id/)
    }
    assert.deepEqual(statements, [])

    const withoutId = { id: undefined, title: 'New' }
    await post.update(withoutId)
    assert.deepEqual((await Post.query().get()).map(({ id, title }) => [id, title]), [[7, 'New']])
  })
})

test('refuses new Post()', () => {
  assert.throws(() => new (Post as any)(), /Post\.create/)
})

test('refuses a column with the name of a method', () => {
  assert.throws(() => model('x', { id: id(), update: string() }), /update/)
})

test('sends only visible columns and loaded relationships', async () => {
  await inCommand(app, async () => {
    const { id } = await addUser({ password: 'secret' })
    await addPost({ userId: id })
    const user = await User.query().with('posts').firstOrFail()

    const sent = JSON.parse(JSON.stringify(user))

    assert.deepEqual(Object.keys(sent).sort(), ['createdAt', 'email', 'id', 'name', 'posts', 'updatedAt'])
    assert.equal(sent.posts[0].title, user.posts.value[0]?.title)
    assert.equal(user.password, 'secret')
    assert.equal(user.initials, 'Us')
  })
})

test('picks columns', async () => {
  await inCommand(app, async () => {
    const post = await addPost({ title: 'First' })
    const user = await addUser({ password: 'secret' })

    assert.deepEqual(post.only('id', 'title'), { id: 1, title: 'First' })
    assert.throws(() => user.only('password' as any), /User.*password/)
    assert.throws(() => user.only('initials' as any), /User.*initials/)
  })
})
