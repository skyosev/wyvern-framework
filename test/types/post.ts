import { boolean, decimal, id, integer, json, model, string, timestamp } from '../../src/index.ts'
import { Comment } from './comment.ts'
import { User } from './user.ts'

export class Post extends model('posts', {
  id: id(),
  userId: integer(),
  editorId: integer().nullable(),
  title: string(),
  body: string(),
  votes: integer().default(),
  isPinned: boolean().default(),
  price: decimal().nullable(),
  meta: json<{ tags: string[] }>().nullable(),
  publishedAt: timestamp().nullable(),
  createdAt: timestamp().default(),
  updatedAt: timestamp().default(),
}) {
  get user() {
    return this.belongsTo(User, 'userId')
  }

  get editor() {
    return this.belongsTo(User, 'editorId')
  }

  get comments() {
    return this.hasMany(Comment, 'postId')
  }
}
