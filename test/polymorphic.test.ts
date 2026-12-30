import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import type { TestContext } from 'node:test'
import { id, integer, json, model, string } from '../src/index.ts'
import type { Query } from '../src/index.ts'
import type { Columns } from '../src/database/columns.ts'
import type { CreateOf } from '../src/database/model.ts'
import { addComment, addPost, addUser, createBlogTables } from './blog.ts'
import { databaseApp, holdAnswer, inCommand, ownDatabase, recordStatements, untilWaiting } from './database.ts'
import { errorOf } from './helpers.ts'
import { Comment, Image, Post, Tag, taggables, User, Video } from './types/blog.ts'

const LIMIT = { timeout: 10_000 }
const CHANGED_WHILE_LOADING = { message: 'Comment.commentable cannot be loaded while commentableType changes.' }
const OWNER_CHANGED_WHILE_LOADING = 'Image.owner cannot be loaded while ownerType changes.'

class LabelledVideo extends Video {
  get labels() {
    return this.belongsToMany(Tag, taggables, 'taggableId', 'tagId', { where: { taggableType: 'video' } })
  }
}

class Label extends Tag {
  get labelledPosts() {
    return this.belongsToMany(Post, taggables, 'tagId', 'taggableId', { where: { taggableType: 'post' } })
  }

  get labelledVideos() {
    return this.belongsToMany(Video, taggables, 'tagId', 'taggableId', { where: { taggableType: 'video' } })
  }
}

const { url, client } = await ownDatabase()
const { app } = databaseApp(url)
await inCommand(app, createBlogTables)
await client.query('create table odds (id bigint primary key, kind text, parent_id text)')

beforeEach(async () => {
  await client.query('truncate users, posts, videos, comments, images, tags, taggables, odds restart identity')
})

const idsOf = (models: { id: number }[]) => models.map(({ id }) => id)
const sentBy = (model: object) => JSON.parse(JSON.stringify(model))
const addVideo = () => Video.create({ name: 'Video', userId: 1 })
const addImage = (values: Partial<CreateOf<Image>>) => Image.create({ url: 'a.png', ...values })
const onVideo = { commentableType: 'video' } as const

/** Comment 1 is on post 1, comment 2 on video 1, and comment 3 on a post that is gone. */
async function addCommentsOnEachKind(): Promise<void> {
  await addUser()
  await addPost({ title: 'First' })
  await addVideo()
  await addComment()
  await addComment(onVideo)
  await addComment({ commentableId: 77 })
}

/** Another connection holds the locks of `statement` until `release`, or until the test ends. */
async function holdLocks(t: TestContext, statement: string): Promise<() => Promise<unknown>> {
  t.after(() => client.query('rollback'))
  await client.query('begin')
  await client.query(statement)
  return () => client.query('commit')
}

/** Changes the type of `owner` while `load` waits for the table of the posts. Gives the error of `load`. */
async function errorOfLoadDuring(t: TestContext, load: () => Promise<unknown>, change: () => Promise<unknown>) {
  const release = await holdLocks(t, 'lock table posts')
  const error = errorOf(load())
  await untilWaiting(client, /from "posts"/)
  await change()
  await release()
  return error
}

test('loads each kind with one query', async (t) => {
  await inCommand(app, async () => {
    await addUser()
    for (let n = 0; n < 5; n++) {
      await addPost()
      await addVideo()
    }
    for (let n = 0; n < 50; n++) {
      await addComment({ commentableType: n % 2 === 0 ? 'post' : 'video', commentableId: (n % 5) + 1 })
    }
    const statements = recordStatements(t)

    const comments = await Comment.query().with('commentable').get()

    assert.equal(statements.length, 3)
    assert.equal(comments.length, 50)
    for (const { commentableType, commentableId, commentable } of comments) {
      assert.ok(commentable.value instanceof (commentableType === 'post' ? Post : Video))
      assert.equal(commentable.value.id, commentableId)
    }

    await Comment.query().where('commentableType', 'post').with('commentable').get()
    assert.equal(statements.length, 5)
  })
})

test('loads more for one kind', async (t) => {
  await inCommand(app, async () => {
    await addCommentsOnEachKind()
    const statements = recordStatements(t)

    const comments = await Comment.query()
      .with('commentable', { post: (posts) => posts.with('user').withCount('comments') })
      .orderBy('id')
      .get()

    assert.equal(statements.length, 4)
    const [onPost, second, onNothing] = comments
    assert.ok(onPost?.commentableType === 'post' && second?.commentableType === 'video')
    assert.equal(onPost.commentable.value?.user.value.id, 1)
    assert.equal(onPost.commentable.value.commentsCount, 1)
    assert.equal(second.commentable.value?.name, 'Video')
    assert.equal(Object.hasOwn(second.commentable.value, 'channel'), false)
    assert.equal(onNothing?.commentable.value, null)
  })
})

test('refuses to run the query of a kind', async (t) => {
  await inCommand(app, async () => {
    const statements = recordStatements(t)
    let result: Promise<unknown> | undefined

    Comment.query().with('commentable', {
      post: (posts) => {
        result = (posts as unknown as Query<any, any>).get()
        return posts
      },
    })

    await assert.rejects(result!, {
      message: 'This query of Post only says what to load with a model, so it cannot run.',
    })
    assert.equal(statements.length, 0)
  })
})

test('refuses another query from the callback of a kind', async () => {
  await inCommand(app, async () => {
    assert.throws(() => Comment.query().with('commentable', { post: () => Post.query() }), {
      message: "The callback of with('commentable') must return the query that it gets.",
    })
    assert.throws(() => Comment.query().with('commentable').with('commentable', { post: (posts) => posts }), {
      message: "with('commentable') is called twice, and one of the calls has a callback.",
    })
  })
})

test('keeps kinds with one id apart', async () => {
  await inCommand(app, async () => {
    await addUser()
    const post = await addPost()
    await addVideo()
    await addComment()
    await addComment(onVideo)
    await client.query("insert into tags (id, name) values (9, 'Go')")
    const video = await LabelledVideo.findOrFail(1)
    const tag = await Label.findOrFail(9)

    assert.deepEqual(idsOf(await post.comments.get()), [1])
    assert.deepEqual(idsOf(await video.comments.get()), [2])

    await post.labels.attach(9)
    await video.labels.attach(9)
    await post.labels.sync([])

    assert.deepEqual(idsOf(await post.labels.get()), [])
    assert.deepEqual(idsOf(await video.labels.get()), [9])
    assert.deepEqual(idsOf(await tag.labelledPosts.get()), [])
    assert.deepEqual(idsOf(await tag.labelledVideos.get()), [1])
  })
})

test('gives null without a parent', async (t) => {
  await inCommand(app, async () => {
    await addPost()
    await addImage({ ownerType: 'post', ownerId: 77 })
    await addImage({})
    await addImage({ ownerType: 'post', ownerId: null })
    await addImage({ ownerType: null, ownerId: 1 })
    const statements = recordStatements(t)

    for (const [imageId, queriesForParent] of [[1, 1], [2, 0], [3, 0], [4, 0]] as const) {
      statements.length = 0
      const image = await Image.query().with('owner').findOrFail(imageId)
      assert.equal(image.owner.value, null)
      assert.equal(statements.length, 1 + queriesForParent)

      statements.length = 0
      assert.equal(await image.owner.get(), null)
      assert.equal(statements.length, queriesForParent)
    }
  })
})

test('names an unknown kind', async (t) => {
  await inCommand(app, async () => {
    await addPost()
    await addComment()
    await addComment()
    await client.query("update comments set commentable_type = 'photo' where id = 2")
    const comment = await Comment.findOrFail(2)
    const refused = { message: 'Comment.commentableType holds "photo", which is not a kind of this relationship.' }
    const statements = recordStatements(t)

    await assert.rejects(comment.commentable.get(), refused)
    assert.equal(statements.length, 0)
    await assert.rejects(Comment.query().with('commentable').get(), refused)
    assert.equal(statements.length, 1)
  })
})

test('names columns that cannot name a parent', async (t) => {
  await inCommand(app, async () => {
    await client.query("insert into odds values (1, 'post', '1')")
    const refused = {
      message: 'Odd.kind must hold text and Odd.parentId whole numbers, because they name a model.',
    }
    const wrongColumns: Columns[] = [
      { kind: json<'post'>(), parentId: integer() },
      { kind: string<'post'>(), parentId: string() },
    ]

    for (const columns of wrongColumns) {
      class Odd extends model('odds', { id: id(), ...columns }) {
        get parent(): any {
          return (this as any).morphTo('kind', 'parentId', { post: Post })
        }
      }
      const odd = await Odd.findOrFail(1)
      const odds = () => Odd.query() as any
      const statements = recordStatements(t)

      assert.throws(() => odds().with('parent'), refused)
      assert.throws(() => odds().whereHas('parent'), refused)
      assert.throws(() => odds().whereDoesntHave('parent'), refused)
      await assert.rejects((odd as any).parent.get(), refused)
      assert.equal(statements.length, 0)
    }
  })
})

test('reads one parent', async (t) => {
  await inCommand(app, async () => {
    await addCommentsOnEachKind()
    const comment = await Comment.query().with('commentable').findOrFail(1)
    const statements = recordStatements(t)

    const parent = await comment.commentable.get()

    assert.ok(parent instanceof Post)
    assert.equal(parent.id, 1)
    assert.notEqual(parent, comment.commentable.value)
    assert.equal(statements.length, 1)
    assert.ok((await (await Comment.findOrFail(2)).commentable.get()) instanceof Video)
  })
})

test('names the parent that was not loaded', async () => {
  await inCommand(app, async () => {
    await addComment()
    const comment = await Comment.findOrFail(1)

    assert.throws(() => (comment.commentable as unknown as { value: unknown }).value, {
      message:
        'This Comment was read without its relationship to post or video (commentableType). ' +
        'Add it to with(...), or read it with .get().',
    })
  })
})

test('loads into a comment', async (t) => {
  await inCommand(app, async () => {
    await addCommentsOnEachKind()
    const plain = await Comment.findOrFail(1)

    const loaded = await plain.load((c) => c.with('commentable', { post: (posts) => posts.with('user') }))

    assert.equal(loaded, plain)
    assert.ok(loaded.commentableType === 'post')
    assert.equal(loaded.commentable.value?.user.value.id, 1)
    await assert.rejects(plain.load((c) => c.with('commentable')), /^Error: Comment\.commentable is already loaded\./)

    const comments = [loaded as Comment, ...(await Comment.query().where('id', '>', 1).with('commentable').get())]
    comments.push(await Comment.findOrFail(1))
    const before = (comments[1] as (typeof comments)[number] & { commentable: { value: unknown } }).commentable.value
    const statements = recordStatements(t)

    const more = await Comment.loadMissing(comments, (c) =>
      c.with('commentable', { post: (posts) => posts.with('comments'), video: (videos) => videos.with('channel') }),
    )

    // The post of the last comment, the comments of both posts, and the channel of the video.
    assert.equal(statements.length, 3)
    const [first, second, third, last] = more
    assert.ok(first?.commentableType === 'post' && second?.commentableType === 'video')
    assert.ok(last?.commentableType === 'post')
    assert.deepEqual(idsOf(first.commentable.value!.comments.value), [1])
    assert.equal(second.commentable.value, before)
    assert.equal(second.commentable.value?.channel.value.id, 1)
    assert.equal(third?.commentable.value, null)
    assert.deepEqual(idsOf(last.commentable.value!.comments.value), [1])
  })
})

test('loads below a parent whose key was emptied', async () => {
  await inCommand(app, async () => {
    await addUser()
    await addPost()
    await addImage({ ownerType: 'post', ownerId: 1 })
    const image = await Image.query().with('owner').firstOrFail()
    await image.update({ ownerId: null })

    const loaded = await image.loadMissing((i) => i.with('owner', { post: (posts) => posts.with('user') }))

    assert.ok(loaded.ownerType === 'post')
    assert.equal(loaded.owner.value?.user.value.id, 1)
  })
})

test('refuses to change the type of a loaded parent', async (t) => {
  await inCommand(app, async () => {
    await addCommentsOnEachKind()
    const loaded = await Comment.query().with('commentable').findOrFail(1)
    const plain: Comment = loaded
    const refused = {
      message:
        'Comment.commentableType cannot change while commentable is loaded. Read the model again without it.',
    }
    const statements = recordStatements(t)

    await assert.rejects(loaded.update({ commentableType: 'video' }), refused)
    await assert.rejects(plain.update({ body: 'Changed', commentableType: 'video' }), refused)
    assert.equal(statements.length, 0)
    assert.equal(plain.commentableType, 'post')

    await loaded.update({ body: 'Changed' })
    await loaded.update({ commentableType: 'post', body: 'Again' })
    assert.equal(loaded.body, 'Again')
    assert.ok(loaded.commentable.value instanceof Post)
    const unloaded = await Comment.findOrFail(1)
    assert.equal((await unloaded.update({ commentableType: 'video' })).commentableType, 'video')
  })
})

test('refuses to load while the type changes', LIMIT, async (t) => {
  await inCommand(app, async () => {
    await addCommentsOnEachKind()
    const comment = await Comment.findOrFail(1)

    const error = await errorOfLoadDuring(
      t,
      () => comment.load((c) => c.with('commentable')),
      () => comment.update({ commentableType: 'video' }),
    )

    assert.equal(error.message, CHANGED_WHILE_LOADING.message)
    assert.equal(Object.hasOwn(comment, 'commentable'), false)
    assert.equal(comment.commentableType, 'video')
  })
})

test('refuses to load before the change of the type ends', LIMIT, async (t) => {
  await inCommand(app, async () => {
    await addCommentsOnEachKind()
    const comment = await Comment.findOrFail(1)
    const release = await holdLocks(t, 'select 1 from comments where id = 1 for update')
    const values: { commentableType: 'post' | 'video' } = { commentableType: 'video' }
    const updated = comment.update(values)
    // The update has begun, so this does not count any more.
    values.commentableType = 'post'
    // The test looks at the result only after the commit.
    updated.catch(() => {})
    await untilWaiting(client, /update "comments"/)

    await assert.rejects(comment.load((c) => c.with('commentable')), CHANGED_WHILE_LOADING)

    assert.equal(Object.hasOwn(comment, 'commentable'), false)
    await release()
    await updated
    assert.equal(comment.commentableType, 'video')
    const loaded = await comment.load((c) => c.with('commentable'))
    assert.ok(loaded.commentable.value instanceof Video)
  })
})

test('refuses to load several kinds while one of the types changes', LIMIT, async (t) => {
  await inCommand(app, async () => {
    await addCommentsOnEachKind()

    // The kinds are read in the order of the comments, so the type changes before or after the query for the videos.
    for (const ids of [[1, 2], [2, 1]]) {
      const comments = await Promise.all(ids.map((commentId) => Comment.findOrFail(commentId)))
      const commentOnVideo = comments.find(({ commentableType }) => commentableType === 'video')!

      const error = await errorOfLoadDuring(
        t,
        () => Comment.load(comments, (c) => c.with('commentable', { post: (posts) => posts.with('user') })),
        () => commentOnVideo.update({ commentableType: 'post' }),
      )

      assert.equal(error.message, CHANGED_WHILE_LOADING.message)
      for (const comment of comments) assert.equal(Object.hasOwn(comment, 'commentable'), false)
      await commentOnVideo.update({ commentableType: 'video' })
    }
  })
})

test('refuses to load a missing parent while the type changes', LIMIT, async (t) => {
  await inCommand(app, async () => {
    await addCommentsOnEachKind()
    const orphan = await Comment.findOrFail(3)

    const error = await errorOfLoadDuring(
      t,
      () => orphan.load((c) => c.with('commentable')),
      () => orphan.update({ commentableType: 'video' }),
    )

    assert.equal(error.message, CHANGED_WHILE_LOADING.message)
    assert.equal(Object.hasOwn(orphan, 'commentable'), false)

    const empty = await addImage({})
    const onPost = await addImage({ ownerType: 'post', ownerId: 1 })
    const other = await errorOfLoadDuring(
      t,
      () => Image.load([empty, onPost], (i) => i.with('owner')),
      () => empty.update({ ownerType: 'user' }),
    )

    assert.equal(other.message, OWNER_CHANGED_WHILE_LOADING)
    for (const image of [empty, onPost]) assert.equal(Object.hasOwn(image, 'owner'), false)
  })
})

test('refuses to load until the model has its new type', LIMIT, async (t) => {
  await inCommand(app, async () => {
    // Without a key, a load needs no query, so it can begin and end between two steps of the update.
    const image = await addImage({})
    const { isAnswered, release } = holdAnswer(t, 'update "images"')
    const updated = image.update({ ownerType: 'post' })
    await isAnswered

    release()
    const loads: Promise<string | undefined>[] = []
    for (let step = 0; step < 200; step++) {
      loads.push(image.load((i) => i.with('owner')).then(() => undefined, ({ message }) => message))
      await null
    }
    await updated
    const errors = await Promise.all(loads)

    assert.ok(errors.includes(OWNER_CHANGED_WHILE_LOADING))
    assert.equal(image.ownerType, 'post')
    // One of the loads can have succeeded after the update, so this one takes what is there.
    const loaded = await image.loadMissing((i) => i.with('owner'))
    assert.equal(loaded.owner.value, null)
  })
})

test('refuses to load while the second of two updates changes the type back', LIMIT, async (t) => {
  await inCommand(app, async () => {
    await addUser()
    await addPost()
    const image = await addImage({ ownerType: 'post', ownerId: 1 })
    const release = await holdLocks(t, 'select 1 from images where id = 1 for update')
    const second = holdAnswer(t, '"url" = ')

    const changed = image.update({ ownerType: 'user' })
    await untilWaiting(client, /update "images"/)
    // At this moment the model still has the type that the update gives.
    const changedBack = image.update({ ownerType: 'post', url: 'b.png' })
    await untilWaiting(client, /update "images"/, 2)
    await release()
    await changed
    await second.isAnswered
    assert.equal(image.ownerType, 'user')
    const load = await image.load((i) => i.with('owner')).then(() => 'loaded', ({ message }) => message)
    second.release()
    await changedBack

    const { rows } = await client.query('select owner_type from images')
    assert.deepEqual(
      { load, row: rows[0].owner_type, model: image.ownerType },
      { load: OWNER_CHANGED_WHILE_LOADING, row: 'post', model: 'post' },
    )
    const loaded = await image.load((i) => i.with('owner'))
    assert.ok(loaded.owner.value instanceof Post)
  })
})

test('refuses to change the type of a loaded parent while another update runs', LIMIT, async (t) => {
  await inCommand(app, async () => {
    await addPost()
    await addImage({ ownerType: 'post', ownerId: 1 })
    const image = await Image.query().with('owner').firstOrFail()
    const release = await holdLocks(t, 'select 1 from images where id = 1 for update')
    const running = image.update({ ownerType: 'post', url: 'b.png' })
    await untilWaiting(client, /update "images"/)

    await assert.rejects(image.update({ ownerType: 'user' }), {
      message: 'Image.ownerType cannot change while owner is loaded. Read the model again without it.',
    })

    await release()
    await running
    assert.deepEqual([image.ownerType, image.url], ['post', 'b.png'])
    assert.ok(image.owner.value instanceof Post)
  })
})

test('loads while other columns change', LIMIT, async (t) => {
  await inCommand(app, async () => {
    await addCommentsOnEachKind()
    const comment = await Comment.findOrFail(1)
    const release = await holdLocks(t, 'lock table posts')
    const loading = comment.load((c) => c.with('commentable'))
    // The test looks at the result only after the commit.
    loading.catch(() => {})
    await untilWaiting(client, /from "posts"/)
    await comment.update({ body: 'Changed', commentableType: 'post' })
    await release()

    const loaded = await loading

    assert.equal(loaded.commentable.value?.id, 1)
    assert.equal(loaded.body, 'Changed')
  })
})

test('keeps the type of a loaded parent', async () => {
  await inCommand(app, async () => {
    await addCommentsOnEachKind()
    const comment = await Comment.query().with('commentable').findOrFail(1)
    const { value } = comment.commentable
    await client.query("update comments set commentable_type = 'video', commentable_id = 5, body = 'New' where id = 1")

    await comment.update({ approved: true })

    assert.deepEqual([comment.commentableType, comment.commentableId], ['post', 1])
    assert.equal(comment.body, 'New')
    assert.equal(comment.approved, true)
    assert.equal(comment.commentable.value, value)
    const parent = await comment.commentable.get()
    assert.ok(parent instanceof Post)
    assert.equal(parent.id, 1)

    await client.query("update comments set commentable_type = 'post', commentable_id = 7 where id = 1")
    await comment.update({ approved: false })
    assert.deepEqual([comment.commentableType, comment.commentableId], ['post', 7])
  })
})

test('filters by a kind', async () => {
  await inCommand(app, async () => {
    await addCommentsOnEachKind()
    await addPost({ title: 'Second' })
    await addComment({ commentableId: 2 })
    // Video 2 does not exist, but post 2 does.
    await addComment({ ...onVideo, commentableId: 2 })
    const found = async (query: Query<Comment, any>) => idsOf(await query.orderBy('id').get())
    const comments = () => Comment.query()

    assert.deepEqual(await found(comments().whereHas('commentable', { post: (p) => p.where('title', 'First') })), [1])
    assert.deepEqual(await found(comments().whereHas('commentable', { post: undefined })), [1, 4])
    const both = { post: (p: any) => p.where('title', 'Second'), video: (v: any) => v.where('name', 'Video') }
    assert.deepEqual(await found(comments().whereHas('commentable', both)), [2, 4])
    assert.deepEqual(await found(comments().whereHas('commentable', both).where('id', 4)), [4])
    assert.deepEqual(await found(comments().whereHas('commentable')), [1, 2, 4])
    assert.deepEqual(
      await found(comments().where('id', 5).orWhere((c) => c.whereHas('commentable', { video: () => {} }))),
      [2, 5],
    )
    const posts = Post.query().whereHas('comments', (c) =>
      c.whereHas('commentable', { post: (p) => p.where('title', 'Second') }),
    )
    assert.deepEqual(idsOf(await posts.get()), [2])
  })
})

test('finds the exact opposite', async () => {
  await inCommand(app, async () => {
    await addCommentsOnEachKind()
    const without = async (kinds?: { post: (posts: any) => unknown }) =>
      idsOf(await Comment.query().whereDoesntHave('commentable', kinds).orderBy('id').get())

    assert.deepEqual(await without(), [3])
    assert.deepEqual(await without({ post: (posts) => posts.where('title', 'First') }), [2, 3])
    assert.deepEqual(await without({ post: (posts) => posts.where('title', 'Other') }), [1, 2, 3])

    await addImage({ ownerType: null, ownerId: 1 })
    await addImage({ ownerType: 'post', ownerId: 1 })
    assert.deepEqual(idsOf(await Image.query().whereDoesntHave('owner').get()), [1])
    assert.deepEqual(idsOf(await Image.query().whereDoesntHave('owner', { post: () => {} }).get()), [1])
    assert.deepEqual(idsOf(await Image.query().whereHas('owner').get()), [2])
  })
})

test('refuses an empty choice', async () => {
  await inCommand(app, async () => {
    for (const method of ['with', 'whereHas', 'whereDoesntHave']) {
      const choose = (kinds: object) => (Comment.query() as any)[method]('commentable', kinds)

      assert.throws(() => choose({}), { message: 'commentable needs at least one kind.' })
      assert.throws(() => choose({ post: (posts: unknown) => posts, photo: (photos: unknown) => photos }), {
        message: 'Comment.commentable has no kind "photo".',
      })
    }
  })
})

test('needs an object with a callback for each kind', async () => {
  await inCommand(app, async () => {
    for (const method of ['with', 'whereHas', 'whereDoesntHave']) {
      const choose = (kinds: unknown) => (Comment.query() as any)[method]('commentable', kinds)
      const refused = {
        name: 'TypeError',
        message:
          'Comment.commentable has several kinds of models, so it takes an object with a callback for each kind.',
      }

      for (const wrong of [(posts: unknown) => posts, null, { post: {} }]) assert.throws(() => choose(wrong), refused)
    }
  })
})

test('cannot be counted', async () => {
  await inCommand(app, async () => {
    const user = await addUser()
    const uses: Record<string, unknown[]> = {
      withCount: [(comments: unknown) => comments],
      withExists: [],
      withSum: ['votes'],
      withAvg: ['votes'],
      withMin: ['id'],
      withMax: ['id'],
      whereCount: ['>', 1],
    }

    for (const [method, rest] of Object.entries(uses)) {
      assert.throws(() => (Comment.query() as any)[method]('commentable', ...rest), {
        message: `Comment.commentable has several kinds of models, so ${method} cannot take it.`,
      })
    }
    assert.throws(() => user.postComments.through((c) => c.commentable as any), {
      message: 'through cannot take a relationship with several kinds of models.',
    })
  })
})

test('sends the parent', async () => {
  await inCommand(app, async () => {
    const { name } = await addUser({ password: 'secret' })
    await addPost({ title: 'First' })
    await addComment()
    await addComment({ commentableId: 77 })
    await addImage({ ownerType: 'user', ownerId: 1 })

    const comments = await Comment.query()
      .with('commentable', { post: (posts) => posts.with('user') })
      .orderBy('id')
      .get()

    const [onPost, onNothing] = comments.map(sentBy)
    assert.deepEqual(Object.keys(onPost.commentable).sort(), [...Object.keys(Post.columns), 'user'].sort())
    assert.equal(onPost.commentable.title, 'First')
    assert.equal(onPost.commentable.user.name, name)
    assert.equal('password' in onPost.commentable.user, false)
    assert.equal(onNothing.commentable, null)

    const { owner } = sentBy(await Image.query().with('owner').firstOrFail())
    assert.equal(owner.name, name)
    assert.equal('password' in owner, false)
    assert.equal('commentable' in sentBy(await Comment.findOrFail(1)), false)
  })
})
