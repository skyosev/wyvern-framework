import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { id, model, string } from '../src/index.ts'
import { addComment, addPost, addUser, createBlogTables, day } from './blog.ts'
import { databaseApp, inCommand, ownDatabase, recordStatements } from './database.ts'
import { errorOf, send } from './helpers.ts'
import { Comment, Letter, Post, User } from './types/blog.ts'

const { url, client } = await ownDatabase()
const { app } = databaseApp(url)
await inCommand(app, createBlogTables)

beforeEach(async () => {
  await client.query('truncate users, posts, videos, comments, letters, owners restart identity')
})

const idsOf = (models: { id: number }[]) => models.map(({ id }) => id)

type AnyModel = { query(): any }

/** The ids of the related models of each owner. Checks that every use of the relationship finds the same ones. */
async function idsEverywhere(Owner: AnyModel, name: string, Related: AnyModel): Promise<number[][]> {
  const listOf = (value: any): { id: number }[] => (Array.isArray(value) ? value : value === null ? [] : [value])
  const owners = await Owner.query().with(name).orderBy('id').get()
  const loaded: number[][] = owners.map((owner: any) => idsOf(listOf(owner[name].value)))

  for (const [index, owner] of owners.entries()) {
    assert.deepEqual(idsOf(listOf(await owner[name].get())), loaded[index], 'get()')
    assert.deepEqual(idsOf(await owner[name].query().orderBy('id').get()), loaded[index], 'query()')
  }

  const ownersWhere = (isFound: (ids: number[]) => boolean) =>
    idsOf(owners.filter((_: unknown, index: number) => isFound(loaded[index]!)))
  const withAny = await Owner.query().whereHas(name).orderBy('id').get()
  assert.deepEqual(idsOf(withAny), ownersWhere((ids) => ids.length > 0), 'whereHas without conditions')
  for (const { id } of await Related.query().get()) {
    const found = await Owner.query().whereHas(name, (related: any) => related.where('id', id)).orderBy('id').get()
    assert.deepEqual(idsOf(found), ownersWhere((ids) => ids.includes(id)), `whereHas with the id ${id}`)
  }
  return loaded
}

test('filters a relationship', async () => {
  await inCommand(app, async () => {
    const user = await addUser()
    await addUser()
    await addPost({ publishedAt: day(1), votes: 1 })
    await addPost({ publishedAt: day(2), votes: 2 })
    await addPost({ publishedAt: null, votes: 1 })
    await addPost({ publishedAt: day(3), votes: 2, userId: 2 })

    assert.deepEqual(await idsEverywhere(User, 'publishedPosts', Post), [[1, 2], [4]])
    const published = user.publishedPosts.query().where('votes', 1).orWhere('votes', 2)
    assert.deepEqual(idsOf(await published.orderBy('id').get()), [1, 2])
    const either = user.posts.filtered((posts) => posts.where('votes', 1).orWhere('votes', 2))
    assert.deepEqual(idsOf(await either.get()), [1, 2, 3])
  })
})

test('filters a parent', async () => {
  await inCommand(app, async () => {
    await addUser({ name: 'Taylor' })
    await addUser({ name: 'Other' })
    await addPost({ userId: 1 })
    await addPost({ userId: 2 })

    assert.deepEqual(await idsEverywhere(Post, 'taylor', User), [[1], []])
    assert.equal(await (await Post.findOrFail(2)).taylor.get(), null)
  })
})

test('picks the latest row', async () => {
  await inCommand(app, async () => {
    for (let n = 0; n < 2; n++) await addUser()
    for (const n of [1, 3, 3]) await addPost({ publishedAt: day(n) })
    await addPost({ publishedAt: null })
    await addPost({ publishedAt: null, userId: 2 })

    assert.deepEqual(await idsEverywhere(User, 'latestPost', Post), [[3], []])
    assert.deepEqual(await idsEverywhere(User, 'latestPublishedPost', Post), [[3], []])
    assert.equal(await (await User.findOrFail(2)).latestPost.get(), null)
  })
})

test('decides equal rows by id in the direction of the last column', async () => {
  await inCommand(app, async () => {
    const user = await addUser()
    for (let n = 0; n < 3; n++) await addPost({ publishedAt: day(1) })

    const lowest = user.posts.one((posts) => posts.latest('votes').orderBy('publishedAt'))
    assert.equal((await lowest.get())?.id, 1)
    const highest = user.posts.one((posts) => posts.orderBy('votes').latest('publishedAt'))
    assert.equal((await highest.get())?.id, 3)
  })
})

test('filters after the pick', async () => {
  await inCommand(app, async () => {
    const user = await addUser()
    const older = await addPost({ publishedAt: day(1), votes: 9 })
    await addPost({ publishedAt: day(2), votes: 0 })

    assert.deepEqual(await User.query().whereHas('latestPost', (post) => post.where('votes', 9)).get(), [])
    assert.equal(await user.latestPost.filtered((post) => post.where('votes', 9)).get(), null)
    const popular = user.posts.filtered((posts) => posts.where('votes', 9))
    assert.equal((await popular.one((posts) => posts.latest('publishedAt')).get())?.id, older.id)
  })
})

test('picks the lowest id without an order', async () => {
  await inCommand(app, async () => {
    const user = await addUser()
    const first = await addPost()
    await addPost()
    // Postgres writes the changed row behind the other one.
    await first.update({ body: 'Changed' })

    assert.equal((await user.posts.one(() => {}).get())?.id, first.id)
  })
})

test('uses one row of a hasOne everywhere', async () => {
  class Author extends model('users', { id: id() }) {
    get post() {
      return this.hasOne(Post, 'userId')
    }
  }

  await inCommand(app, async () => {
    for (let n = 0; n < 2; n++) await addUser()
    const lower = await addPost({ votes: 1 })
    await addPost({ votes: 2 })
    // Postgres writes the changed row behind the other one.
    await lower.update({ body: 'Changed' })

    assert.deepEqual(await idsEverywhere(Author, 'post', Post), [[lower.id], []])
    assert.deepEqual(await Author.query().whereHas('post', (post) => post.where('votes', 2)).get(), [])
  })
})

test('goes through a relationship', async () => {
  await inCommand(app, async () => {
    for (const userId of [1, 2, 2]) {
      await addUser()
      await addPost({ userId })
    }
    for (const n of [3, 1, 2]) await addComment({ commentableId: 1, createdAt: day(n) })
    await addComment({ commentableId: 2, createdAt: day(1) })
    for (const n of [2, 3]) await addComment({ commentableId: 3, createdAt: day(n) })
    await addComment({ commentableId: 1, commentableType: 'video', createdAt: day(9) })

    assert.deepEqual(await idsEverywhere(User, 'postComments', Comment), [[1, 2, 3], [4, 5, 6], []])

    const limited = User.query().with('postComments', (comments) => comments.latest().limit(2))
    const users = await limited.orderBy('id').get()
    assert.deepEqual(users.map(({ postComments }) => idsOf(postComments.value)), [[1, 3], [6, 5], []])
    const [user] = users
    assert.deepEqual(idsOf(await user!.postComments.query().latest().limit(2).get()), [1, 3])
    assert.equal((await user!.postComments.query().latest().first())?.id, 1)
  })
})

test('filters and picks the target of a through', async () => {
  await inCommand(app, async () => {
    const user = await addUser()
    await addPost()
    for (const approved of [false, true, false]) await addComment({ approved })

    // A post has no such column.
    assert.deepEqual(idsOf(await user.postComments.filtered((c) => c.where('approved', true)).get()), [2])
    assert.equal((await user.postComments.one((c) => c.orderBy('approved', 'desc')).get())?.id, 2)
  })
})

test('gives each related model once', async () => {
  class Author extends model('users', { id: id() }) {
    get posts() {
      return this.hasMany(Post, 'userId')
    }

    get authorsOfPosts() {
      return this.posts.through((post) => post.user)
    }
  }

  await inCommand(app, async () => {
    const user = await addUser()
    await addUser()
    for (const userId of [1, 1, 1, 2, 2]) await addPost({ userId })

    assert.deepEqual(await idsEverywhere(Author, 'authorsOfPosts', User), [[1], [2]])
    assert.equal(await user.posts.through((post) => post.user).query().count(), 1)
    const limited = Author.query().with('authorsOfPosts', (users) => users.limit(2))
    const authors = await limited.orderBy('id').get()
    assert.deepEqual(authors.map(({ authorsOfPosts }) => idsOf(authorsOfPosts.value)), [[1], [2]])
  })
})

test('picks in the second step for each row of the first', async () => {
  class Author extends model('users', { id: id() }) {
    get posts() {
      return this.hasMany(Post, 'userId')
    }

    get firstComments() {
      return this.posts.through((post) =>
        post.hasOne(Comment, 'commentableId', { where: { commentableType: 'post' } }),
      )
    }
  }

  await inCommand(app, async () => {
    const user = await addUser()
    for (const userId of [1, 1, 2]) await addPost({ userId })
    await addComment({ commentableId: 2, createdAt: day(3) })
    await addComment({ commentableId: 2, createdAt: day(2) })
    await addComment({ commentableId: 1, createdAt: day(1) })
    await addComment({ commentableId: 1, createdAt: day(5) })
    await addComment({ commentableId: 3, createdAt: day(9) })

    assert.deepEqual(await idsEverywhere(User, 'latestComments', Comment), [[1, 4]])
    assert.equal(await user.latestComments.query().count(), 2)
    assert.deepEqual(await idsEverywhere(User, 'latestComment', Comment), [[4]])
    assert.deepEqual(await idsEverywhere(Author, 'firstComments', Comment), [[1, 3]])
  })
})

test('goes through two relationships in a row', async () => {
  class Author extends model('users', { id: id() }) {
    get posts() {
      return this.hasMany(Post, 'userId')
    }

    get commenters() {
      return this.posts.through((post) => post.comments).through((comment) => comment.user)
    }

    get latestCommenters() {
      return this.posts
        .through((post) => post.latestComment)
        .through((comment) => comment.hasOne(User, 'id', { ownKey: 'userId' }))
    }
  }

  await inCommand(app, async () => {
    for (let n = 0; n < 4; n++) await addUser()
    for (const userId of [1, 1, 2]) await addPost({ userId })
    await addComment({ commentableId: 1, userId: 2, createdAt: day(2) })
    await addComment({ commentableId: 1, userId: 3, createdAt: day(1) })
    await addComment({ commentableId: 2, userId: 4, createdAt: day(1) })
    await addComment({ commentableId: 3, userId: 1, createdAt: day(1) })

    assert.deepEqual(await idsEverywhere(Author, 'commenters', User), [[2, 3, 4], [1], [], []])
    assert.deepEqual(await idsEverywhere(Author, 'latestCommenters', User), [[2, 4], [1], [], []])
  })
})

test('goes through a picked row', async () => {
  await inCommand(app, async () => {
    for (let n = 0; n < 2; n++) await addUser()
    await addPost({ publishedAt: day(2) })
    await addPost({ publishedAt: day(1) })
    for (const commentableId of [1, 2, 1]) await addComment({ commentableId })

    assert.deepEqual(await idsEverywhere(User, 'commentsOnLatest', Comment), [[1, 3], []])
  })
})

test('filters the table between', async () => {
  await inCommand(app, async () => {
    const user = await addUser()
    for (const title of ['a', 'b']) await addPost({ title })
    await addPost({ title: 'a', userId: 2 })
    for (const commentableId of [1, 2, 3]) await addComment({ commentableId })

    const onA = user.posts.filtered((posts) => posts.where('title', 'a')).through((post) => post.comments)

    assert.deepEqual(idsOf(await onA.query().get()), [1])
  })
})

test('goes through a parent', async () => {
  await inCommand(app, async () => {
    for (let n = 0; n < 2; n++) await addUser()
    for (const userId of [1, 2, 1]) await addPost({ userId })

    assert.deepEqual(await idsEverywhere(Post, 'postsOfAuthor', Post), [[1, 3], [2], [1, 3]])
  })
})

test('finds only the latest model of a route', async () => {
  await inCommand(app, async () => {
    await addUser()
    for (const n of [1, 2]) await addPost({ publishedAt: day(n) })
  })
  const { app: nested } = databaseApp(url, {
    web: (route) =>
      route.get('/latest/:post', async (request) => {
        const user = await User.findOrFail(1)
        return new Response((await request.model(user.latestPost.query())).title)
      }),
  })

  assert.equal((await send(nested, '/latest/2')).status, 200)
  assert.equal((await send(nested, '/latest/1')).status, 404)
})

test('names a wrong step', async () => {
  await inCommand(app, async () => {
    const user = await addUser()

    assert.throws(() => user.posts.through((post) => post.title as any), {
      message: 'The callback of through gives no relationship of Post.',
    })
    const needsRow = () => user.posts.through((post) => (post.title.length > 3 ? post.comments : post.latestComment))
    assert.throws(needsRow, (error: Error) => {
      assert.equal(
        error.message,
        'The callback of through of Post failed without a row, so it cannot be used as a relationship.',
      )
      assert.ok(error.cause instanceof TypeError)
      return true
    })
  })
})

test('names a wrong step of a getter', async () => {
  class Author extends model('users', { id: id() }) {
    get posts() {
      return this.hasMany(Post, 'userId')
    }

    get titles() {
      return this.posts.through((post) => post.title as any)
    }

    get postsOfAnother() {
      return this.posts.through(() => this.posts)
    }

    get longPosts() {
      return this.posts.through((post) => (post.title.length > 3 ? post.comments : post.latestComment))
    }
  }

  await inCommand(app, async () => {
    const withRelation = (name: string) => () => Author.query().with(name as any)

    assert.throws(withRelation('titles'), { message: 'The callback of through gives no relationship of Post.' })
    assert.throws(withRelation('postsOfAnother'), {
      message: 'The callback of through of Post must start from the model that it gets.',
    })
    assert.throws(withRelation('longPosts'), (error: Error) => {
      assert.equal(
        error.message,
        'The callback of through of Post failed without a row, so it cannot be used as a relationship.',
      )
      assert.ok(error.cause instanceof TypeError)
      return true
    })
  })
})

test('goes only through the model that it gets', async () => {
  await inCommand(app, async () => {
    const user = await addUser()
    const other = await addPost()
    const refused = { message: 'The callback of through of Post must start from the model that it gets.' }

    assert.throws(() => user.posts.through(() => user.posts), refused)
    assert.throws(() => user.posts.through(() => other.comments), refused)

    class Reader extends model('users', { id: id() }) {
      get otherComments() {
        return other.comments
      }
    }
    assert.throws(() => Reader.query().with('otherComments'), {
      message: 'The getter "otherComments" of Reader must start from the model that it gets.',
    })
  })
})

test('names two keys of a second step that do not fit', async () => {
  class Entry extends model('posts', { id: id() }) {
    get letters() {
      return this.hasMany(Letter, 'authorEmail')
    }
  }
  class Author extends model('users', { id: id() }) {
    get letters() {
      return this.hasMany(Entry, 'id').through((entry) => entry.letters)
    }
  }

  await inCommand(app, async () => {
    assert.throws(() => Author.query().with('letters'), {
      message:
        'Entry.id and Letter.authorEmail cannot be the keys of a relationship, ' +
        'because one holds whole numbers and the other text.',
    })
  })
})

test('names the model that was not loaded', async () => {
  await inCommand(app, async () => {
    const user = await addUser()
    const valueOf = (relation: object) => (relation as { value: unknown }).value

    assert.throws(() => valueOf(user.latestPost), {
      message:
        'This User was read without its relationship to Post (userId). Add it to with(...), or read it with .get().',
    })
    assert.throws(() => valueOf(user.postComments), {
      message: 'This User was read without its relationship to Comment. Add it to with(...), or read it with .get().',
    })
  })
})

test('finds an owner by a row that a pick would find', async (t) => {
  class Author extends model('users', { id: id(), name: string() }) {
    get post() {
      return this.hasOne(Post, 'userId')
    }
  }

  await inCommand(app, async () => {
    for (let n = 0; n < 3; n++) await addUser()
    await addPost({ userId: 1, publishedAt: day(1) })
    await addPost({ userId: 2, publishedAt: null })

    assert.deepEqual(idsOf(await User.query().whereHas('latestPost').get()), [1])
    const statements = recordStatements(t)
    assert.deepEqual(idsOf(await Author.query().whereHas('post').orderBy('id').get()), [1, 2])
    assert.equal(statements.length, 1)
    assert.doesNotMatch(statements[0]!, /limit/)
  })
})

test('ignores an order after the id', async () => {
  class Author extends model('users', { id: id() }) {
    get firstPost() {
      return this.hasMany(Post, 'userId').one((posts) => posts.orderBy('id').orderBy('publishedAt').orderBy('editorId'))
    }
  }

  await inCommand(app, async () => {
    await addUser()
    await addPost({ publishedAt: null })

    assert.deepEqual(await idsEverywhere(Author, 'firstPost', Post), [[1]])
  })
})

test('names an unknown direction', async (t) => {
  await inCommand(app, async () => {
    const user = await addUser()
    const statements = recordStatements(t)

    const error = await errorOf(user.posts.one((posts) => posts.orderBy('votes', 'down' as any)).get())

    assert.equal(error.message, 'orderBy does not know the direction "down".')
    assert.deepEqual(statements, [])
  })
})
