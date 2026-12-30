import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { boolean, id, integer, model, string } from '../src/index.ts'
import { addComment, addPost, addUser, createBlogTables } from './blog.ts'
import { databaseApp, inCommand, ownDatabase, recordStatements } from './database.ts'
import { Pair, Post, User, Video } from './types/blog.ts'

const MOST_VOTES = 10

class Writer extends model('users', { id: id(), name: string() }) {
  get articles() {
    return this.hasMany(Article, 'userId')
  }
}

class Article extends model('posts', { id: id(), userId: integer(), title: string(), votes: integer().default() }) {
  get writer() {
    return this.belongsTo(Writer, 'userId')
  }

  get siblings() {
    return this.writer.through((writer) => writer.articles).filtered((articles) => articles.where('id', '!=', this.id))
  }

  get remarks() {
    return this.hasMany(Remark, 'commentableId', { where: { commentableType: 'post' } })
  }

  get approvedRemarks() {
    return this.remarks.filtered((remarks) => remarks.where('approved', true))
  }

  get shownRemarks() {
    return this.votes > MOST_VOTES ? this.remarks : this.approvedRemarks
  }

  get articlesWithSameVotes() {
    return this.hasMany(Article, 'userId', { ownKey: 'userId', where: { votes: this.votes } })
  }

  get favorites() {
    return this.remarksOf(true)
  }

  remarksOf(approved: boolean) {
    const { name } = this.constructor
    return this.remarks.filtered((remarks) => remarks.where('approved', approved).where('body', '!=', name))
  }
}

class Remark extends model('comments', {
  id: id(),
  userId: integer(),
  body: string(),
  approved: boolean().default(),
  commentableType: string<'post' | 'video'>(),
  commentableId: integer(),
}) {
  get parent() {
    const post = this.approved ? Post : Article
    return this.morphTo('commentableType', 'commentableId', { post, video: Video })
  }
}

const { url, client } = await ownDatabase()
const { app } = databaseApp(url)
await inCommand(app, createBlogTables)

beforeEach(async () => {
  await client.query('truncate users, posts, videos, comments, pairs restart identity')
})

const idsOf = (models: { id: number }[]) => models.map(({ id }) => id)

type AnyModel = { query(): any; load: any; loadMissing: any }

/** Every way to use a relationship that starts without a row must refuse it, before any statement. */
async function refusedEverywhere(Owner: AnyModel, name: string, column: string, statements: string[]): Promise<void> {
  const owners = await Owner.query().get()
  assert.ok(owners.length > 0)
  const load = (query: any) => query.with(name)
  const uses: Record<string, () => unknown> = {
    with: () => Owner.query().with(name),
    'with below another query': () => Owner.query().with(name, (related: any) => related),
    load: () => Owner.load(owners, load),
    'load of one model': () => owners[0].load(load),
    loadMissing: () => Owner.loadMissing(owners, load),
    whereHas: () => Owner.query().whereHas(name),
    whereDoesntHave: () => Owner.query().whereDoesntHave(name),
    withCount: () => Owner.query().withCount(name),
    withExists: () => Owner.query().withExists(name),
    whereCount: () => Owner.query().whereCount(name, '>', 0),
  }
  // A relationship with several kinds takes no callback.
  if (name === 'parent') delete uses['with below another query']
  statements.length = 0

  const message =
    `The getter "${name}" of ${(Owner as unknown as Function).name} reads the column "${column}", ` +
    'which has no value without a row, so it cannot be used as a relationship.'
  for (const [use, run] of Object.entries(uses)) await assert.rejects(async () => run(), { message }, use)

  assert.deepEqual(statements, [])
  for (const owner of owners) assert.equal(Object.hasOwn(owner, name), false)
}

async function addTwoWritersWithThreeArticles(): Promise<void> {
  for (let n = 0; n < 2; n++) await addUser()
  for (const userId of [1, 1, 1, 2, 2, 2]) await addPost({ userId })
}

test('refuses a condition that reads a column of the row', async (t) => {
  await inCommand(app, async () => {
    await addTwoWritersWithThreeArticles()

    await refusedEverywhere(Article, 'siblings', 'id', recordStatements(t))
  })
})

test('refuses a branch that reads a column of the row', async (t) => {
  await inCommand(app, async () => {
    await addPost()

    await refusedEverywhere(Article, 'shownRemarks', 'votes', recordStatements(t))
  })
})

test('refuses a fixed value from a column of the row', async (t) => {
  await inCommand(app, async () => {
    await addPost()

    await refusedEverywhere(Article, 'articlesWithSameVotes', 'votes', recordStatements(t))
  })
})

test('refuses several kinds of parent that depend on a column of the row', async (t) => {
  await inCommand(app, async () => {
    await addComment()

    await refusedEverywhere(Remark, 'parent', 'approved', recordStatements(t))
  })
})

test('refuses a step that reads a column of a row', async () => {
  class Reader extends model('users', { id: id(), name: string() }) {
    get articles() {
      return this.hasMany(Article, 'userId')
    }

    get picked() {
      return this.articles.one((articles) => articles.orderBy(this.name === 'Taylor' ? 'votes' : 'id'))
    }

    get behind() {
      return this.articles.through((article) => (this.name === 'Taylor' ? article.remarks : article.approvedRemarks))
    }
  }

  await inCommand(app, async () => {
    for (const name of ['picked', 'behind'] as const) {
      assert.throws(() => Reader.query().with(name as any), {
        message:
          `The getter "${name}" of Reader reads the column "name", ` +
          'which has no value without a row, so it cannot be used as a relationship.',
      })
    }

    const user = await addUser()
    const refused = {
      message:
        'The callback of through of Article reads the column "id", ' +
        'which has no value without a row, so it cannot be used as a relationship.',
    }
    const reader = await Reader.findOrFail(user.id)
    await assert.rejects(reader.articles.through((article) => article.siblings).get(), refused)
    assert.throws(() => reader.articles.through((article) => article.siblings).query(), refused)
  })
})

test('gives one model the rows that fit its columns', async () => {
  await inCommand(app, async () => {
    await addTwoWritersWithThreeArticles()
    const articles = await Article.query().orderBy('id').get()

    const siblings = [[2, 3], [1, 3], [1, 2], [5, 6], [4, 6], [4, 5]]
    for (const [index, article] of articles.entries()) {
      assert.deepEqual(idsOf(await article.siblings.query().orderBy('id').get()), siblings[index])
      assert.deepEqual(idsOf(await article.siblings.get()), siblings[index])
    }

    const [first, second] = articles
    await second!.update({ votes: MOST_VOTES + 1 })
    for (const commentableId of [1, 2]) {
      for (const approved of [true, false]) await addComment({ commentableId, approved })
    }
    assert.deepEqual(idsOf(await first!.shownRemarks.get()), [1])
    assert.deepEqual(idsOf(await second!.shownRemarks.get()), [3, 4])
    assert.deepEqual(idsOf(await second!.shownRemarks.query().orderBy('id').get()), [3, 4])

    assert.deepEqual(idsOf(await first!.articlesWithSameVotes.get()), [1, 3])
    assert.deepEqual(idsOf(await second!.articlesWithSameVotes.get()), [2])
    assert.deepEqual(idsOf(await second!.articlesWithSameVotes.query().get()), [2])

    const [approved, open] = await Remark.query().orderBy('id').get()
    assert.ok((await approved!.parent.get()) instanceof Post)
    assert.ok((await open!.parent.get()) instanceof Article)
  })
})

test('takes a getter that uses a method and the class', async () => {
  await inCommand(app, async () => {
    for (let n = 0; n < 2; n++) await addPost()
    for (const commentableId of [1, 2]) {
      for (const approved of [true, false]) await addComment({ commentableId, approved })
    }
    await addComment({ approved: true, body: 'Article' })

    const articles = await Article.query().with('favorites').orderBy('id').get()

    assert.deepEqual(articles.map(({ favorites }) => idsOf(favorites.value)), [[1], [3]])
    assert.deepEqual(idsOf(await Article.query().whereHas('favorites').orderBy('id').get()), [1, 2])
  })
})

test('does not take a column for a getter', async () => {
  await inCommand(app, async () => {
    assert.throws(() => Writer.query().with('name' as any), { message: 'Writer has no relationship "name".' })
  })
})

test('loads the relationship that the query has read', async () => {
  let isNarrow = false
  class Author extends model('users', { id: id() }) {
    get posts() {
      const posts = this.hasMany(Post, 'userId')
      return isNarrow ? posts.filtered((found) => found.where('votes', '>', 0)) : posts
    }
  }
  class Couple extends model('pairs', Pair.columns) {
    get side() {
      return isNarrow
        ? this.morphTo('aType', 'aId', { post: Post, video: Video })
        : this.morphTo('bType', 'bId', { post: Post, user: User })
    }
  }

  await inCommand(app, async () => {
    await addUser()
    for (const votes of [0, 1]) await addPost({ votes })
    await Couple.create({ aType: 'post', aId: 1, bType: 'user', bId: 1, meta: { x: 1 } })
    const authors = Author.query().with('posts')
    const couples = Couple.query().with('side' as any)

    isNarrow = true

    assert.deepEqual(idsOf((await authors.firstOrFail()).posts.value), [1, 2])
    const couple: any = await couples.firstOrFail()
    assert.ok(couple.side.value instanceof User)
  })
})
