// Compiled and never run. An unused `@ts-expect-error` is an error itself, so the compiler checks both functions.
import { factory, id, json, model, string } from '../../src/index.ts'
import type { Json, Query, Request } from '../../src/index.ts'
import { Post } from './post.ts'
import { User } from './user.ts'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type IsAny<T> = 0 extends 1 & T ? true : false

function holds<_T extends true>(): void {}

class Label extends model('labels', {
  id: id(),
  texts: json<Record<string, string>>(),
  list: json<readonly string[]>(),
  anything: json(),
  secret: string().hidden(),
}) {}

function recent<M, R extends { createdAt: Date }>(query: Query<M, R>) {
  return query.latest().limit(5)
}

function recentBy<M, R extends { createdAt: Date }>(query: Query<M, R>, column?: keyof R & string) {
  return query.latest(column)
}

export async function valid(request: Request, plain: Post, user: User) {
  const post = await Post.query().with('user', 'editor').firstOrFail()
  holds<Equal<typeof post.user.value.name, string>>()
  const editorName = post.editor.value?.name
  holds<Equal<typeof editorName, string | undefined>>()

  Post.query()
    .where('title', 'a')
    .where('publishedAt', null)
    .where('title', '=', 'a')
    .where('publishedAt', '!=', null)
    .where('votes', '>', 1)
    .where('publishedAt', '<=', new Date())
    .where('title', 'like', 'a%')
    .where('id', 'in', [1, 2])
    .where('editorId', 'not in', [1])
    .where((group) => group.where('id', 1).orWhere('title', 'a'))
    .orWhere('title', 'a')
    .orWhere('publishedAt', '!=', null)
    .orWhere('votes', '<', 1)
    .orWhere('id', 'in', [1])
    .orWhere((group) => group.where('id', 1))
  Post.query().whereHas('user', (author) => author.where('name', 'Taylor'))
  Post.query().whereHas('comments', (comment) => comment.whereHas('replies'))
  Label.query().latest('id')
  Post.query().latest()
  Post.query().latest('id')
  Post.query().latest(undefined)
  recent(Post.query())
  recentBy(Post.query(), 'id')

  const updated = await post.update({ title: 'b' })
  holds<Equal<typeof updated.user.value.name, string>>()

  const found = await request.model(Post)
  holds<Equal<typeof found, Post>>()
  const withUser = await request.model(Post.query().with('user'))
  holds<Equal<typeof withUser.user.value.name, string>>()

  const author = await plain.user.get()
  holds<Equal<IsAny<typeof author>, false>>()
  holds<Equal<typeof author, User>>()
  const posts = await user.posts.get()
  holds<Equal<IsAny<(typeof posts)[number]>, false>>()
  holds<Equal<typeof posts, Post[]>>()
  const profilePost = await user.profilePost.get()
  holds<Equal<typeof profilePost, Post | null>>()

  const UserFactory = factory(User, (n) => ({ name: `User ${n}`, email: 'a' }))
  const PostFactory = factory(Post, () => ({ userId: UserFactory, editorId: UserFactory, title: 'a', body: 'b' }))
  const made = await PostFactory.create({ userId: 1 })
  holds<Equal<typeof made, Post>>()
  const several = await UserFactory.createMany(2, { name: 'a' })
  holds<Equal<typeof several, User[]>>()

  holds<Equal<typeof user.password, string | null>>()
  const picked = plain.only('id', 'title')
  holds<Equal<keyof typeof picked, 'id' | 'title'>>()

  holds<Equal<Json<Post>['createdAt'], string>>()
  holds<Equal<Json<typeof post>['user']['name'], string>>()
  holds<Equal<Json<Label>['texts'], Record<string, string>>>()
  holds<Equal<Json<Label>['list'], string[]>>()
  holds<Equal<Json<Label>['anything'], unknown>>()
  holds<Equal<keyof Json<Label>, 'id' | 'texts' | 'list' | 'anything'>>()
}

class Lookalike {
  static table = 'posts'
  static columns = {}
  id = 1
}

interface Names {
  relationship: 'user' | 'editor'
  relationships: ('user' | 'editor')[]
  eitherRelationships: readonly ['user'] | readonly ['editor']
  optionalRelationship: readonly ['user', 'editor'?]
  column: 'id' | 'title'
  columns: ('id' | 'title')[]
  eitherColumns: readonly ['id', 'title'] | readonly ['id', 'body']
}

export async function invalid(request: Request, plain: Post, user: User, names: Names) {
  const loaded = await Post.query().with('user', 'editor').firstOrFail()
  const sent = {} as Json<typeof loaded>

  // @ts-expect-error an unknown column
  Post.query().where('nope', 1)
  // @ts-expect-error an unknown column in a group
  Post.query().where((group) => group.where('nope', 1))
  // @ts-expect-error a column that the related model does not have
  Post.query().whereHas('user', (author) => author.where('title', 'a'))
  // @ts-expect-error a value of the wrong type
  Post.query().where('title', 1)
  // @ts-expect-error a value of the wrong type with an operator
  Post.query().where('title', '=', 1)
  // @ts-expect-error an unknown operator
  Post.query().where('title', '~', 'a')
  // @ts-expect-error null has no order
  Post.query().where('publishedAt', '<', null)
  // @ts-expect-error null in a list
  Post.query().where('publishedAt', 'in', [null])
  // @ts-expect-error a model without createdAt needs the name of a column
  Label.query().latest()

  // @ts-expect-error a required field is missing
  Post.create({ userId: 1, title: 'a' })
  // @ts-expect-error an unknown field
  Post.create({ userId: 1, title: 'a', body: 'b', nope: 1 })
  // @ts-expect-error the id does not change
  plain.update({ id: 5 })
  // @ts-expect-error a model comes from the database
  new Post()

  // @ts-expect-error a required field is missing in a factory
  factory(User, () => ({ name: 'a' }))
  const UserFactory = factory(User, () => ({ name: 'a', email: 'b' }))
  // @ts-expect-error a factory for a column that holds text
  factory(Post, () => ({ userId: 1, title: UserFactory, body: 'b' }))
  // @ts-expect-error an unknown field
  UserFactory.create({ nope: 1 })

  // @ts-expect-error an unknown relationship
  Post.query().with('author')
  // @ts-expect-error a column is not a relationship
  Post.query().with('title')
  // @ts-expect-error a name that is a union
  Post.query().with(names.relationship)
  // @ts-expect-error a list of unknown length
  Post.query().with(...names.relationships)
  // @ts-expect-error a choice between two lists
  Post.query().with(...names.eitherRelationships)
  // @ts-expect-error a list with an optional entry
  Post.query().with(...names.optionalRelationship)
  // @ts-expect-error a name that is a union
  plain.only(names.column)
  // @ts-expect-error a list of unknown length
  plain.only(...names.columns)
  // @ts-expect-error a choice between two lists
  plain.only(...names.eitherColumns)
  // @ts-expect-error a hidden column
  user.only('password')

  // @ts-expect-error a class that is not a model
  request.model(Date)
  // @ts-expect-error a class that only looks like a model
  request.model(Lookalike)

  // @ts-expect-error a relationship that was not loaded
  plain.user.value
  // @ts-expect-error the editor can be null
  loaded.editor.value.name
  // @ts-expect-error an unknown key of this model
  plain.belongsTo(User, 'usrId')
  // @ts-expect-error an unknown key of the related model
  user.hasMany(Post, 'usrId')

  // @ts-expect-error a getter is not sent
  sent.user.initials
  // @ts-expect-error a hidden column is not sent
  sent.user.password
  // @ts-expect-error a relationship that was not loaded is not sent
  sent.comments
}
