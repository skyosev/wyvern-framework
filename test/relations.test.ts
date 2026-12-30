import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { schema } from '../src/database/schema.ts'
import { id, integer, model } from '../src/index.ts'
import { addPost, addUser, createTables, databaseApp, inCommand, ownDatabase, recordStatements } from './database.ts'
import { errorOf } from './helpers.ts'
import { Comment } from './types/comment.ts'
import { Post } from './types/post.ts'
import { User } from './types/user.ts'

const { url, client } = await ownDatabase()
const { app } = databaseApp(url)
await inCommand(app, createTables)

beforeEach(async () => {
  await client.query('truncate users, posts, comments restart identity')
})

const idsOf = (models: { id: number }[]) => models.map(({ id }) => id)

test('loads a relationship with one more query', async (t) => {
  await inCommand(app, async () => {
    for (let n = 0; n < 3; n++) await addUser()
    for (let n = 0; n < 15; n++) await addPost({ userId: (n % 3) + 1 })
    const statements = recordStatements(t)

    const posts = await Post.query().with('user').get()

    assert.equal(statements.length, 2)
    assert.equal(posts.length, 15)
    for (const post of posts) assert.equal(post.user.value.id, post.userId)
  })
})

test('loads several relationships', async (t) => {
  await inCommand(app, async () => {
    const author = await addUser()
    const editor = await addUser()
    await addPost({ userId: author.id, editorId: editor.id })
    await addPost({ userId: author.id })
    await Comment.create({ postId: 1, body: 'First' })
    await Comment.create({ postId: 1, body: 'Second' })
    const statements = recordStatements(t)

    const [edited, plain] = await Post.query().with('user', 'editor', 'comments').orderBy('id').get()

    assert.equal(statements.length, 4)
    assert.equal(edited?.user.value.id, author.id)
    assert.equal(edited?.editor.value?.id, editor.id)
    assert.deepEqual(edited?.comments.value.map(({ body }) => body), ['First', 'Second'])
    assert.equal(plain?.editor.value, null)
    assert.deepEqual(plain?.comments.value, [])

    statements.length = 0
    await Post.query().with('user', 'user').with('user').get()
    assert.equal(statements.length, 2)
  })
})

test('runs no second query without rows', async (t) => {
  await inCommand(app, async () => {
    const statements = recordStatements(t)
    assert.deepEqual(await Post.query().with('user').get(), [])
    assert.equal(statements.length, 1)

    await addPost()
    statements.length = 0
    const [post] = await Post.query().with('editor').get()
    assert.equal(post?.editor.value, null)
    assert.equal(statements.length, 1)
  })
})

test('reads a relationship again', async (t) => {
  await inCommand(app, async () => {
    const user = await addUser({ name: 'Old' })
    const other = await addUser()
    const first = await addPost({ userId: user.id })
    await addPost({ userId: other.id })
    await addPost({ userId: user.id })
    // Postgres writes the changed row, and its entries in the indexes, behind the other ones, and reads it last.
    await first.update({ title: 'Changed' })
    const post = await Post.query().with('user').firstOrFail()
    await user.update({ name: 'New' })
    const statements = recordStatements(t)

    assert.equal((await post.user.get()).name, 'New')
    assert.equal((await post.user.get()).name, 'New')
    assert.equal(statements.length, 2)
    assert.equal(post.user.value.name, 'Old')
    assert.deepEqual(idsOf(await user.posts.get()), [1, 3])
  })
})

test('follows a changed foreign key', async () => {
  await inCommand(app, async () => {
    const editor = await addUser()
    await addPost({ editorId: editor.id })
    const post = await Post.query().with('editor').firstOrFail()

    await post.update({ editorId: null })

    assert.equal(post.editor.value?.id, editor.id)
    assert.equal(await post.editor.get(), null)
  })
})

test('loads one row of hasOne', async () => {
  await inCommand(app, async () => {
    const { id } = await addUser()
    const first = await addPost({ editorId: id })
    await addPost({ editorId: id })
    // Postgres writes the changed row behind the other one, and reads it last.
    await first.update({ body: 'Changed' })

    const user = await User.query().with('profilePost').firstOrFail()

    assert.equal(user.profilePost.value?.id, first.id)
    assert.equal((await user.profilePost.get())?.id, first.id)
    assert.equal(await (await addUser()).profilePost.get(), null)
  })
})

test('names what was not loaded', async () => {
  await inCommand(app, async () => {
    const post = await addPost()
    const user = await addUser()

    const read = () => (post as any).user.value
    for (const part of [/Post/, /User/, /userId/, /with\(\.\.\.\)/]) assert.throws(read, part)
    assert.throws(() => (user as any).posts.value, /User.*Post.*userId/)
  })
})

test('names a getter that is not a relationship', async () => {
  class Reader extends model('users', { id: id() }) {
    get broken() {
      return (this as any).missing.posts
    }
  }
  await inCommand(app, async () => {
    for (const read of [() => User.query().with('initials' as any), () => User.query().whereHas('initials' as any)]) {
      assert.throws(read, {
        message:
          'The getter "initials" of User reads the column "name", ' +
          'which has no value without a row, so it cannot be used as a relationship.',
      })
    }

    const reads = [() => Reader.query().with('broken' as any), () => Reader.query().whereHas('broken' as any)]

    for (const read of reads) {
      assert.throws(read, (error: Error) => {
        assert.equal(error.message, 'The getter "broken" of Reader failed without a row, so it cannot be used as a relationship.')
        assert.ok(error.cause instanceof TypeError)
        return true
      })
    }
  })
})

test('names a missing parent', async () => {
  await inCommand(app, async () => {
    const post = await addPost({ userId: 9 })

    for (const query of [Post.query().with('user').get(), post.user.get()]) {
      assert.match((await errorOf(query)).message, /Post 1\b.*userId 9\b.*User/)
    }
  })
})

test('filters by a relationship', async () => {
  await inCommand(app, async () => {
    for (const name of ['A', 'B', 'C']) await addUser({ name })
    for (const userId of [1, 2, 3, 9]) await addPost({ userId })
    for (const postId of [2, 2, 4]) await Comment.create({ postId, body: 'Text' })

    const byAOrB = Post.query().whereHas('user', (user) => user.where('name', 'A').orWhere('name', 'B'))
    assert.deepEqual(idsOf(await byAOrB.orderBy('id').get()), [1, 2])
    assert.deepEqual(idsOf(await Post.query().whereHas('comments').orderBy('id').get()), [2, 4])
  })
})

test('filters by a relationship to the same table', async () => {
  await inCommand(app, async () => {
    const x = await Comment.create({ postId: 1, body: 'x' })
    await Comment.create({ postId: 1, body: 'y' })
    const reply = await Comment.create({ postId: 1, parentId: x.id, body: 'reply' })
    await Comment.create({ postId: 1, parentId: reply.id, body: 'deep' })
    const idsWhere = async (query: { orderBy(column: 'id'): { get(): Promise<Comment[]> } }) =>
      idsOf(await query.orderBy('id').get())

    assert.deepEqual(await idsWhere(Comment.query().whereHas('replies')), [x.id, reply.id])
    assert.deepEqual(await idsWhere(Comment.query().whereHas('parent', (parent) => parent.where('body', 'x'))), [
      reply.id,
    ])
    const twoLevels = Comment.query().whereHas('replies', (first) => first.whereHas('replies'))
    assert.deepEqual(await idsWhere(twoLevels), [x.id])
    const grouped = Comment.query().whereHas('replies', (first) =>
      first.where((group) => group.where('body', 'reply').orWhere('body', 'none')),
    )
    assert.deepEqual(await idsWhere(grouped), [x.id])
  })
})

test('filters a table whose name ends with a number', async () => {
  class Item extends model('items', { id: id(), boxId: integer() }) {}
  class Box extends model('items_1', { id: id() }) {
    get items() {
      return this.hasMany(Item, 'boxId')
    }
  }

  await inCommand(app, async () => {
    await schema.create('items_1', (table) => table.id())
    await schema.create('items', (table) => {
      table.id()
      table.bigint('box_id')
    })
    const full = await Box.create({})
    await Box.create({})
    await Item.create({ boxId: full.id })
    await Item.create({ boxId: full.id })

    assert.deepEqual(idsOf(await Box.query().whereHas('items').get()), [full.id])
  })
})

test('filters a table with the longest name that Postgres keeps', async () => {
  const longestName = 'n'.repeat(63)
  class Branch extends model(longestName, { id: id(), parentId: integer().nullable() }) {
    get children() {
      return this.hasMany(Branch, 'parentId')
    }
  }

  await inCommand(app, async () => {
    await schema.create(longestName, (table) => {
      table.id()
      table.bigint('parent_id').nullable()
    })
    const parent = await Branch.create({})
    await Branch.create({ parentId: parent.id })

    assert.deepEqual(idsOf(await Branch.query().whereHas('children').get()), [parent.id])
  })
})
