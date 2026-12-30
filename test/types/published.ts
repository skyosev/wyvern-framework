// What a package exports for others. The return types are left out, so the compiler must be able to name them itself.
import { Post, User } from './blog.ts'

export const postPage = () =>
  Post.query().with('user').with('comments', (comments) => comments.with('user')).withCount('comments').get()

export const people = () => User.query().with('roles').firstOrFail()
