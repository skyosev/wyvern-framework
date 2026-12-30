import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { decimal, id, model, string } from '../src/index.ts'
import type { Page, Query } from '../src/index.ts'
import { addComment, addPost, addUser, createBlogTables, day } from './blog.ts'
import { databaseApp, inCommand, ownDatabase, recordStatements } from './database.ts'
import { errorOf, send } from './helpers.ts'
import { Comment, Letter, Owner, Post, User, Video } from './types/blog.ts'

const { url, client } = await ownDatabase()
const { app } = databaseApp(url)
await inCommand(app, createBlogTables)

beforeEach(async () => {
  await client.query('truncate users, posts, videos, comments, letters, owners restart identity')
})

const idsOf = (models: { id: number }[]) => models.map(({ id }) => id)
const sortedIdsOf = (models: { id: number }[]) => idsOf(models).sort((a, b) => a - b)

/** Answers a request for `path` with what `run` gives, as JSON. */
async function answerOf(path: string, run: () => Promise<unknown>): Promise<unknown> {
  const { app: answering } = databaseApp(url, {
    web: (route) => route.get('/', async () => Response.json(await run())),
  })
  const response = await send(answering, path)
  assert.equal(response.status, 200)
  return response.json()
}

test('loads the first example with four queries', async (t) => {
  await inCommand(app, async () => {
    for (let n = 0; n < 3; n++) await addUser()
    for (let n = 0; n < 15; n++) await addPost({ userId: (n % 3) + 1 })
    await addComment({ commentableId: 1, approved: false })
    await addComment({ commentableId: 2, approved: true })
    for (const n of [3, 5, 1, 4, 2]) {
      await addComment({ commentableId: 3, approved: true, body: `Day ${n}`, userId: (n % 3) + 1, createdAt: day(n) })
    }
    const statements = recordStatements(t)

    const posts = await Post.query()
      .with('user')
      .with('comments', (comments) => comments.where('approved', true).latest().limit(2).with('user'))
      .orderBy('id')
      .get()

    assert.equal(statements.length, 4)
    assert.equal(posts.length, 15)
    for (const post of posts) assert.equal(post.user.value.id, post.userId)
    assert.deepEqual(posts.slice(0, 4).map(({ comments }) => comments.value.length), [0, 1, 2, 0])
    assert.deepEqual(posts[2]?.comments.value.map(({ body }) => body), ['Day 5', 'Day 4'])
    assert.deepEqual(posts[2]?.comments.value.map(({ user }) => user.value.id), [3, 2])
  })
})

test('decides equal values by id', async () => {
  await inCommand(app, async () => {
    await addPost()
    const first = await addComment({ createdAt: day(1) })
    for (let n = 0; n < 2; n++) await addComment({ createdAt: day(1) })
    // Postgres writes the changed row behind the other ones, and reads it last.
    await first.update({ body: 'Changed' })

    const post = await Post.query().with('comments', (comments) => comments.latest().limit(2)).firstOrFail()

    assert.deepEqual(idsOf(post.comments.value), [1, 2])
  })
})

test('puts null first in a descending order', async () => {
  await inCommand(app, async () => {
    await addUser()
    await addPost({ publishedAt: day(1) })
    const draft = await addPost({ publishedAt: null })

    const user = await User.query().with('posts', (posts) => posts.latest('publishedAt').limit(1)).firstOrFail()

    assert.deepEqual(idsOf(user.posts.value), [draft.id])
  })
})

test('keeps orWhere inside the owner', async () => {
  await inCommand(app, async () => {
    for (const votes of [1, 2, 3]) {
      const user = await addUser()
      await addPost({ userId: user.id, votes })
    }
    const postIds = (users: { posts: { value: Post[] } }[]) => users.map(({ posts }) => idsOf(posts.value))

    const users = User.query().with('posts', (posts) => posts.where('votes', 1).orWhere('votes', 2))
    assert.deepEqual(postIds(await users.orderBy('id').get()), [[1], [2], []])
    const limited = User.query().with('posts', (posts) => posts.where('votes', 1).orWhere('votes', 2).limit(5))
    assert.deepEqual(postIds(await limited.orderBy('id').get()), [[1], [2], []])

    const user = await User.findOrFail(1)
    assert.deepEqual(idsOf(await user.posts.query().where('votes', 1).orWhere('votes', 2).get()), [1])
    const found = User.query().whereHas('posts', (posts) => posts.where('votes', 1).orWhere('votes', 2))
    assert.deepEqual(idsOf(await found.orderBy('id').get()), [1, 2])
  })
})

test('filters a nullable parent', async () => {
  await inCommand(app, async () => {
    await addUser({ name: 'A' })
    const editor = await addUser({ name: 'B' })
    await addPost({ editorId: editor.id })

    const post = await Post.query().with('editor', (users) => users.where('name', 'A')).firstOrFail()
    assert.equal(post.editor.value, null)

    await editor.delete()
    const error = await errorOf(Post.query().with('editor').get())
    assert.equal(error.message, 'Post 1 has the editorId 2, but no User has this id.')
  })
})

test('refuses a second call with a callback', async (t) => {
  await inCommand(app, async () => {
    const refused = { message: `with('user') is called twice, and one of the calls has a callback.` }
    assert.throws(() => Post.query().with('user').with('user', (user) => user.with('posts')), refused)
    assert.throws(() => Post.query().with('user', (user) => user.with('posts')).with('user'), refused)

    await addUser()
    await addPost()
    const statements = recordStatements(t)
    await Post.query().with('user').with('user').get()
    assert.equal(statements.length, 2)
  })
})

test('refuses another query from a callback', async () => {
  await inCommand(app, async () => {
    const refused = { message: `The callback of with('user') must return the query that it gets.` }
    assert.throws(() => Post.query().with('user', () => User.query() as any), refused)
    assert.throws(() => Post.query().with('user', () => undefined as any), refused)
  })
})

test('needs a callback for one kind of model', async () => {
  await inCommand(app, async () => {
    const uses: Record<string, unknown[]> = {
      with: [],
      withCount: [],
      whereHas: [],
      whereDoesntHave: [],
      whereCount: ['>', 1],
    }

    for (const [method, rest] of Object.entries(uses)) {
      for (const wrong of [{ post: (posts: unknown) => posts }, null]) {
        assert.throws(() => (Post.query() as any)[method]('user', ...rest, wrong), {
          name: 'TypeError',
          message: 'Post.user has one kind of model, so it takes one callback.',
        })
      }
    }
  })
})

test('refuses to run the query of a callback', async (t) => {
  await inCommand(app, async () => {
    await addPost()
    await addComment()
    const statements = recordStatements(t)
    const runs: ((comments: Query<any, any>) => Promise<unknown>)[] = [
      (comments) => comments.get(),
      (comments) => comments.first(),
      (comments) => comments.find(1),
      (comments) => comments.count(),
      (comments) => comments.exists(),
    ]

    for (const run of runs) {
      let result: Promise<unknown> | undefined
      Post.query().with('comments', (comments) => {
        result = run(comments)
        return comments
      })
      const message = 'This query of Comment only says what to load with a model, so it cannot run.'
      await assert.rejects(result!, { message })
    }

    assert.deepEqual(statements, [])
  })
})

test('follows another key', async () => {
  await inCommand(app, async () => {
    await addUser({ email: 'a@x' })
    await addUser({ email: 'b@x' })
    for (let n = 0; n < 2; n++) await Letter.create({ authorEmail: 'a@x' })

    const [a, b] = await User.query().with('letters').orderBy('id').get()
    assert.deepEqual([idsOf(a!.letters.value), idsOf(b!.letters.value)], [[1, 2], []])
    const [limited] = await User.query().with('letters', (letters) => letters.limit(1)).orderBy('id').get()
    assert.deepEqual(idsOf(limited!.letters.value), [1])

    assert.deepEqual(idsOf(await a!.letters.get()), [1, 2])
    assert.deepEqual(await b!.letters.get(), [])
    assert.deepEqual(sortedIdsOf(await a!.letters.query().get()), [1, 2])
    assert.deepEqual(await b!.letters.query().get(), [])
    assert.deepEqual(idsOf(await User.query().whereHas('letters').get()), [1])

    const letters = await Letter.query().with('author').get()
    assert.deepEqual(letters.map(({ author }) => author.value.id), [1, 1])
  })
})

test('follows a key of another text type', async () => {
  class Reading extends model('readings', { id: id(), deviceSerial: string() }) {}
  class Device extends model('devices', { id: id(), serial: string() }) {
    get readings() {
      return this.hasMany(Reading, 'deviceSerial', { ownKey: 'serial' })
    }
  }
  await client.query(`
    create table devices (id bigint generated by default as identity primary key, serial uuid not null);
    create table readings (id bigint generated by default as identity primary key, device_serial uuid not null);
  `)

  await inCommand(app, async () => {
    const [full, empty] = ['0b7ee6c2-3a3f-4c5e-9f39-0a1b2c3d4e5f', '7d1c9a40-55aa-4f0e-8a77-112233445566']
    await Device.create({ serial: full })
    await Device.create({ serial: empty })
    for (let n = 0; n < 2; n++) await Reading.create({ deviceSerial: full })
    const readingIds = (devices: { readings: { value: Reading[] } }[]) => devices.map((d) => idsOf(d.readings.value))

    const devices = await Device.query().with('readings').orderBy('id').get()
    assert.deepEqual(readingIds(devices), [[1, 2], []])
    const limited = Device.query().with('readings', (readings) => readings.limit(1))
    assert.deepEqual(readingIds(await limited.orderBy('id').get()), [[1], []])
    assert.deepEqual(sortedIdsOf(await devices[0]!.readings.query().get()), [1, 2])
    assert.deepEqual(idsOf(await Device.query().whereHas('readings').get()), [1])
  })
})

test('finds a key that its column spells in another way', async () => {
  class Parcel extends model('parcels', { id: id(), senderCode: string() }) {}
  class Sender extends model('senders', { id: id(), code: string() }) {
    get parcels() {
      return this.hasMany(Parcel, 'senderCode', { ownKey: 'code' })
    }
  }
  await client.query(`
    create table senders (id bigint generated by default as identity primary key, code text not null);
    create table parcels (id bigint generated by default as identity primary key, sender_code uuid not null);
  `)

  await inCommand(app, async () => {
    const code = '0b7ee6c2-3a3f-4c5e-9f39-0a1b2c3d4e5f'
    const upper = await Sender.create({ code: code.toUpperCase() })
    await Sender.create({ code })
    await Parcel.create({ senderCode: code })
    const parcelIds = (senders: { parcels: { value: Parcel[] } }[]) => senders.map((s) => idsOf(s.parcels.value))

    assert.deepEqual(parcelIds(await Sender.query().with('parcels').get()), [[1], [1]])
    const limited = Sender.query().with('parcels', (parcels) => parcels.limit(1))
    assert.deepEqual(parcelIds(await limited.get()), [[1], [1]])
    assert.deepEqual(idsOf(await upper.parcels.get()), [1])
    assert.deepEqual(idsOf(await upper.parcels.query().get()), [1])
  })
})

test('lets Postgres decide whether two keys are equal', async () => {
  class Message extends model('messages', { id: id(), authorEmail: string() }) {
    get author() {
      return this.belongsTo(Writer, 'authorEmail', { relatedKey: 'email' })
    }
  }
  class Writer extends model('writers', { id: id(), email: string() }) {
    get messages() {
      return this.hasMany(Message, 'authorEmail', { ownKey: 'email' })
    }
  }
  await client.query(`
    create extension citext;
    create table writers (id bigint generated by default as identity primary key, email citext not null);
    create table messages (id bigint generated by default as identity primary key, author_email citext not null);
  `)

  await inCommand(app, async () => {
    for (const email of ['Writer@x', 'writer@x']) await Writer.create({ email })
    for (const authorEmail of ['writer@x', 'WRITER@x']) await Message.create({ authorEmail })

    const writers = await Writer.query().with('messages').orderBy('id').get()
    assert.equal(writers.length, 2)
    for (const writer of writers) {
      assert.deepEqual(idsOf(writer.messages.value), [1, 2])
      assert.deepEqual(idsOf(await writer.messages.get()), [1, 2])
      assert.deepEqual(sortedIdsOf(await writer.messages.query().get()), [1, 2])
    }
    const limited = await Writer.query().with('messages', (messages) => messages.limit(1)).get()
    assert.deepEqual(limited.map(({ messages }) => idsOf(messages.value)), [[1], [1]])
    assert.deepEqual(idsOf(await Writer.query().whereHas('messages').orderBy('id').get()), [1, 2])
    const messages = await Message.query().with('author').get()
    assert.deepEqual(messages.map(({ author }) => author.value.id), [1, 1])
  })
})

test('starts a query with a limit', async () => {
  const user = await inCommand(app, async () => {
    const owner = await addUser()
    // The posts of another user are the first and the last ones in every order.
    await addPost({ userId: 9, createdAt: day(1), votes: 1 })
    for (const n of [3, 5, 2, 4]) await addPost({ userId: owner.id, createdAt: day(n), votes: n })
    await addPost({ userId: 9, createdAt: day(9), votes: 4 })
    return owner
  })

  await inCommand(app, async () => {
    assert.deepEqual(idsOf(await user.posts.query().latest().limit(2).get()), [3, 5])
    assert.equal((await user.posts.query().latest().first())?.id, 3)
    assert.equal((await user.posts.query().first())?.id, 2)
    const either = () => user.posts.query().where('votes', 1).orWhere('votes', '<=', 4)
    assert.deepEqual(idsOf(await either().latest().limit(2).get()), [5, 2])
    assert.equal((await either().latest().first())?.id, 5)
  })

  const pageOf = async (query: () => Query<Post, any>) =>
    (await answerOf('/?page=2', () => query().paginate(1))) as Page<Post>
  const page = await pageOf(() => user.posts.query())
  assert.deepEqual([idsOf(page.data), page.total], [[3], 4])
  const filtered = await pageOf(() => user.posts.query().where('votes', 1).orWhere('votes', '<=', 4).latest())
  assert.deepEqual([idsOf(filtered.data), filtered.total], [[2], 3])
})

test('reads only the rows of its owner without a limit', async () => {
  await inCommand(app, async () => {
    const user = await addUser()
    await addPost({ userId: user.id })
    const other = await addPost({ userId: 9 })

    assert.deepEqual(idsOf(await user.posts.query().get()), [1])
    assert.equal((await user.posts.query().find(1))?.id, 1)
    assert.equal(await user.posts.query().find(other.id), null)
    assert.equal(await user.posts.query().count(), 1)
    assert.equal(await user.posts.query().where('id', other.id).exists(), false)
  })
})

test('finds nothing for an owner without a key', async () => {
  await inCommand(app, async () => {
    const owner = await Owner.create({})
    await Letter.create({ authorEmail: null } as any)

    assert.deepEqual((await Owner.query().with('letters').firstOrFail()).letters.value, [])
    assert.deepEqual(await owner.letters.get(), [])
    assert.deepEqual(await Owner.query().whereHas('letters').get(), [])
    assert.deepEqual(await owner.letters.query().get(), [])
    assert.equal(await owner.letters.query().first(), null)
    assert.equal(await owner.letters.query().count(), 0)
    assert.equal(await owner.letters.query().exists(), false)
    const error = await errorOf(owner.letters.create({}))
    assert.equal(error.message, 'Owner 1 has no email, so nothing can be created through its relationship to Letter.')
    assert.equal(await Letter.query().count(), 1)
  })
})

test('names two keys that do not fit', async () => {
  class Mail extends model('letters', { id: id(), authorEmail: string().nullable() }) {
    get author() {
      return (this as any).belongsTo(User, 'authorEmail')
    }
  }
  class Sender extends model('users', { id: id(), name: string(), email: string() }) {
    get letters() {
      return (this as any).hasMany(Letter, 'authorEmail')
    }
  }
  class Offer extends model('posts', { id: id(), price: decimal().nullable() }) {
    get sameOffers() {
      return (this as any).hasMany(Offer, 'price', { ownKey: 'price' })
    }
  }

  await inCommand(app, async () => {
    await Letter.create({ authorEmail: null } as any)
    await Letter.create({ authorEmail: 'a@x' })
    await addUser()
    const [withoutKey, withKey] = await Mail.query().orderBy('id').get()
    const sender = await Sender.findOrFail(1)

    const mailKeys = {
      message:
        'Mail.authorEmail and User.id cannot be the keys of a relationship, ' +
        'because one holds text and the other whole numbers.',
    }
    assert.throws(() => Mail.query().with('author' as any), mailKeys)
    assert.throws(() => Mail.query().whereHas('author' as any), mailKeys)
    for (const mail of [withoutKey, withKey]) {
      await assert.rejects(mail!.author.get(), mailKeys)
      assert.throws(() => mail!.author.query(), mailKeys)
    }

    const senderKeys = {
      message:
        'Sender.id and Letter.authorEmail cannot be the keys of a relationship, ' +
        'because one holds whole numbers and the other text.',
    }
    assert.throws(() => Sender.query().with('letters' as any), senderKeys)
    assert.throws(() => Sender.query().whereHas('letters' as any), senderKeys)
    await assert.rejects(sender.letters.get(), senderKeys)
    assert.throws(() => sender.letters.query(), senderKeys)
    await assert.rejects(sender.letters.create({}), senderKeys)

    assert.throws(() => Offer.query().with('sameOffers' as any), {
      message:
        'Offer.price and Offer.price cannot be the keys of a relationship, because both hold decimal numbers.',
    })
  })
})

test('reads only rows with the fixed values', async () => {
  class Author extends model('users', { id: id() }) {
    get drafts() {
      return this.hasMany(Post, 'userId', { where: { publishedAt: null } })
    }
  }

  await inCommand(app, async () => {
    await addUser()
    const post = await addPost({ publishedAt: day(1) })
    const video = await Video.create({ name: 'Video', userId: 1 })
    assert.equal(post.id, video.id)

    const onVideo = await addComment({ commentableType: 'video' })
    assert.deepEqual(await Post.query().whereHas('comments').get(), [])
    assert.deepEqual(idsOf(await Video.query().whereHas('comments').get()), [video.id])
    const onPost = await addComment({ commentableType: 'post' })
    assert.deepEqual(idsOf(await Post.query().whereHas('comments').get()), [post.id])
    const otherVideo = await Video.create({ name: 'Other', userId: 1 })
    await addComment({ commentableType: 'post', commentableId: otherVideo.id })
    assert.deepEqual(idsOf(await Video.query().whereHas('comments').get()), [video.id])

    assert.deepEqual(idsOf((await Post.query().with('comments').firstOrFail()).comments.value), [onPost.id])
    assert.deepEqual(idsOf((await Video.query().with('comments').firstOrFail()).comments.value), [onVideo.id])
    for (const [owner, comment] of [[post, onPost], [video, onVideo]] as const) {
      assert.deepEqual(idsOf(await owner.comments.get()), [comment.id])
      assert.deepEqual(idsOf(await owner.comments.query().get()), [comment.id])
    }

    const draft = await addPost({ publishedAt: null })
    const author = await Author.query().with('drafts').firstOrFail()
    assert.deepEqual(idsOf(author.drafts.value), [draft.id])
  })
})

test('refuses a fixed value that is undefined', async () => {
  class Author extends model('users', { id: id() }) {
    get unclear() {
      return (this as any).hasMany(Post, 'userId', { where: { votes: undefined } })
    }
  }

  await inCommand(app, async () => {
    await addUser()
    const author = await Author.findOrFail(1)
    const refused = { message: 'Post.votes cannot be undefined as a fixed value of a relationship.' }

    await assert.rejects(author.unclear.create({ title: 'a', body: 'b' }), refused)
    assert.equal(await Post.query().count(), 0)
    assert.throws(() => Author.query().with('unclear' as any), refused)
    assert.throws(() => Author.query().whereHas('unclear' as any), refused)
    await assert.rejects(author.unclear.get(), refused)
    assert.throws(() => author.unclear.query(), refused)
  })
})

test('takes the options of a hasOne', async () => {
  class Member extends model('users', { id: id(), email: string() }) {
    get greeting() {
      return this.hasOne(Post, 'title', { ownKey: 'email', where: { body: 'Hello' } })
    }
  }

  await inCommand(app, async () => {
    await addUser({ email: 'a@x' })
    await addPost({ title: 'a@x', body: 'Other' })
    const member = await Member.findOrFail(1)
    assert.equal(await member.greeting.get(), null)

    const created = await member.greeting.create({ userId: 9 })

    assert.deepEqual([created.title, created.body], ['a@x', 'Hello'])
    assert.equal((await member.greeting.get())?.id, created.id)
    const loaded = await Member.query().with('greeting').firstOrFail()
    assert.equal(loaded.greeting.value?.id, created.id)
  })
})

test('creates a related row', async () => {
  await inCommand(app, async () => {
    const post = await addPost()
    const comment = await post.comments.create({ body: 'a', userId: 1 })
    assert.ok(comment instanceof Comment)
    const { rows } = await client.query('select commentable_id::int, commentable_type, body from comments')
    assert.deepEqual(rows, [{ commentable_id: 1, commentable_type: 'post', body: 'a' }])

    const owner = await Owner.create({ email: 'a@x' })
    await owner.letters.create({})
    assert.deepEqual((await client.query('select author_email from letters')).rows, [{ author_email: 'a@x' }])
  })
})

test('refuses values that the relationship sets', async () => {
  await inCommand(app, async () => {
    const post = await addPost()
    const values = { body: 'a', userId: 1 }

    const withKey = { ...values, commentableId: 4 }
    await assert.rejects(post.comments.create(withKey), {
      message: 'The relationship to Comment sets commentableId itself, so create cannot take it.',
    })
    const withFixedValue = { ...values, commentableType: 'video' }
    await assert.rejects(post.comments.create(withFixedValue), {
      message: 'The relationship to Comment sets commentableType itself, so create cannot take it.',
    })
    assert.equal(await Comment.query().count(), 0)

    const withoutKey = { ...values, commentableId: undefined, commentableType: undefined }
    const comment = await post.comments.create(withoutKey)
    assert.deepEqual([comment.commentableId, comment.commentableType], [post.id, 'post'])
  })
})

test('sends what the type promises', async () => {
  await inCommand(app, async () => {
    await addUser({ password: 'secret' })
    await addPost()
    await addComment()

    const loaded = Post.query().with('user').with('comments', (comments) => comments.with('user'))
    const text = JSON.stringify(await loaded.firstOrFail())
    const sent = JSON.parse(text)
    assert.deepEqual(Object.keys(sent).sort(), [...Object.keys(Post.columns), 'user', 'comments'].sort())
    assert.deepEqual(Object.keys(sent.comments[0]).sort(), [...Object.keys(Comment.columns), 'user'].sort())

    const flag: boolean = true
    const inOneBranch = Post.query().with('user', (user) => (flag ? user.with('posts') : user))
    const textOfBranch = JSON.stringify(await inOneBranch.firstOrFail())
    assert.equal(JSON.parse(textOfBranch).user.posts[0].id, 1)
    for (const json of [text, textOfBranch]) assert.doesNotMatch(json, /password|secret/)
  })
})

test('finds only a nested model', async () => {
  await inCommand(app, async () => {
    for (const userId of [1, 2]) {
      await addUser()
      await addPost({ userId })
    }
  })
  const { app: nested } = databaseApp(url, {
    web: (route) =>
      route.get('/posts/:post', async (request) => {
        const user = await User.findOrFail(1)
        return new Response((await request.model(user.posts.query())).title)
      }),
  })

  assert.equal((await send(nested, '/posts/1')).status, 200)
  assert.equal((await send(nested, '/posts/2')).status, 404)
})
