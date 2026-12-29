import { id, integer, model, string } from '../../src/index.ts'

export class Comment extends model('comments', {
  id: id(),
  postId: integer(),
  parentId: integer().nullable(),
  body: string(),
}) {
  get parent() {
    return this.belongsTo(Comment, 'parentId')
  }

  get replies() {
    return this.hasMany(Comment, 'parentId')
  }
}
