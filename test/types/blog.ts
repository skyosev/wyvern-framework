import { boolean, decimal, id, integer, joinTable, json, model, string, timestamp } from '../../src/index.ts'

export const postTag = joinTable('post_tag', {
  postId: integer(),
  tagId: integer(),
})

export const roleUser = joinTable('role_user', {
  userId: integer(),
  roleId: integer(),
  level: string<'owner' | 'member'>(),
  note: string().nullable().hidden(),
  createdAt: timestamp().default(),
})

export const taggables = joinTable('taggables', {
  tagId: integer(),
  taggableType: string<'post' | 'video'>(),
  taggableId: integer(),
})

export const silent = joinTable('silent', {
  userId: integer(),
  pairId: integer(),
  secret: string().default().hidden(),
})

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

  get publishedPosts() {
    return this.posts.filtered((posts) => posts.where('publishedAt', '!=', null))
  }

  get latestPost() {
    return this.posts.one((posts) => posts.latest('publishedAt'))
  }

  get latestPublishedPost() {
    return this.publishedPosts.one((posts) => posts.latest('publishedAt'))
  }

  get postComments() {
    return this.posts.through((post) => post.comments)
  }

  get commentsOnLatest() {
    return this.latestPost.through((post) => post.comments)
  }

  get latestComments() {
    return this.posts.through((post) => post.latestComment)
  }

  get latestComment() {
    return this.posts.through((post) => post.comments).one((comments) => comments.latest('id'))
  }

  get roles() {
    return this.belongsToMany(Role, roleUser, 'userId', 'roleId')
  }

  get ownedRoles() {
    return this.belongsToMany(Role, roleUser, 'userId', 'roleId', { where: { level: 'owner' } })
  }

  get letters() {
    return this.hasMany(Letter, 'authorEmail', { ownKey: 'email' })
  }
}

export class Role extends model('roles', {
  id: id(),
  name: string(),
}) {
  get users() {
    return this.belongsToMany(User, roleUser, 'roleId', 'userId')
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

  get taylor() {
    return this.user.filtered((user) => user.where('name', 'Taylor'))
  }

  get editor() {
    return this.belongsTo(User, 'editorId')
  }

  get comments() {
    return this.hasMany(Comment, 'commentableId', { where: { commentableType: 'post' } })
  }

  get latestComment() {
    return this.comments.one((comments) => comments.latest())
  }

  get tags() {
    return this.belongsToMany(Tag, postTag, 'postId', 'tagId')
  }

  get postsOfAuthor() {
    return this.user.through((user) => user.posts)
  }

  get labels() {
    return this.belongsToMany(Tag, taggables, 'taggableId', 'tagId', { where: { taggableType: 'post' } })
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

  get commentable() {
    return this.morphTo('commentableType', 'commentableId', { post: Post, video: Video })
  }
}

export class Tag extends model('tags', {
  id: id(),
  name: string(),
}) {
  get posts() {
    return this.belongsToMany(Post, postTag, 'tagId', 'postId')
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

export class Image extends model('images', {
  id: id(),
  url: string(),
  ownerType: string<'post' | 'user'>().nullable(),
  ownerId: integer().nullable(),
}) {
  get owner() {
    return this.morphTo('ownerType', 'ownerId', { post: Post, user: User })
  }
}

export class Pair extends model('pairs', {
  id: id(),
  aType: string<'post' | 'video'>(),
  aId: integer(),
  bType: string<'post' | 'user'>(),
  bId: integer(),
  meta: json<{ x: number }>(),
}) {
  get a() {
    return this.morphTo('aType', 'aId', { post: Post, video: Video })
  }

  get b() {
    return this.morphTo('bType', 'bId', { post: Post, user: User })
  }
}

export class Owner extends model('owners', {
  id: id(),
  email: string().nullable(),
}) {
  get pairs() {
    return this.belongsToMany(Pair, silent, 'userId', 'pairId')
  }

  get letters() {
    return this.hasMany(Letter, 'authorEmail', { ownKey: 'email' })
  }
}
