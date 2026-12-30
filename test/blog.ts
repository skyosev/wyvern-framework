import type { CreateOf } from '../src/database/model.ts'
import { schema } from '../src/database/schema.ts'
import { Comment, Post, User } from './types/blog.ts'

/** No column has a foreign key, so that a test can make a row whose parent does not exist. */
export async function createBlogTables(): Promise<void> {
  await schema.create('users', (table) => {
    table.id()
    table.string('name')
    table.string('email')
    table.string('password').nullable()
    table.timestamp('created_at')
  })
  await schema.create('posts', (table) => {
    table.id()
    table.bigint('user_id')
    table.bigint('editor_id').nullable()
    table.string('title')
    table.text('body')
    table.integer('votes').default(0)
    table.decimal('price', 20, 4).nullable()
    table.timestamp('published_at').nullable()
    table.timestamp('created_at')
  })
  await schema.create('videos', (table) => {
    table.id()
    table.string('name')
    table.bigint('user_id')
  })
  await schema.create('comments', (table) => {
    table.id()
    table.bigint('user_id')
    table.text('body')
    table.boolean('approved').default(false)
    table.string('commentable_type')
    table.bigint('commentable_id')
    table.timestamp('created_at')
  })
  await schema.create('images', (table) => {
    table.id()
    table.string('url')
    table.string('owner_type').nullable()
    table.bigint('owner_id').nullable()
  })
  await schema.create('letters', (table) => {
    table.id()
    // The model promises a text. A test needs a letter without an author.
    table.string('author_email').nullable()
  })
  await schema.create('owners', (table) => {
    table.id()
    table.string('email').nullable()
  })
  await schema.create('pairs', (table) => {
    table.id()
    table.string('a_type')
    table.bigint('a_id')
    table.string('b_type')
    table.bigint('b_id')
    table.json('meta')
  })
  await schema.create('roles', (table) => {
    table.id()
    table.string('name')
  })
  await schema.create('tags', (table) => {
    table.id()
    table.string('name')
  })
  await schema.create('role_user', (table) => {
    table.bigint('user_id')
    table.bigint('role_id')
    table.string('level')
    table.string('note').nullable()
    table.timestamp('created_at')
    table.unique(['user_id', 'role_id'])
  })
  await schema.create('post_tag', (table) => {
    table.bigint('post_id')
    table.bigint('tag_id')
    table.unique(['post_id', 'tag_id'])
  })
  await schema.create('taggables', (table) => {
    table.bigint('tag_id')
    table.string('taggable_type')
    table.bigint('taggable_id')
    table.unique(['tag_id', 'taggable_type', 'taggable_id'])
  })
  // Without a unique index, so that a test can see that a pair is still linked once.
  await schema.create('silent', (table) => {
    table.bigint('user_id')
    table.bigint('pair_id')
    table.string('secret').default('hidden')
  })
}

let added = 0

export function addUser(values: Partial<CreateOf<User>> = {}): Promise<User> {
  const n = ++added
  return User.create({ name: `User ${n}`, email: `user${n}@example.com`, ...values })
}

export function addPost(values: Partial<CreateOf<Post>> = {}): Promise<Post> {
  return Post.create({ userId: 1, title: `Post ${++added}`, body: 'Text', ...values })
}

export function addComment(values: Partial<CreateOf<Comment>> = {}): Promise<Comment> {
  return Comment.create({ userId: 1, body: 'Text', commentableType: 'post', commentableId: 1, ...values })
}

/** Noon of a day in January 2026. */
export function day(n: number): Date {
  return new Date(Date.UTC(2026, 0, n, 12))
}
