import { setTimeout as wait } from 'node:timers/promises'
import { createApp, db, run, schema } from '../../src/index.ts'

const app = createApp({
  config: { trustedProxies: [], trustedHosts: [] },
  routes: { web: () => {}, api: () => {} },
  migrations: [
    {
      name: 'create_users',
      run: () =>
        schema.create('users', (table) => {
          table.id()
          table.string('name')
        }),
    },
    {
      name: 'create_posts',
      run: () =>
        schema.create('posts', (table) => {
          table.id()
          table.bigint('user_id').references('users')
          table.string('title').unique()
          table.text('body')
        }),
    },
    {
      name: 'index_posts',
      transaction: false,
      run: async () => {
        // Holds the lock long enough for a second process to ask for it before the index is built.
        await wait(300)
        await db.sql`drop index concurrently if exists posts_body`
        await db.sql`create index concurrently posts_body on posts (body)`
      },
    },
  ],
})

await run(app)
