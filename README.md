# Wyvern

A [Laravel](https://laravel.com)-inspired web framework for TypeScript that runs on Node.js without a build step.

> **Status: experimental, version 0.1.0.** Routes, models, migrations and database tests work. Validation, sessions, CSRF protection and pages do not exist yet. Work began in December 2026 and is active. Any commit can change the API, and the package is not on npm. Do not run it in production.

Node.js runs the `.ts` files of your application directly. Wyvern gives each request, command and test a scope. The scope knows the database connection, the time limit and the transaction, when you opened one. Models and queries find it by themselves, so you never pass a connection or a transaction from function to function.

## A small application

This `main.ts` holds all the code of an API that lists, shows and stores posts:

```ts
import { createApp, id, model, run, schema, string, timestamp } from 'wyvern-framework'

class Post extends model('posts', {
  id: id(),
  title: string(),
  createdAt: timestamp().default(),
  updatedAt: timestamp().default(),
}) {}

const app = createApp({
  config: { trustedProxies: [], trustedHosts: [] },
  migrations: [
    {
      name: '0001_create_posts_table',
      run: () =>
        schema.create('posts', (table) => {
          table.id()
          table.string('title')
          table.timestamps()
        }),
    },
  ],
  routes: {
    web(route) {
      route.get('/', () => new Response('Hello'))
    },
    // Every path here starts with /api.
    api(route) {
      route.get('/posts', async () => Response.json(await Post.query().latest().paginate(10)))
      route.get('/posts/:post', async (request) => Response.json(await request.model(Post)))
      route.post('/posts', async (request) => {
        const { title } = await request.input()
        if (typeof title !== 'string') return new Response('title must be text', { status: 422 })
        return Response.json(await Post.create({ title }), { status: 201 })
      })
    },
  },
})

await run(app)
```

- `request.model(Post)` reads the post with the id in `:post`, and answers 404 when there is none.
- `request.input()` gives the fields of a JSON or form body, or of the query string for a GET request.
- `.default()` marks a column that `create` may leave out. Wyvern fills `createdAt` and `updatedAt`, and `update` changes `updatedAt`.
- The migration makes the table, and the model describes it. Nothing checks yet that the two match.
- With an empty `trustedHosts`, a production server answers only the host of `APP_URL` and its subdomains.

## Run it

You need Node.js 26 or later, and Docker for the Postgres database.

1. Build the framework once, because npm does not have it yet. Then start Postgres on port 55432 and create a database:

   ```sh
   git clone https://github.com/skyosev/wyvern-framework.git
   cd wyvern-framework
   npm install
   npm run build
   docker compose up -d --wait
   docker compose exec postgres createdb -U postgres blog
   cd ..
   ```

2. Make the application beside it, and save the code above as `blog/main.ts`:

   ```sh
   mkdir blog
   cd blog
   npm init -y
   npm pkg set type=module
   npm install ../wyvern-framework
   echo 'APP_ENV=local' > .env
   echo 'DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/blog' >> .env
   ```

3. Create the key and the table, and start the server on <http://localhost:8000>:

   ```sh
   node main.ts key:generate
   node main.ts migrate
   node main.ts
   ```

4. In another terminal, store a post:

   ```sh
   curl localhost:8000/api/posts -H 'content-type: application/json' -d '{"title":"Hello"}'
   ```

   ```json
   {"id":1,"title":"Hello","createdAt":"2026-12-30T09:00:00.000Z","updatedAt":"2026-12-30T09:00:00.000Z"}
   ```

This Postgres is for development only: it keeps its data in memory, and loses it when the container stops. `docker compose down` in `wyvern-framework` stops it.

For an application with folders, relationships, factories and tests, copy the [starter](https://github.com/skyosev/wyvern).

## Why Wyvern

- **What you write is what runs.** There is no compiled output of your application, no decorators and no generated code.
- **Transactions need no plumbing.** Every query inside the callback joins the transaction, also in the functions that it calls. A transaction inside another one becomes a savepoint. With the models of the [starter](https://github.com/skyosev/wyvern), where a `Post` belongs to a `User`:

  ```ts
  await db.transaction(async () => {
    const user = await User.create({ name: 'Ada', email: 'ada@example.com' })
    await Post.create({ userId: user.id, title: 'Hello', body: 'My first post.' })
  })
  ```

- **The types know what you loaded.** A relationship is a getter on the model, and `with` loads it. After `Post.query().with('user')`, `post.user.value` is a `User`. Without `with('user')`, the compiler refuses `.value`.
- **Tests use a real database.** Each test file gets its own copy of a migrated Postgres database, and each test is rolled back. Once a test file has called `createTest`, no application reaches its own database by accident. A test that needs it says so: `createTest(app, { usesRealDatabase: true })`. Such a test gets no copy, and nothing is rolled back.
- **Every route has a time limit.** The default is 30 seconds. When it is over, the visitor gets a 503, Postgres is told to cancel the running query, and later queries of that request fail.

### When to use something else

- You need a complete framework now: use [AdonisJS](https://adonisjs.com). It is mature, and it is also close to Laravel.
- You need only a router: use [Hono](https://hono.dev). Wyvern itself uses the router and the Node.js server of Hono.
- You use another database than Postgres, or another runtime than Node.js. Wyvern supports neither.

## Commands

| Command | What it does |
|---|---|
| `node main.ts` or `node main.ts serve` | Starts the server |
| `node main.ts route:list` | Lists the routes |
| `node main.ts key:generate` | Writes `APP_KEY` to `.env` |
| `node main.ts migrate` | Runs the migrations that have not run yet |
| `node main.ts db:seed` | Runs the seeder in one transaction |
| `node main.ts test` | Prepares the test databases and runs `tests/**/*.test.ts` |

## What is missing

The next part of the work is validation, cookies, sessions, CSRF protection and pages with [Inertia](https://inertiajs.com). File uploads, queues, mail and caching do not exist either. The schema builder creates tables, but does not change them yet. For that, write SQL with `db.sql`.

## Work on the framework

`npm test` needs the Postgres of `docker compose up -d --wait`. `npm run types:check` checks the types. `npm run test:acceptance` also needs the [starter](https://github.com/skyosev/wyvern), cloned to `../wyvern` and installed.

## License

[MIT](LICENSE). Wyvern is an independent project and has no connection to Laravel Holdings Inc.
