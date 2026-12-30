import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { id, integer, model, timestamp } from '../src/index.ts'
import { databaseApp, inCommand, ownDatabase, watchStatements } from './database.ts'

const AUTHORS = 2_000
const AUTHORS_WITH_ARTICLES = 1_000
const ARTICLES = 500_000

class Article extends model('articles', { id: id(), authorId: integer(), createdAt: timestamp() }) {}
class Author extends model('authors', { id: id() }) {
  get articles() {
    return this.hasMany(Article, 'authorId')
  }
}

const { url, client } = await ownDatabase()
// A statement that Postgres runs badly then fails, and does not hold up the tests.
const { app } = databaseApp(`${url}?options=-c%20statement_timeout%3D5000`)
await client.query(`
  create table authors (id bigint primary key);
  create table articles (id bigint primary key, author_id bigint not null, created_at timestamptz(3) not null);
  insert into authors select n from generate_series(1, ${AUTHORS}) as n;
  -- 7919 is a prime, so each minute comes once, and in another order than the ids.
  insert into articles
    select n, 1 + n % ${AUTHORS_WITH_ARTICLES},
      timestamptz '2026-01-01' + (n::bigint * 7919 % ${ARTICLES}) * interval '1 minute'
    from generate_series(1, ${ARTICLES}) as n;
  create index articles_author_id_index on articles (author_id);
  create index articles_created_at_index on articles (created_at);
  analyze;
`)

/** The plan of the last statement that `run` sends. */
async function planOf(t: TestContext, run: () => Promise<unknown>): Promise<string> {
  let last: { text: string; values: unknown[] | undefined } | undefined
  const watch = watchStatements(t, (text, values) => (last = { text, values }))
  await run()
  watch.restore()

  assert.ok(last)
  const { rows } = await client.query(`explain ${last.text}`, last.values)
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
    ]

    for (const read of reads) assertUsesOnlyTheKey(await planOf(t, read))
  })
})

test('uses an index on the key and the order', async (t) => {
  await client.query('create index articles_author_id_created_at_index on articles (author_id, created_at)')
  t.after(() => client.query('drop index articles_author_id_created_at_index'))

  await inCommand(app, async () => {
    const author = await Author.findOrFail(1)

    const plan = await planOf(t, () => author.articles.query().latest().limit(3).get())

    assert.match(plan, /articles_author_id_created_at_index/)
    // Only rows with the same time still need an order, by their id.
    assert.match(plan, /Presorted Key: \S*author_id, \S*created_at/)
  })
})
