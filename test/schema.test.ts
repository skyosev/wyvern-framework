import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { db, isUniqueViolation } from '../src/database/db.ts'
import { schema } from '../src/database/schema.ts'
import type { Table } from '../src/database/schema.ts'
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

async function assertRefusesName(name: string, ...[table, define]: Parameters<typeof schema.create>): Promise<void> {
  const error = await errorOf(inCommand(app, () => schema.create(table, define)))

  assert.ok(error.message.includes(name), error.message)
  assert.match(error.message, /\b63\b/)
  assert.deepEqual(await columnsOf(table), [])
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

test('creates an index on several columns', async () => {
  await inCommand(app, async () => {
    await schema.create('post_tag', (table) => {
      table.bigint('post_id')
      table.bigint('tag_id')
      table.unique(['post_id', 'tag_id'])
    })
    await schema.create('images', (table) => {
      table.string('owner_type')
      table.bigint('owner_id')
      table.index(['owner_type', 'owner_id'])
    })
  })

  const unique = await indexesOf('post_tag')
  assert.deepEqual(Object.keys(unique), ['post_tag_post_id_tag_id_unique'])
  assert.match(unique.post_tag_post_id_tag_id_unique ?? '', /^CREATE UNIQUE INDEX .* \(post_id, tag_id\)$/)
  const plain = await indexesOf('images')
  assert.deepEqual(Object.keys(plain), ['images_owner_type_owner_id_index'])
  assert.match(plain.images_owner_type_owner_id_index ?? '', /^CREATE INDEX .* \(owner_type, owner_id\)$/)
})

test('takes a name for an index', async () => {
  await inCommand(app, () =>
    schema.create('post_tag', (table) => {
      table.bigint('post_id')
      table.bigint('tag_id')
      table.unique(['post_id', 'tag_id'], { name: 'one_tag' })
      table.index(['tag_id', 'post_id'], { name: 'posts_of_tag' })
    }),
  )

  const indexes = await indexesOf('post_tag')
  assert.deepEqual(Object.keys(indexes).sort(), ['one_tag', 'posts_of_tag'])
  assert.match(indexes.one_tag ?? '', /^CREATE UNIQUE INDEX .* \(post_id, tag_id\)$/)
  assert.match(indexes.posts_of_tag ?? '', /^CREATE INDEX .* \(tag_id, post_id\)$/)
})

test('refuses an index without columns', async () => {
  for (const kind of ['unique', 'index'] as const) {
    const create = () =>
      schema.create('things', (table) => {
        table.id()
        table[kind]([])
      })

    await assert.rejects(inCommand(app, create), { message: 'An index needs at least one column.' })

    assert.deepEqual(await columnsOf('things'), [])
  }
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

  await assertRefusesName(`posts_${column}_index`, 'posts', (table) => {
    table.text(column).index()
  })
})

test('refuses the name of an index that Postgres would cut off', async () => {
  const columns = ['a', 'b', 'c'].map((letter) => letter.repeat(20))
  const createWith = (options?: { name: string }) => (table: Table) => {
    for (const column of columns) table.bigint(column)
    table.unique(columns, options)
  }

  await assertRefusesName(`links_${columns.join('_')}_unique`, 'links', createWith())
  await inCommand(app, () => schema.create('links', createWith({ name: 'one_link' })))

  assert.deepEqual(Object.keys(await indexesOf('links')), ['one_link'])
})

test('refuses a table name that Postgres would cut off', async () => {
  // 'é' is one letter of two bytes, and Postgres counts bytes.
  for (const table of ['t'.repeat(64), 'é'.repeat(32)]) {
    await assertRefusesName(table, table, (columns) => columns.id())
  }
})

test('refuses the name of a referenced table that Postgres would cut off', async () => {
  const table = 't'.repeat(63)
  await inCommand(app, () => schema.create(table, (columns) => columns.id()))

  // Postgres would cut the longer name down to the name of this table, and reference it.
  const referenced = `${table}_other`
  await assertRefusesName(referenced, 'posts', (columns) => columns.bigint('other_id').references(referenced))
})

test('refuses a column name that Postgres would cut off', async () => {
  const column = 'c'.repeat(64)

  await assertRefusesName(column, 'posts', (table) => table.text(column))
})

test('keeps the longest names', async () => {
  const table = 't'.repeat(63)
  const column = 'c'.repeat(63)

  await inCommand(app, () => schema.create(table, (columns) => columns.text(column)))

  const names = (await columnsOf(table)).map((each) => each.column_name)
  assert.deepEqual(names, [column])
})
