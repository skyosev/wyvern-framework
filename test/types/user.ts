import { id, model, string, timestamp } from '../../src/index.ts'
import { Post } from './post.ts'

export class User extends model('users', {
  id: id(),
  name: string(),
  email: string(),
  password: string().nullable().hidden(),
  createdAt: timestamp().default(),
  updatedAt: timestamp().default(),
}) {
  get posts() {
    return this.hasMany(Post, 'userId')
  }

  get profilePost() {
    return this.hasOne(Post, 'editorId')
  }

  get initials() {
    return this.name.slice(0, 2)
  }
}
