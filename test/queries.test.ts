import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { db } from '../src/database/db.ts'
import { HttpError } from '../src/index.ts'
import type { Page } from '../src/index.ts'
import { addPost, addUser, createTables, databaseApp, inCommand, ownDatabase, recordStatements } from './database.ts'
import { errorOf, send } from './helpers.ts'
import { Post } from './types/post.ts'
import { User } from './types/user.ts'

const ENDED_TRANSACTION = /^This query belongs to a transaction that already ended/

const { url, client } = await ownDatabase()
const { app } = databaseApp(url)
await inCommand(app, createTables)

beforeEach(async () => {
  await client.query('truncate users, posts, comments restart identity')
})

async function addPosts(...titles: string[]): Promise<void> {
  for (const title of titles) await addPost({ title })
}

function numbered(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `Post number ${index + 1}`)
}

const idsOf = (posts: Post[]) => posts.map(({ id }) => id)
const sortedIdsOf = (posts: Post[]) => idsOf(posts).sort((a, b) => a - b)

/** Answers each request with the page that `paginate` gives. */
async function pageOf(path: string, paginate: () => Promise<Page<Post>>): Promise<Page<{ id: number }>> {
  const { app: appWithPage } = databaseApp(url, {
    web: (route) => route.get('/posts', async () => Response.json(await paginate())),
  })
  const response = await send(appWithPage, path)
  assert.equal(response.status, 200)
  return (await response.json()) as Page<{ id: number }>
}

test('compares with each operator', async () => {
  await inCommand(app, async () => {
    for (const [title, votes] of [['Apple', 1], ['apricot', 2], ['Banana', 3]] as const) await addPost({ title, votes })
    const votesOf = async (query: { get(): Promise<Post[]> }) => (await query.get()).map(({ votes }) => votes).sort()

    assert.deepEqual(await votesOf(Post.query().where('votes', 2)), [2])
    assert.deepEqual(await votesOf(Post.query().where('votes', '=', 2)), [2])
    assert.deepEqual(await votesOf(Post.query().where('votes', '!=', 2)), [1, 3])
    assert.deepEqual(await votesOf(Post.query().where('votes', '<', 2)), [1])
    assert.deepEqual(await votesOf(Post.query().where('votes', '<=', 2)), [1, 2])
    assert.deepEqual(await votesOf(Post.query().where('votes', '>', 2)), [3])
    assert.deepEqual(await votesOf(Post.query().where('votes', '>=', 2)), [2, 3])
    assert.deepEqual(await votesOf(Post.query().where('votes', 'in', [1, 3])), [1, 3])
    assert.deepEqual(await votesOf(Post.query().where('votes', 'not in', [1, 3])), [2])
    assert.deepEqual(await votesOf(Post.query().where('title', 'like', 'A%')), [1])
    assert.deepEqual(await votesOf(Post.query().where('title', 'ilike', 'A%')), [1, 2])
  })
})

test('takes the name of an operator as a value', async () => {
  await inCommand(app, async () => {
    await addPosts('=', 'a')

    assert.deepEqual(idsOf(await Post.query().where('title', '=').get()), [1])
  })
})

test('finds nothing in an empty list', async () => {
  await inCommand(app, async () => {
    await addPosts('a', 'b')

    assert.deepEqual(await Post.query().where('id', 'in', []).get(), [])
    assert.equal((await Post.query().where('id', 'not in', []).get()).length, 2)
  })
})

test('compares with null', async () => {
  await inCommand(app, async () => {
    await addPost()
    await addPost({ publishedAt: new Date() })

    assert.deepEqual(idsOf(await Post.query().where('publishedAt', null).get()), [1])
    assert.deepEqual(idsOf(await Post.query().where('publishedAt', '=', null).get()), [1])
    assert.deepEqual(idsOf(await Post.query().where('publishedAt', '!=', null).get()), [2])
    assert.throws(() => Post.query().where('publishedAt', '<', null as any), /Post\.publishedAt/)
  })
})

test('names a column that is compared with undefined', async (t) => {
  const statements = recordStatements(t)
  const problem = { name: 'TypeError', message: /Post\.title/ }

  await inCommand(app, async () => {
    assert.throws(() => Post.query().where('title', undefined as any), problem)
    assert.throws(() => Post.query().orWhere('title', '!=', undefined as any), problem)
    for (const operator of ['in', 'not in'] as const) {
      for (const list of [[undefined], [1, null], 'text', undefined]) {
        assert.throws(() => Post.query().where('title', operator, list as any), problem)
      }
    }
  })

  assert.deepEqual(statements, [])
})

test('combines conditions as SQL does', async () => {
  await inCommand(app, async () => {
    await addPost({ title: 'a', votes: 0 })
    await addPost({ title: 'b', votes: 0 })
    await addPost({ title: 'b2', votes: 1 })
    await addPost({ title: 'c', votes: 1 })

    const orThenAnd = Post.query().where('title', 'a').orWhere('title', 'like', 'b%').where('votes', 1)
    assert.deepEqual(sortedIdsOf(await orThenAnd.get()), [1, 3])

    const andGroup = Post.query()
      .where('votes', 1)
      .where((group) => group.where('title', 'a').orWhere('title', 'like', 'b%'))
    assert.deepEqual(sortedIdsOf(await andGroup.get()), [3])

    const orGroup = Post.query()
      .where('title', 'a')
      .orWhere((group) => group.where('title', 'c').where('votes', 1))
    assert.deepEqual(sortedIdsOf(await orGroup.get()), [1, 4])

    const emptyGroup = Post.query()
      .where(() => {})
      .where('title', 'a')
      .orWhere(() => {})
    assert.deepEqual(idsOf(await emptyGroup.get()), [1])
  })
})

test('cannot be made outside a scope', async () => {
  const problem = { message: 'Post.query() was called outside a request, a command and a test.' }

  assert.throws(() => Post.query(), problem)
  await inCommand(app, async () => {
    assert.equal(await Post.query().count(), 0)
  })
})

test('does not reach another row with orWhere', async () => {
  await inCommand(app, async () => {
    await addPosts('a', 'b', 'c')
    const query = Post.query().where('title', 'a').orWhere('title', 'b')

    assert.equal(await query.find(3), null)
    assert.equal(await query.find(9), null)
    assert.equal((await query.find(1))?.title, 'a')
    assert.equal((await query.find(2))?.title, 'b')
  })
})

test('does not let a name become SQL', async (t) => {
  await inCommand(app, async () => {
    await addPosts('a')
    const statements = recordStatements(t)
    assert.throws(() => Post.query().orderBy('id; drop table posts' as any), /has no column/)
    assert.throws(() => Post.query().orderBy('id', 'desc; x' as any), /desc; x/)
    assert.throws(() => Post.query().where('id', '= 1 or 1 =' as any, 1), /= 1 or 1 =/)
    assert.throws(() => Post.query().where('id = 1 or 1' as any, 1), /has no column/)
    assert.throws(() => Post.query().with('constructor' as any), /constructor/)
    assert.deepEqual(statements, [])

    assert.deepEqual(await Post.query().where('title', "'; drop table posts; --").get(), [])
    assert.equal(await Post.query().count(), 1)
  })
})

test('orders and limits', async () => {
  await inCommand(app, async () => {
    await addPost({ votes: 2, createdAt: new Date('2026-01-03') })
    await addPost({ votes: 1, createdAt: new Date('2026-01-01') })
    await addPost({ votes: 3, createdAt: new Date('2026-01-02') })

    assert.deepEqual(idsOf(await Post.query().orderBy('votes').get()), [2, 1, 3])
    assert.deepEqual(idsOf(await Post.query().orderBy('votes', 'desc').get()), [3, 1, 2])
    assert.deepEqual(idsOf(await Post.query().latest().get()), [1, 3, 2])
    assert.deepEqual(idsOf(await Post.query().latest('id').get()), [3, 2, 1])
    assert.deepEqual(idsOf(await Post.query().latest('id').limit(2).get()), [3, 2])
    assert.throws(() => Post.query().limit(-1), RangeError)
    assert.throws(() => Post.query().limit(1.5), RangeError)
  })
})

test('gives the first row by id', async () => {
  await inCommand(app, async () => {
    const user = await addUser()
    await addUser()
    // Postgres writes the changed row behind the other one, and reads it last.
    await user.update({ name: 'Changed' })
    assert.equal((await User.query().first())?.id, user.id)

    const post = await addPost({ votes: 5 })
    await addPost({ votes: 5 })
    await post.update({ body: 'Changed' })
    assert.equal((await Post.query().orderBy('votes', 'desc').first())?.id, post.id)
    assert.deepEqual(idsOf(await Post.query().orderBy('votes', 'desc').limit(1).get()), [post.id])
  })
})

test('does not change a query by running it', async () => {
  await inCommand(app, () => addPosts('a', 'b', 'c'))

  await pageOf('/posts', async () => {
    const query = Post.query()
    await query.first()
    await query.count()
    await query.exists()
    await query.find(1)
    const page = await query.paginate(1)
    assert.equal((await query.get()).length, 3)
    return page
  })
})

test('counts', async () => {
  await inCommand(app, async () => {
    await addPosts(...numbered(15))

    assert.equal(await Post.query().count(), 15)
    assert.equal(await Post.query().limit(5).count(), 5)
    assert.equal(await Post.query().where('id', '>', 10).count(), 5)
    assert.equal(await Post.query().where('id', 1).exists(), true)
    assert.equal(await Post.query().where('id', 99).exists(), false)
  })
})

test('gives 404 when nothing is found', async () => {
  await inCommand(app, async () => {
    for (const query of [Post.query().findOrFail(1), Post.query().firstOrFail()]) {
      const error = await errorOf(query)
      assert.ok(error instanceof HttpError)
      assert.equal(error.status, 404)
    }
    assert.equal(await Post.query().find(1), null)
    assert.equal(await Post.query().first(), null)
  })
})

test('paginates', async () => {
  await inCommand(app, () => addPosts(...numbered(20)))

  const { data, ...rest } = await pageOf('/posts?page=2&sort=x', () => Post.query().latest('id').paginate(15))
  assert.deepEqual(data.map(({ id }) => id), [5, 4, 3, 2, 1])
  assert.deepEqual(rest, {
    currentPage: 2,
    lastPage: 2,
    perPage: 15,
    total: 20,
    prevPageUrl: '/posts?page=1&sort=x',
    nextPageUrl: null,
  })

  const first = await pageOf('/posts?sort=x', () => Post.query().latest('id').paginate(15))
  assert.equal(first.data.length, 15)
  assert.deepEqual([first.prevPageUrl, first.nextPageUrl], [null, '/posts?sort=x&page=2'])

  const limited = await pageOf('/posts?page=2', () => Post.query().limit(5).paginate(3))
  assert.deepEqual([limited.data.length, limited.total, limited.lastPage], [2, 5, 2])
})

test('checks the size of a page', async (t) => {
  await inCommand(app, () => addPosts('a'))
  assert.equal((await pageOf('/posts', () => Post.query().paginate())).perPage, 15)
  const statements = recordStatements(t)

  await inCommand(app, async () => {
    for (const perPage of [0, -5, 1.5]) {
      assert.ok((await errorOf(Post.query().paginate(perPage))) instanceof RangeError)
    }
  })

  assert.deepEqual(statements, [])
})

test('uses page 1 for a page that is not valid', async () => {
  await inCommand(app, () => addPosts('a', 'b'))

  const queries = ['?page=abc', '?page=0', '?page=-1', '?page=1.5', '?page=', '?page=99999999999999999999', '']
  for (const query of queries) {
    const page = await pageOf(`/posts${query}`, () => Post.query().paginate(1))
    assert.deepEqual([page.currentPage, page.data[0]?.id], [1, 1], query)
  }
})

test('gives no rows after the last page', async () => {
  const empty = await pageOf('/posts', () => Post.query().paginate())
  assert.deepEqual([empty.data, empty.lastPage, empty.total], [[], 1, 0])
  assert.deepEqual([empty.prevPageUrl, empty.nextPageUrl], [null, null])

  await inCommand(app, () => addPosts(...numbered(20)))
  const page = await pageOf('/posts?page=3', () => Post.query().paginate())
  assert.deepEqual([page.data, page.currentPage], [[], 3])
  assert.deepEqual([page.prevPageUrl, page.nextPageUrl], ['/posts?page=2', null])
})

test('does not repeat a row on the next page', async () => {
  const createdAt = new Date()
  await inCommand(app, async () => {
    for (const title of numbered(20)) await addPost({ title, createdAt })
  })

  const pages = [1, 2].map((page) => pageOf(`/posts?page=${page}`, () => Post.query().latest().paginate(15)))

  const ids = (await Promise.all(pages)).flatMap(({ data }) => data.map(({ id }) => id))
  assert.equal(new Set(ids).size, 20)
})

test('runs in the transaction that executes it', async () => {
  const problem = new Error('no')
  await inCommand(app, async () => {
    const outside = Post.query()
    let inside = Post.query()
    const failing = db.transaction(async () => {
      inside = Post.query()
      await addPost()
      assert.equal(await outside.count(), 1)
      throw problem
    })

    assert.equal(await errorOf(failing), problem)
    assert.equal(await outside.count(), 0)
    assert.match((await errorOf(inside.get())).message, ENDED_TRANSACTION)
  })
})
