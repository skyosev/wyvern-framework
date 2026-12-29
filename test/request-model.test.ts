import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { id, model, string } from '../src/index.ts'
import type { Request } from '../src/index.ts'
import type { Handler } from '../src/routing.ts'
import { addPost, addUser, createTables, databaseApp, inCommand, ownDatabase, recordStatements } from './database.ts'
import { send } from './helpers.ts'
import { Post } from './types/post.ts'

const { url, client } = await ownDatabase()
const { app } = databaseApp(url)
await inCommand(app, createTables)

beforeEach(async () => {
  await client.query('truncate users, posts, comments restart identity')
})

const titleOf = async (request: Request) => new Response((await request.model(Post)).title)

function appWith(handler: Handler, path = '/posts/:post') {
  return databaseApp(url, { web: (route) => route.get(path, handler), api: (route) => route.get(path, handler) })
}

test('finds the model of the parameter', async () => {
  class BlogPost extends model('posts', { id: id(), title: string() }) {}
  await inCommand(app, async () => {
    await addPost({ title: 'First' })
    await addPost({ title: 'Second' })
  })

  assert.equal(await (await send(appWith(titleOf).app, '/posts/1')).text(), 'First')
  const { app: blog } = appWith(async (request) => new Response((await request.model(BlogPost)).title), '/:blogPost')
  assert.equal(await (await send(blog, '/2')).text(), 'Second')
})

test('takes a query', async () => {
  await inCommand(app, async () => {
    const { id: userId } = await addUser({ name: 'Taylor' })
    await addPost({ userId })
  })
  const { app: withUser } = appWith(async (request) => {
    const post = await request.model(Post.query().with('user'))
    return new Response(post.user.value.name)
  })

  assert.equal(await (await send(withUser, '/posts/1')).text(), 'Taylor')
})

test('does not find a row that the id does not name', async () => {
  await inCommand(app, async () => {
    for (const title of ['a', 'b', 'c']) await addPost({ title })
  })
  const { app: filtered } = appWith(async (request) => {
    const post = await request.model(Post.query().where('title', 'a').orWhere('title', 'b'))
    return new Response(post.title)
  })

  assert.equal((await send(filtered, '/posts/3')).status, 404)
  assert.equal(await (await send(filtered, '/posts/2')).text(), 'b')
})

test('gives 404 without a query for an id that is not valid', async (t) => {
  await inCommand(app, () => addPost())
  const { app: posts, logs } = appWith(titleOf)
  const statements = recordStatements(t)

  for (const text of ['abc', '99999999999999999999', '9007199254740993', '-1', '1.5', '0x1', '%201']) {
    assert.equal((await send(posts, `/posts/${text}`)).status, 404, text)
  }

  assert.deepEqual(statements.filter((statement) => statement.includes('posts')), [])
  assert.deepEqual(logs, [])
})

test('gives 404 when there is no row', async () => {
  const { app: posts } = appWith(titleOf)

  assert.equal((await send(posts, '/posts/999')).status, 404)
  const response = await send(posts, '/api/posts/999')
  assert.equal(response.status, 404)
  assert.deepEqual(await response.json(), { message: 'Not Found' })
})

test('names a missing parameter', async () => {
  const { app: wrong, logs } = appWith(titleOf, '/x/:id')

  assert.equal((await send(wrong, '/x/1')).status, 500)
  assert.match((logs[0]?.error as Error).message, /:post/)
})
