import { boolean, decimal, id, integer, model, string, timestamp } from '../../src/index.ts'

export class User extends model('users', {
  id: id(),
  name: string(),
  email: string(),
  password: string().nullable().hidden(),
  createdAt: timestamp().default(),
}) {
  get posts() {
    return this.hasMany(Post, 'userId')
  }

  get letters() {
    return this.hasMany(Letter, 'authorEmail', { ownKey: 'email' })
  }
}

export class Post extends model('posts', {
  id: id(),
  userId: integer(),
  editorId: integer().nullable(),
  title: string(),
  body: string(),
  votes: integer().default(),
  price: decimal().nullable(),
  publishedAt: timestamp().nullable(),
  createdAt: timestamp().default(),
}) {
  get user() {
    return this.belongsTo(User, 'userId')
  }

  get editor() {
    return this.belongsTo(User, 'editorId')
  }

  get comments() {
    return this.hasMany(Comment, 'commentableId', { where: { commentableType: 'post' } })
  }
}

export class Video extends model('videos', {
  id: id(),
  name: string(),
  userId: integer(),
}) {
  get channel() {
    return this.belongsTo(User, 'userId')
  }

  get comments() {
    return this.hasMany(Comment, 'commentableId', { where: { commentableType: 'video' } })
  }
}

export class Comment extends model('comments', {
  id: id(),
  userId: integer(),
  body: string(),
  approved: boolean().default(),
  commentableType: string<'post' | 'video'>(),
  commentableId: integer(),
  createdAt: timestamp().default(),
}) {
  get user() {
    return this.belongsTo(User, 'userId')
  }
}

export class Letter extends model('letters', {
  id: id(),
  authorEmail: string(),
}) {
  get author() {
    return this.belongsTo(User, 'authorEmail', { relatedKey: 'email' })
  }
}

export class Owner extends model('owners', {
  id: id(),
  email: string().nullable(),
}) {
  get letters() {
    return this.hasMany(Letter, 'authorEmail', { ownKey: 'email' })
  }
}
