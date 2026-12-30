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
  await schema.create('letters', (table) => {
    table.id()
    // The model promises a text. A test needs a letter without an author.
    table.string('author_email').nullable()
  })
  await schema.create('owners', (table) => {
    table.id()
    table.string('email').nullable()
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
