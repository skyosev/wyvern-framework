// Compiled and never run. An expected error that does not come is an error too, so the compiler checks both functions.
import type { Json, Request } from '../../src/index.ts'
import { Comment, Owner, Post, User } from './blog.ts'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type IsAny<T> = 0 extends 1 & T ? true : false

function holds<_T extends true>(): void {}

declare const letters: Owner['letters']

export async function valid(request: Request, post: Post, user: User, flag: boolean) {
  // nested, filtered, ordered, limited
  const page = await Post.query()
    .with('user')
    .with('comments', (comments) => comments.where('approved', true).latest().limit(3).with('user'))
    .firstOrFail()
  holds<Equal<typeof page.user.value.name, string>>()
  const [comment] = page.comments.value
  holds<Equal<IsAny<typeof comment>, false>>()
  holds<Equal<NonNullable<typeof comment>['user']['value']['name'], string>>()
  const sent = {} as Json<typeof page>
  holds<Equal<(typeof sent.comments)[number]['user']['name'], string>>()
  holds<Equal<(typeof sent.comments)[number]['commentableType'], 'post' | 'video'>>()

  const deep = await User.query()
    .with('posts', (posts) => posts.with('comments', (comments) => comments.with('user', (u) => u.with('letters'))))
    .firstOrFail()
  const deepest = deep.posts.value[0]!.comments.value[0]!.user.value.letters.value
  holds<Equal<(typeof deepest)[number]['authorEmail'], string>>()

  const example = await Post.query()
    .with('user')
    .with('comments', (comments) => comments.where('approved', true).latest().limit(10).with('user'))
    .findOrFail(1)
  example.comments.value[0]?.user.value.name

  // derived
  holds<Equal<Awaited<ReturnType<typeof user.latestPost.get>>, Post | null>>()
  holds<Equal<Awaited<ReturnType<typeof user.postComments.get>>, Comment[]>>()
  holds<Equal<Awaited<ReturnType<typeof user.latestComment.get>>, Comment | null>>()
  await User.query().with('latestPublishedPost', 'postComments').get()

  // a condition can leave a single model out
  const filtered = await Post.query()
    .with('taylor')
    .with('editor', (editor) => editor.where('name', 'a').with('posts'))
    .with('user', (author) => author.with('posts').withCount('posts'))
    .firstOrFail()
  holds<Equal<null extends typeof filtered.taylor.value ? true : false, true>>()
  holds<Equal<null extends typeof filtered.editor.value ? true : false, true>>()
  filtered.editor.value?.posts.value
  filtered.user.value.posts.value
  holds<Equal<typeof filtered.user.value.postsCount, number>>()
  holds<Equal<Awaited<ReturnType<typeof post.taylor.get>>, User | null>>()

  // a condition on the table between, also with a value from the call
  await user.posts
    .filtered((posts) => posts.where('title', 'like', '%Go%'))
    .through((found) => found.comments)
    .query()
    .latest()
    .paginate()

  // a second step that picks a row for each row of the first step
  holds<Equal<Awaited<ReturnType<typeof user.latestComments.get>>, Comment[]>>()

  // a query that starts from a relationship
  await user.posts.query().where('publishedAt', null).latest().paginate()
  user.posts.query().where('votes', 1).orWhere('votes', 2)
  await request.model(user.posts.query())
  const nested = await request.model(user.posts.query().with('comments'))
  holds<Equal<IsAny<typeof nested.comments.value>, false>>()

  // create through a relationship
  const created = await post.comments.create({ body: 'a', userId: 1 })
  holds<Equal<typeof created, Comment>>()
  await user.posts.create({ title: 'a', body: 'b' })
  // fixed values can be several, and known only at the call
  await user
    .hasMany(Post, 'userId', { where: { body: flag ? 'a' : 'b', editorId: flag ? 1 : null } })
    .create({ title: 'a' })
  // create does not take a fixed value
  await user.hasMany(Post, 'userId', { where: { body: 'a' } }).create({ title: 'a' })

  // a callback that loads more in only one branch promises no more than both branches
  const maybe = await Post.query()
    .with('user', (u) => (flag ? u.with('posts') : u))
    .firstOrFail()
  maybe.user.value.name

  // a condition on a relationship that picks a row
  await User.query().whereHas('latestPost', (posts) => posts.where('title', 'a')).get()

  // aggregates
  const busy = await User.query()
    .withCount('posts')
    .withSum('posts', 'votes')
    .withMax('posts', 'publishedAt')
    .withExists('letters')
    .orderBy('postsCount', 'desc')
    .firstOrFail()
  holds<Equal<typeof busy.postsCount, number>>()
  holds<Equal<typeof busy.postsSumVotes, number>>()
  holds<Equal<typeof busy.postsMaxPublishedAt, Date | null>>()
  const sentBusy = {} as Json<typeof busy>
  interface SentBusy {
    readonly id: number
    readonly name: string
    readonly email: string
    readonly createdAt: string
    postsCount: number
    postsSumVotes: number
    postsMaxPublishedAt: string | null
    lettersExists: boolean
  }
  holds<Equal<typeof sentBusy, { [K in keyof SentBusy]: SentBusy[K] }>>()
  const money = await User.query()
    .withSum('posts', 'price')
    .withAvg('posts', 'votes')
    .withAvg('posts', 'price')
    .withMin('posts', 'title')
    .firstOrFail()
  holds<Equal<typeof money.postsSumPrice, string>>()
  holds<Equal<typeof money.postsAvgVotes, number | null>>()
  holds<Equal<typeof money.postsAvgPrice, string | null>>()
  holds<Equal<typeof money.postsMinTitle, string | null>>()
  const users = await User.query()
    .withCount('posts')
    .withMax('posts', 'publishedAt')
    .orderBy('postsCount', 'desc')
    .paginate()
  users.data[0]?.postsCount

  // filters
  await User.query()
    .whereDoesntHave('posts')
    .whereCount('posts', '>=', 3, (posts) => posts.where('votes', '>', 10))
    .get()
  await User.query().where('email', 'like', '%@laravel.com').orWhere((u) => u.whereHas('posts')).get()
  await User.query().whereHas('posts', (posts) => posts.where('votes', '>', 10)).get()
  await User.query().whereCount('posts', '>=', 3).get()

  // load into models that were already read
  const full = await post.load((p) => p.with('user').withCount('comments'))
  holds<Equal<typeof full.user.value.name, string>>()
  const again = await full.load((p) => p.with('comments'))
  again.user.value.name
  again.comments.value
  again.commentsCount
  const many = await Post.load([full], (p) => p.with('editor'))
  many[0]!.user.value.name
  many[0]!.editor.value?.name
  const missing = await Post.loadMissing([post], (p) => p.with('user', 'editor'))
  missing[0]!.user.value.name
  missing[0]!.editor.value?.name
  const below = await Post.loadMissing([example], (p) =>
    p.with('comments', (comments) => comments.with('user', (u) => u.with('letters'))),
  )
  below[0]!.comments.value[0]!.user.value.letters.value

  // loading more below a loaded list gives one list, in both orders
  const withComments = await Post.query().with('comments').firstOrFail()
  const [listed] = await Post.loadMissing([withComments], (p) =>
    p.with('comments', (comments) => comments.with('user')),
  )
  const names = listed!.comments.value.map((comment) => comment.user.value.name)
  holds<Equal<typeof names, string[]>>()
  listed!.comments.value.find((comment) => comment.user.value.name === 'a')?.user.value
  listed!.comments.value.filter((comment) => comment.user.value.name === 'a')[0]?.user.value
  const author = await User.query().with('posts', (posts) => posts.with('user')).firstOrFail()
  const both = await author.loadMissing((u) => u.with('posts', (posts) => posts.with('comments')))
  both.posts.value.map((found) => [found.user.value.name, found.comments.value])
  both.posts.value.find((found) => found.user.value.name === 'a')?.comments.value
  both.posts.value.filter((found) => found.comments.value.length > 0)[0]?.user.value
  for (const found of both.posts.value) [found.user.value.name, found.comments.value]
  const sentBoth = {} as Json<typeof both>
  sentBoth.posts.map((found) => [found.user.name, found.comments.map((comment) => comment.body)])
  const deepBoth = await both.loadMissing((u) =>
    u.with('posts', (posts) => posts.with('comments', (comments) => comments.with('user'))),
  )
  deepBoth.posts.value.map((found) =>
    found.comments.value.map((comment) => [comment.user.value.name, found.user.value.name]),
  )
  const sentDeep = {} as Json<typeof deepBoth>
  sentDeep.posts.map((found) => found.comments.map((comment) => [comment.user.name, found.user.name]))
}

interface NotExact {
  one: 'user' | 'editor'
  many: ('user' | 'editor')[]
  either: readonly ['user'] | readonly ['editor']
  optional: readonly ['user', 'editor'?]
}

export async function invalid(post: Post, user: User, names: NotExact, flag: boolean) {
  // @ts-expect-error a name that is a union
  Post.query().with(names.one)
  // @ts-expect-error a list of unknown length
  Post.query().with(...names.many)
  // @ts-expect-error a choice between two lists
  Post.query().with(...names.either)
  // @ts-expect-error a list with an optional entry
  Post.query().with(...names.optional)
  // @ts-expect-error a column is not a relationship
  Post.query().with('title')
  // @ts-expect-error an unknown fixed value beside a correct one
  post.hasMany(Comment, 'commentableId', { where: { commentableType: 'post', nope: 1 } })
  // @ts-expect-error a fixed value that the column does not have
  post.hasMany(Comment, 'commentableId', { where: { commentableType: 'pots' } })
  // @ts-expect-error a callback that returns a query of another model
  Post.query().with('comments', () => User.query())
  // @ts-expect-error a callback that returns nothing
  Post.query().with('comments', (q) => { q.with('user') })
  // @ts-expect-error a name that is a union
  Post.query().with(names.one, (q) => q.with('posts'))
  // @ts-expect-error an unknown nested relationship
  Post.query().with('user', (u) => u.with('nope'))
  // @ts-expect-error an unknown column in a nested query
  Post.query().with('comments', (c) => c.where('title', 'a'))
  const maybe = await Post.query().with('user', (u) => (flag ? u.with('posts') : u)).firstOrFail()
  // @ts-expect-error loaded in only one branch
  maybe.user.value.posts.value
  // @ts-expect-error the relationship sets the key
  post.comments.create({ body: 'a', userId: 1, commentableId: 1 })
  // @ts-expect-error a required field
  post.comments.create({ body: 'a' })
  // @ts-expect-error a derived relationship only reads
  user.publishedPosts.create({ title: 'a', body: 'b' })
  // @ts-expect-error filtered takes only conditions
  user.posts.filtered((posts) => posts.latest())
  // @ts-expect-error an unknown relationship in through
  user.posts.through((found) => found.nope)
  // @ts-expect-error a column is not a relationship
  user.posts.through((found) => found.title)
  // @ts-expect-error load takes only what loads
  post.load((p) => p.where('votes', 1))
  // @ts-expect-error one takes only an order
  user.posts.one((posts) => posts.where('votes', 1))
  // @ts-expect-error latest without a column needs createdAt
  letters.one((found) => found.latest())
  // @ts-expect-error not counted
  post.commentsCount
  // @ts-expect-error a hidden column would reach the browser
  Post.query().withMax('user', 'password')
  // @ts-expect-error a sum of text
  User.query().withSum('posts', 'title')
  // @ts-expect-error an order by a count that was not asked for
  User.query().orderBy('postsCount')
  // @ts-expect-error Postgres has no largest boolean
  Post.query().withMax('comments', 'approved')
  // @ts-expect-error a condition would leave a user out, and the type promises one
  Post.query().with('user', (u) => u.where('name', 'a'))
  const maybeFixed: { body?: string } = flag ? { body: 'a' } : {}
  // @ts-expect-error a fixed value that can be missing
  user.hasMany(Post, 'userId', { where: maybeFixed })
  // @ts-expect-error a fixed value for the key that the relationship sets
  user.hasMany(Post, 'userId', { where: { userId: 2 } })
  // @ts-expect-error a number compared with a text
  user.hasMany(Post, 'userId', { ownKey: 'email' })
  const maybeOptions: { where?: { body: string } } = flag ? { where: { body: 'a' } } : {}
  // @ts-expect-error fixed values that can be missing as a whole
  user.hasMany(Post, 'userId', maybeOptions)
  const maybeAll: { where: { body: string } } | undefined = flag ? { where: { body: 'a' } } : undefined
  // @ts-expect-error options that can be missing as a whole
  user.hasMany(Post, 'userId', maybeAll)
  const noBody: { body?: never } = {}
  // @ts-expect-error a fixed value whose name can be missing
  user.hasMany(Post, 'userId', { where: noBody })
  // @ts-expect-error fixed values in the type, and none in the call
  user.hasMany<typeof Post, 'userId', { where: { body: string } }>(Post, 'userId')
  // @ts-expect-error a decimal compared with a text
  post.belongsTo(User, 'price', { relatedKey: 'email' })
}
