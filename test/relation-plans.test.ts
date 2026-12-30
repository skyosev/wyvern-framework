import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { id, integer, model, timestamp } from '../src/index.ts'
import { databaseApp, inCommand, ownDatabase, watchStatements } from './database.ts'

const AUTHORS = 2_000
const AUTHORS_WITH_ARTICLES = 1_000
const ARTICLES = 500_000

class Note extends model('notes', { id: id(), articleId: integer() }) {}
class Article extends model('articles', { id: id(), authorId: integer(), createdAt: timestamp() }) {
  get notes() {
    return this.hasMany(Note, 'articleId')
  }

  get latestNote() {
    return this.notes.one((notes) => notes.latest('id'))
  }
}
class Author extends model('authors', { id: id() }) {
  get articles() {
    return this.hasMany(Article, 'authorId')
  }

  get oldArticles() {
    return this.articles.filtered((articles) => articles.where('createdAt', '<', new Date()))
  }

  get firstArticle() {
    return this.hasOne(Article, 'authorId')
  }

  get lastArticle() {
    return this.articles.one((articles) => articles.latest('id'))
  }

  get latestArticle() {
    return this.articles.one((articles) => articles.latest())
  }

  get articleNotes() {
    return this.articles.through((article) => article.notes)
  }

  get latestNotes() {
    return this.articles.through((article) => article.latestNote)
  }
}

const { url, client } = await ownDatabase()
// A statement that Postgres runs badly then fails, and does not hold up the tests.
const { app } = databaseApp(`${url}?options=-c%20statement_timeout%3D5000`)
await client.query(`
  create table authors (id bigint primary key);
  create table articles (id bigint primary key, author_id bigint not null, created_at timestamptz(3) not null);
  create table notes (id bigint primary key, article_id bigint not null);
  insert into authors select n from generate_series(1, ${AUTHORS}) as n;
  -- 7919 is a prime, so each minute comes once, and in another order than the ids.
  insert into articles
    select n, 1 + n % ${AUTHORS_WITH_ARTICLES},
      timestamptz '2026-01-01' + (n::bigint * 7919 % ${ARTICLES}) * interval '1 minute'
    from generate_series(1, ${ARTICLES}) as n;
  insert into notes select n, n from generate_series(1, ${ARTICLES}) as n;
  create index notes_article_id_index on notes (article_id);
  create index articles_author_id_index on articles (author_id);
  create index articles_created_at_index on articles (created_at);
  analyze;
`)

/** The plan of the last statement that `run` sends. */
async function planOf(t: TestContext, run: () => Promise<unknown>, explain = 'explain'): Promise<string> {
  let last: { text: string; values: unknown[] | undefined } | undefined
  const watch = watchStatements(t, (text, values) => (last = { text, values }))
  await run()
  watch.restore()

  assert.ok(last)
  const { rows } = await client.query(`${explain} ${last.text}`, last.values)
  return rows.map((row) => row['QUERY PLAN']).join('\n')
}

function assertUsesOnlyTheKey(plan: string): void {
  assert.match(plan, /articles_author_id_index/)
  assert.doesNotMatch(plan, /articles_pkey|articles_created_at_index/)
}

test('does not walk the index of an order for owners without rows', async (t) => {
  await inCommand(app, async () => {
    const withoutArticles = () => Author.query().where('id', '>', 1_900)
    const author = await Author.findOrFail(AUTHORS)
    const reads = [
      () => withoutArticles().with('articles', (articles) => articles.limit(3)).get(),
      () => withoutArticles().with('articles', (articles) => articles.latest('id').limit(3)).get(),
      () => withoutArticles().with('articles', (articles) => articles.latest().limit(3)).get(),
      () => author.articles.query().latest().limit(3).get(),
      () => author.articles.query().latest().first(),
      () => author.articles.query().first(),
      () => withoutArticles().with('articleNotes', (notes) => notes.latest('id').limit(3)).get(),
      () => author.articleNotes.query().latest('id').first(),
    ]

    for (const read of reads) assertUsesOnlyTheKey(await planOf(t, read))
  })
})

test('uses an index on the key and the order', async (t) => {
  await client.query('create index articles_author_id_created_at_index on articles (author_id, created_at)')
  t.after(() => client.query('drop index articles_author_id_created_at_index'))

  await inCommand(app, async () => {
    const author = await Author.findOrFail(1)

    const reads = [() => author.articles.query().latest().limit(3).get(), () => author.latestArticle.get()]

    for (const read of reads) {
      const plan = await planOf(t, read)
      assert.match(plan, /articles_author_id_created_at_index/)
      // Only rows with the same time still need an order, by their id.
      assert.match(plan, /Presorted Key: \S*author_id, \S*created_at/)
    }
  })
})

test('picks without walking the index of the order', async (t) => {
  await inCommand(app, async () => {
    const withoutArticles = () => Author.query().where('id', '>', 1_900)
    const reads = [
      () => withoutArticles().with('firstArticle').get(),
      () => withoutArticles().with('lastArticle').get(),
      () => withoutArticles().with('latestArticle').get(),
      () => withoutArticles().whereHas('firstArticle', (article) => article.where('id', '>', 0)).get(),
      () => withoutArticles().whereHas('lastArticle', (article) => article.where('id', '>', 0)).get(),
      () => withoutArticles().whereHas('latestArticle', (article) => article.where('id', '>', 0)).get(),
    ]

    for (const read of reads) assertUsesOnlyTheKey(await planOf(t, read))
  })
})

test('reads one row of a hasOne', async (t) => {
  const busy = AUTHORS + 1
  t.after(() => client.query(`delete from articles where author_id = ${busy}; delete from authors where id = ${busy}`))
  await client.query(`
    insert into authors values (${busy});
    insert into articles select ${ARTICLES} + n, ${busy}, now() from generate_series(1, 1000) as n;
  `)

  await inCommand(app, async () => {
    const read = () => Author.query().where('id', busy).with('firstArticle').get()

    const plan = await planOf(t, read, 'explain (analyze)')

    assert.match(plan.split('\n')[0]!, /actual time=\S+ rows=1(\.0+)? loops=1/)
  })
})

test('joins the table of a filter without a pick', async (t) => {
  await inCommand(app, async () => {
    const reads = [
      () => Author.query().whereHas('articles', (articles) => articles.where('id', '>', 0)).get(),
      () => Author.query().whereHas('oldArticles').get(),
      () => Author.query().whereHas('firstArticle').get(),
      () => Author.query().whereHas('latestArticle').get(),
    ]

    for (const read of reads) assert.doesNotMatch(await planOf(t, read), /SubPlan/)
  })
})

test('filters through a relationship without comparing every pair', async () => {
  await inCommand(app, async () => {
    assert.equal(await Author.query().whereHas('articleNotes').count(), AUTHORS_WITH_ARTICLES)
    assert.equal(await Author.query().where('id', '<=', 100).whereHas('latestNotes').count(), 100)
  })
})
