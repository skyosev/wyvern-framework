// Compiled and never run. An expected error that does not come is an error too, so the compiler checks both functions.
import type { Json, ManyToMany, Request, Writable } from '../../src/index.ts'
import { id, integer, json, model, string } from '../../src/index.ts'
import { Comment, Image, Owner, Pair, Post, Role, roleUser, Tag, User, Video } from './blog.ts'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type IsAny<T> = 0 extends 1 & T ? true : false

function holds<_T extends true>(): void {}

class JsonKind extends model('json_kinds', {
  id: id(),
  kind: json<'post' | 'video'>(),
  parentId: integer(),
}) {}

class Numbered extends model('numbered', {
  id: id(),
  1: string(),
  2: integer(),
  kind: string<'post'>(),
}) {
  get 3() {
    return this.hasMany(Comment, 'commentableId')
  }

  get 4() {
    return this.belongsTo(User, 'id')
  }

  get 5() {
    return this.morphTo('kind', 'id', { post: Post })
  }
}

class Quoted extends model('quoted', {
  id: id(),
  '1': string(),
  '2': integer(),
}) {
  get '3'() {
    return this.hasMany(Comment, 'commentableId', { ownKey: '2' })
  }
}

// An interface has no index signature, so a type that needs one refuses it.
interface CommentInput {
  body: string
}

declare const jsonKind: JsonKind
declare const letters: Owner['letters']
declare const quoted: Quoted
declare const numbered: Numbered
declare const numberedRows: Writable<Numbered[], Numbered, { 1: string; createdAt: Date }, CommentInput>
declare const joinedByInterface: ManyToMany<Comment, Comment, any, CommentInput, number, CommentInput, [CommentInput?]>

export async function valid(request: Request, post: Post, user: User, tag: Tag, role: Role, flag: boolean) {
  // nested, filtered, ordered, limited
  const page = await Post.query()
    .with('user', 'tags')
    .with('comments', (comments) => comments.where('approved', true).latest().limit(3).with('user'))
    .firstOrFail()
  holds<Equal<typeof page.user.value.name, string>>()
  const [comment] = page.comments.value
  holds<Equal<IsAny<typeof comment>, false>>()
  holds<Equal<NonNullable<typeof comment>['user']['value']['name'], string>>()
  const sent = {} as Json<typeof page>
  holds<Equal<(typeof sent.comments)[number]['user']['name'], string>>()
  holds<Equal<(typeof sent.comments)[number]['commentableType'], 'post' | 'video'>>()
  holds<Equal<(typeof sent.tags)[number], Readonly<{ id: number; name: string }>>>()

  const deep = await User.query()
    .with('posts', (posts) => posts.with('comments', (comments) => comments.with('user', (u) => u.with('roles'))))
    .firstOrFail()
  const deepest = deep.posts.value[0]!.comments.value[0]!.user.value.roles.value
  holds<Equal<(typeof deepest)[number]['join']['level'], 'owner' | 'member'>>()
  const edited = await Post.query().with('editor', (editor) => editor.with('roles')).firstOrFail()
  holds<Equal<null extends typeof edited.editor.value ? true : false, true>>()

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
    .with('user', (author) => author.with('roles').withCount('posts'))
    .firstOrFail()
  holds<Equal<null extends typeof filtered.taylor.value ? true : false, true>>()
  holds<Equal<null extends typeof filtered.editor.value ? true : false, true>>()
  filtered.editor.value?.posts.value
  filtered.user.value.roles.value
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
  const nested = await request.model(user.latestPost.query().with('tags'))
  holds<Equal<typeof nested.tags.value, Tag[]>>()

  // join rows
  const withRoles = await User.query()
    .with('roles', (roles) => roles.where('join.level', 'owner').latest('join.createdAt'))
    .firstOrFail()
  const [first] = withRoles.roles.value
  holds<Equal<NonNullable<typeof first>['join']['level'], 'owner' | 'member'>>()
  interface SentRole {
    readonly id: number
    readonly name: string
    join: Readonly<{ level: 'owner' | 'member'; createdAt: string }>
  }
  holds<Equal<Json<NonNullable<typeof first>>, { [K in keyof SentRole]: SentRole[K] }>>()
  await User.query()
    .with('roles', (roles) => roles.where('join.level', 'owner').latest('join.createdAt'))
    .get()
  await User.query()
    .whereHas('roles', (roles) => roles.where('join.level', 'owner').where('name', 'billing'))
    .get()
  await post.tags.attach(tag)
  await post.tags.attach([1, 2])
  await post.tags.sync([1, 2])
  await user.roles.attach({ roleId: role.id, level: 'owner' })
  await user.roles.sync([{ roleId: 1, level: 'owner' }, { roleId: 2, level: 'member' }])
  await user.roles.updateJoin(role, { level: 'member' })
  await user.ownedRoles.attach(role)
  await user.ownedRoles.create({ name: 'Billing' })
  await post.labels.sync([1])
  await post.tags.create({ name: 'Go' })
  const billing = await user.roles.create({ name: 'Billing' }, { level: 'owner' })
  billing.join.createdAt

  // a join row whose other columns are hidden is not sent
  const owner = await Owner.query().with('pairs').firstOrFail()
  owner.pairs.value[0]!.join.secret
  const sentOwner = {} as Json<typeof owner>
  holds<Equal<'join' extends keyof (typeof sentOwner.pairs)[number] ? true : false, false>>()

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
    .with('user', (u) => (flag ? u.with('roles') : u))
    .firstOrFail()
  maybe.user.value.name

  // a condition on a relationship that picks a row
  await User.query().whereHas('latestPost', (posts) => posts.where('title', 'a')).get()

  // aggregates
  const busy = await User.query()
    .withCount('posts')
    .withSum('posts', 'votes')
    .withMax('posts', 'publishedAt')
    .withExists('roles')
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
    rolesExists: boolean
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
  const again = await full.load((p) => p.with('tags'))
  again.user.value.name
  again.tags.value
  again.commentsCount
  const many = await Post.load([full], (p) => p.with('editor'))
  many[0]!.user.value.name
  many[0]!.editor.value?.name
  const missing = await Post.loadMissing([post], (p) => p.with('user', 'editor'))
  missing[0]!.user.value.name
  missing[0]!.editor.value?.name
  const below = await Post.loadMissing([example], (p) =>
    p.with('comments', (comments) => comments.with('user', (u) => u.with('roles'))),
  )
  below[0]!.comments.value[0]!.user.value.roles.value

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
  const both = await author.loadMissing((u) => u.with('posts', (posts) => posts.with('tags', 'comments')))
  both.posts.value.map((found) => [found.user.value.name, found.tags.value, found.comments.value])
  both.posts.value.find((found) => found.user.value.name === 'a')?.comments.value
  both.posts.value.filter((found) => found.comments.value.length > 0)[0]?.user.value
  for (const found of both.posts.value) [found.user.value.name, found.tags.value]
  const sentBoth = {} as Json<typeof both>
  sentBoth.posts.map((found) => [
    found.user.name,
    found.tags.map((each) => each.name),
    found.comments.map((comment) => comment.body),
  ])
  const deepBoth = await both.loadMissing((u) =>
    u.with('posts', (posts) => posts.with('comments', (comments) => comments.with('user'))),
  )
  deepBoth.posts.value.map((found) =>
    found.comments.value.map((comment) => [comment.user.value.name, found.user.value.name]),
  )
  const sentDeep = {} as Json<typeof deepBoth>
  sentDeep.posts.map((found) => found.comments.map((comment) => [comment.user.name, found.user.name]))

  // several kinds of parent
  const comments = await Comment.query()
    .with('commentable', { post: (posts) => posts.with('user'), video: (videos) => videos.with('channel') })
    .with('user')
    .get()
  for (const each of comments) {
    holds<Equal<typeof each.user.value.name, string>>()
    if (each.commentableType === 'post') {
      holds<Equal<NonNullable<typeof each.commentable.value>['user']['value']['name'], string>>()
    } else {
      holds<Equal<NonNullable<typeof each.commentable.value>['channel']['value']['name'], string>>()
    }
  }
  const sentComments = {} as Json<typeof comments>
  for (const each of sentComments) {
    if (each.commentableType === 'post') holds<Equal<NonNullable<typeof each.commentable>['title'], string>>()
    else holds<Equal<NonNullable<typeof each.commentable>['name'], string>>()
  }
  const plainParent = await Comment.query().with('user', 'commentable').firstOrFail()
  plainParent.user.value.name
  if (plainParent.commentableType === 'post') plainParent.commentable.value?.title
  await Comment.query().whereHas('commentable', { post: (posts) => posts.where('title', 'like', '%Go%') }).get()
  await Comment.query().whereDoesntHave('commentable').get()
  await Comment.query().whereDoesntHave('commentable', { post: (posts) => posts.where('title', 'a') }).get()
  const parent = await comments[0]!.commentable.get()
  holds<Equal<typeof parent, Post | Video | null>>()
  if (parent instanceof Post) parent.title

  // a type column that can be null
  const image = await Image.query().with('owner', { post: (posts) => posts.with('user') }).firstOrFail()
  if (image.ownerType === null) holds<Equal<typeof image.owner.value, null>>()
  else if (image.ownerType === 'post') image.owner.value?.user.value.name
  else image.owner.value?.name
  const sentImage = {} as Json<typeof image>
  if (sentImage.ownerType === 'post') sentImage.owner?.user.name

  // two of them narrow on their own
  const pair = await Pair.query().with('a', 'b').firstOrFail()
  if (pair.aType === 'post') pair.a.value?.title
  if (pair.aType === 'video' && pair.bType === 'user') {
    pair.a.value?.name
    pair.b.value?.email
  }
  const sentPair = {} as Json<typeof pair>
  if (sentPair.bType === 'post') sentPair.b?.title

  // load several kinds of parent, and load into a model that has one
  const plainComment = await Comment.query().firstOrFail()
  const withParent = await plainComment.load((c) => c.with('commentable', { post: (posts) => posts.with('tags') }))
  const more = await withParent.load((c) => c.with('user'))
  more.user.value.name
  if (more.commentableType === 'post') more.commentable.value?.tags.value

  // a number in quotes is a name like any other
  Quoted.query().where('1', 'a').orWhere('1', 'a').orderBy('1').latest('1')
  Quoted.query().whereHas('3').whereDoesntHave('3').whereCount('3', '>', 1).with('3', (found) => found).withCount('3')
  quoted.only('1')
  post.belongsTo(Quoted, 'userId', { relatedKey: '2' })

  // the types of an application can be interfaces
  await numberedRows.create({ body: 'a' })
  await joinedByInterface.create({ body: 'a' }, { body: 'a' })
}

interface NotExact {
  one: 'user' | 'editor'
  many: ('user' | 'editor')[]
  either: readonly ['user'] | readonly ['editor']
  optional: readonly ['user', 'editor'?]
}

export async function invalid(post: Post, user: User, role: Role, names: NotExact, flag: boolean) {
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
  // @ts-expect-error the relationship sets the key of the owner
  user.roles.attach({ roleId: 1, level: 'owner', userId: 2 })
  // @ts-expect-error a key of the join row does not change
  user.roles.updateJoin(role, { roleId: 3 })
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
  const maybe = await Post.query().with('user', (u) => (flag ? u.with('roles') : u)).firstOrFail()
  // @ts-expect-error loaded in only one branch
  maybe.user.value.roles.value
  // @ts-expect-error a value that the join column does not have
  User.query().with('roles', (roles) => roles.where('join.level', 'admin'))
  // @ts-expect-error an unknown join column
  User.query().whereHas('roles', (roles) => roles.where('join.nope', 1))
  // @ts-expect-error the join row needs a level
  user.roles.attach(role)
  // @ts-expect-error the join row needs a level
  user.roles.sync([1, 2])
  // @ts-expect-error the join row needs a level
  user.roles.create({ name: 'a' })
  // @ts-expect-error a value that the join column does not have
  user.roles.attach({ roleId: 1, level: 'admin' })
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
  // @ts-expect-error a column of the join table
  User.query().withMax('roles', 'join.level')
  // @ts-expect-error a sum of text
  User.query().withSum('posts', 'title')
  // @ts-expect-error an order by a count that was not asked for
  User.query().orderBy('postsCount')
  // @ts-expect-error Postgres has no largest boolean
  Post.query().withMax('comments', 'approved')
  // @ts-expect-error Postgres has no largest JSON value
  Owner.query().withMax('pairs', 'meta')
  // @ts-expect-error a step of through with join rows
  user.posts.through((p) => p.tags)
  // @ts-expect-error a step of through with join rows
  user.roles.through((r) => r.users)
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
  const maybeJoin: { where?: { level: 'owner' } } = flag ? { where: { level: 'owner' } } : {}
  // @ts-expect-error fixed values of a join table that can be missing as a whole
  user.belongsToMany(Role, roleUser, 'userId', 'roleId', maybeJoin)
  const maybeAll: { where: { body: string } } | undefined = flag ? { where: { body: 'a' } } : undefined
  // @ts-expect-error options that can be missing as a whole
  user.hasMany(Post, 'userId', maybeAll)
  const maybeAllJoin: { where: { level: 'owner' } } | undefined = flag ? { where: { level: 'owner' } } : undefined
  // @ts-expect-error options of a join table that can be missing as a whole
  user.belongsToMany(Role, roleUser, 'userId', 'roleId', maybeAllJoin)
  const either: { where: { level: 'owner' } } | { where: { note: string } } = flag
    ? { where: { level: 'owner' } }
    : { where: { note: 'a' } }
  // @ts-expect-error fixed values with two shapes
  user.belongsToMany(Role, roleUser, 'userId', 'roleId', either)
  const noBody: { body?: never } = {}
  // @ts-expect-error a fixed value whose name can be missing
  user.hasMany(Post, 'userId', { where: noBody })
  // @ts-expect-error fixed values in the type, and none in the call
  user.hasMany<typeof Post, 'userId', { where: { body: string } }>(Post, 'userId')
  const noLevel: { level?: never } = {}
  // @ts-expect-error a fixed value of a join table whose name can be missing
  user.belongsToMany(Role, roleUser, 'userId', 'roleId', { where: noLevel })
  // @ts-expect-error a text as the key of a join table
  user.belongsToMany(Role, roleUser, 'level', 'roleId')
  // @ts-expect-error one column for both keys
  user.belongsToMany(Role, roleUser, 'userId', 'userId')
  // @ts-expect-error a decimal compared with a text
  post.belongsTo(User, 'price', { relatedKey: 'email' })
  const page = await Post.query().with('comments', (comments) => comments.with('user')).firstOrFail()
  // @ts-expect-error not loaded in the nested query
  page.comments.value[0]!.commentable.value
  const comment = await Comment.query().with('commentable').firstOrFail()
  // @ts-expect-error either a post or a video
  comment.commentable.value?.title
  // @ts-expect-error a kind that does not exist
  Comment.query().with('commentable', { photo: (q) => q })
  // @ts-expect-error a kind that does not exist beside one that does
  Comment.query().with('commentable', { post: (q) => q, photo: () => Post.query() })
  // @ts-expect-error a query of another kind
  Comment.query().with('commentable', { post: () => Video.query() })
  // @ts-expect-error a limit for the parents of all comments together
  Comment.query().with('commentable', { post: (posts) => posts.limit(1) })
  // @ts-expect-error a column of the other kind
  Comment.query().whereHas('commentable', { video: (videos) => videos.where('title', 'a') })
  // @ts-expect-error a kind that the type column does not have
  comment.morphTo('commentableType', 'commentableId', { post: Post, video: Video, photo: Post })
  // @ts-expect-error a text for the id of a parent
  comment.morphTo('commentableType', 'body', { post: Post, video: Video })
  // @ts-expect-error a type column without a fixed list of kinds
  post.morphTo('title', 'votes', { post: Post })
  // @ts-expect-error a JSON column as the type of a parent
  jsonKind.morphTo('kind', 'parentId', { post: Post, video: Video })
  const pair = await Pair.query().with('a', 'b').firstOrFail()
  if (pair.aType === 'post') {
    // @ts-expect-error one type column says nothing about the other
    const other: 'post' = pair.bType
    // @ts-expect-error one type column says nothing about the other
    pair.b.value?.title
  }

  // The names of columns and relationships are text, also where JavaScript would take a number.
  // @ts-expect-error a number as the name of a column
  Numbered.query().where(1, 'a')
  // @ts-expect-error a number as the name of a column that is compared
  Numbered.query().where(1, '=', 'a')
  // @ts-expect-error a number as the name of a column with an order
  Numbered.query().where(1, 'like', 'a%')
  // @ts-expect-error a number as the name of a column with a list
  Numbered.query().where(1, 'in', ['a'])
  // @ts-expect-error a number as the name of a column
  Numbered.query().orWhere(1, 'a')
  // @ts-expect-error a number as the name of a column that is compared
  Numbered.query().orWhere(1, '=', 'a')
  // @ts-expect-error a number as the name of a column with an order
  Numbered.query().orWhere(1, 'like', 'a%')
  // @ts-expect-error a number as the name of a column with a list
  Numbered.query().orWhere(1, 'in', ['a'])
  // @ts-expect-error a number as the name of a column
  Numbered.query().orderBy(1)
  // @ts-expect-error a number as the name of a column
  Numbered.query().latest(1)
  // @ts-expect-error a number as the name of a column
  numberedRows.one((rows) => rows.orderBy(1))
  // @ts-expect-error a number as the name of a column
  numberedRows.one((rows) => rows.latest(1))
  // @ts-expect-error a number as the name of a column
  numbered.only(1)
  // @ts-expect-error a number as the name of a key
  post.belongsTo(Numbered, 'userId', { relatedKey: 2 })
  // @ts-expect-error a number as the name of a key
  numbered.hasMany(Comment, 'commentableId', { ownKey: 2 })
  // @ts-expect-error a number as the name of a relationship
  Numbered.query().whereHas(3)
  // @ts-expect-error a number as the name of a relationship with several kinds of parent
  Numbered.query().whereHas(5)
  // @ts-expect-error a number as the name of a relationship
  Numbered.query().whereDoesntHave(3)
  // @ts-expect-error a number as the name of a relationship with several kinds of parent
  Numbered.query().whereDoesntHave(5)
  // @ts-expect-error a number as the name of a relationship
  Numbered.query().whereCount(3, '>', 1)
  // @ts-expect-error a number as the name of a relationship that can be filtered
  Numbered.query().with(3, (found) => found)
  // @ts-expect-error a number as the name of a relationship that always has a model
  Numbered.query().with(4, (found) => found)
  // @ts-expect-error a number as the name of a relationship with several kinds of parent
  Numbered.query().with(5, { post: (posts) => posts })
}

// @ts-expect-error values that are no object
export type WritesText = Writable<Comment[], Comment, any, string>
// @ts-expect-error values that are no object
export type LinksText = ManyToMany<Comment, Comment, any, string, number, object, []>
// @ts-expect-error a join row that is no object
export type JoinsText = ManyToMany<Comment, Comment, any, object, number, object, [string]>
