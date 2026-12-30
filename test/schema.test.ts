import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { db, isUniqueViolation } from '../src/database/db.ts'
import { schema } from '../src/database/schema.ts'
import { databaseApp, inCommand, ownDatabase } from './database.ts'
import { errorOf } from './helpers.ts'

const { url, client } = await ownDatabase()
const { app } = databaseApp(url)

beforeEach(async () => {
  await client.query('drop schema public cascade; create schema public')
})

async function columnsOf(table: string) {
  const { rows } = await client.query(
    `select column_name, data_type, character_maximum_length, numeric_precision, numeric_scale, datetime_precision,
       is_nullable, is_identity, column_default
     from information_schema.columns where table_schema = 'public' and table_name = $1 order by ordinal_position`,
    [table],
  )
  return rows
}

async function indexesOf(table: string): Promise<Record<string, string>> {
  const { rows } = await client.query('select indexname, indexdef from pg_indexes where tablename = $1', [table])
  return Object.fromEntries(rows.map(({ indexname, indexdef }) => [indexname, indexdef]))
}

test('creates every type of column', async () => {
  await inCommand(app, () =>
    schema.create('things', (table) => {
      table.id()
      table.string('a')
      table.string('b', 20)
      table.text('c')
      table.integer('d')
      table.bigint('e')
      table.decimal('f', 20, 4)
      table.boolean('g')
      table.json('h')
      table.timestamp('i')
    }),
  )

  const columns = await columnsOf('things')
  const types = columns.map((column) => [column.column_name, column.data_type])
  assert.deepEqual(types, [
    ['id', 'bigint'],
    ['a', 'character varying'],
    ['b', 'character varying'],
    ['c', 'text'],
    ['d', 'integer'],
    ['e', 'bigint'],
    ['f', 'numeric'],
    ['g', 'boolean'],
    ['h', 'jsonb'],
    ['i', 'timestamp with time zone'],
  ])
  const column = Object.fromEntries(columns.map((each) => [each.column_name, each]))
  assert.equal(column.id.is_identity, 'YES')
  assert.equal(column.a.character_maximum_length, 255)
  assert.equal(column.b.character_maximum_length, 20)
  assert.deepEqual([column.f.numeric_precision, column.f.numeric_scale], [20, 4])
  assert.equal(column.i.datetime_precision, 3)
  assert.ok(columns.every((each) => each.is_nullable === 'NO'))
  assert.match((await indexesOf('things')).things_pkey ?? '', /UNIQUE INDEX .* \(id\)$/)
  await client.query("insert into things values (7, '', '', '', 0, 0, 0, true, '{}', now())")
})

test('applies the modifiers', async () => {
  await inCommand(app, () =>
    schema.create('things', (table) => {
      table.text('note').nullable()
      table.integer('count').default(0)
      table.string('word').default("it's")
      table.boolean('is_done').default(false)
    }),
  )

  await client.query('insert into things default values')

  const { rows } = await client.query('select * from things')
  assert.deepEqual(rows, [{ note: null, count: 0, word: "it's", is_done: false }])
})

test('creates created_at and updated_at', async () => {
  await inCommand(app, () => schema.create('things', (table) => table.timestamps()))

  const columns = await columnsOf('things')
  assert.deepEqual(
    columns.map((column) => [column.column_name, column.is_nullable, column.datetime_precision]),
    [
      ['created_at', 'NO', 3],
      ['updated_at', 'NO', 3],
    ],
  )
  await client.query('insert into things default values')
  const { rows } = await client.query(`
    select bool_and(abs(extract(epoch from now() - time)) < 60) as is_current
    from things, unnest(array[created_at, updated_at]) as time
  `)
  assert.equal(rows[0].is_current, true)
})

test('names an index as Laravel does', async () => {
  await inCommand(app, () =>
    schema.create('posts', (table) => {
      table.string('title').unique()
      table.bigint('user_id').index()
    }),
  )

  const indexes = await indexesOf('posts')
  assert.deepEqual(Object.keys(indexes).sort(), ['posts_title_unique', 'posts_user_id_index'])
  assert.match(indexes.posts_title_unique ?? '', /^CREATE UNIQUE INDEX .* \(title\)$/)
  assert.match(indexes.posts_user_id_index ?? '', /^CREATE INDEX .* \(user_id\)$/)

  const insert = () => db.sql`insert into posts values ('a', 1)`
  const error = await errorOf(
    inCommand(app, async () => {
      await insert()
      await insert()
    }),
  )
  assert.ok(isUniqueViolation(error, 'posts_title_unique'), error.message)
})

test('adds a foreign key', async () => {
  await inCommand(app, async () => {
    await schema.create('users', (table) => table.id())
    await schema.create('posts', (table) => table.bigint('user_id').references('users', { onDelete: 'cascade' }))
    await schema.create('teams', (table) => table.bigint('owner_id').references('users'))
  })
  await client.query('insert into users values (1), (2)')
  await client.query('insert into posts values (1)')
  await client.query('insert into teams values (2)')

  await client.query('delete from users where id = 1')
  const error = await errorOf(client.query('delete from users where id = 2'))

  assert.equal((await client.query('select * from posts')).rowCount, 0)
  assert.equal(error.code, '23503')
})

test('refuses a name that Postgres would cut off', async () => {
  const column = 'c'.repeat(64 - 'posts__index'.length)

  const error = await errorOf(
    inCommand(app, () =>
      schema.create('posts', (table) => {
        table.text(column).index()
      }),
    ),
  )

  assert.ok(error.message.includes(`posts_${column}_index`), error.message)
  assert.match(error.message, /\b63\b/)
  assert.deepEqual(await columnsOf('posts'), [])
})

test('refuses a table name that Postgres would cut off', async () => {
  // 'é' is one letter of two bytes, and Postgres counts bytes.
  for (const table of ['t'.repeat(64), 'é'.repeat(32)]) {
    const error = await errorOf(inCommand(app, () => schema.create(table, (columns) => columns.id())))

    assert.ok(error.message.includes(table), error.message)
    assert.match(error.message, /\b63\b/)
    assert.deepEqual(await columnsOf(table), [])
  }
})

test('refuses the name of a referenced table that Postgres would cut off', async () => {
  const table = 't'.repeat(63)
  await inCommand(app, () => schema.create(table, (columns) => columns.id()))

  // Postgres would cut the longer name down to the name of this table, and reference it.
  const referenced = `${table}_other`
  const error = await errorOf(
    inCommand(app, () => schema.create('posts', (columns) => columns.bigint('other_id').references(referenced))),
  )

  assert.ok(error.message.includes(referenced), error.message)
  assert.match(error.message, /\b63\b/)
  assert.deepEqual(await columnsOf('posts'), [])
})

test('refuses a column name that Postgres would cut off', async () => {
  const column = 'c'.repeat(64)

  const error = await errorOf(inCommand(app, () => schema.create('posts', (table) => table.text(column))))

  assert.ok(error.message.includes(column), error.message)
  assert.match(error.message, /\b63\b/)
  assert.deepEqual(await columnsOf('posts'), [])
})

test('keeps the longest names', async () => {
  const table = 't'.repeat(63)
  const column = 'c'.repeat(63)

  await inCommand(app, () => schema.create(table, (columns) => columns.text(column)))

  const names = (await columnsOf(table)).map((each) => each.column_name)
  assert.deepEqual(names, [column])
})
