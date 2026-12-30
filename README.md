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

## Relationships

A relationship is a getter. `with` loads it, `.value` reads it, and `.get()` always runs a query. The examples below use these models:

```ts
class User extends model('users', { id: id(), name: string(), email: string() }) {
  get posts() { return this.hasMany(Post, 'userId') }
  get publishedPosts() { return this.posts.filtered((posts) => posts.where('publishedAt', '!=', null)) }
  get latestPost() { return this.posts.one((posts) => posts.latest('publishedAt')) }
  get postComments() { return this.posts.through((post) => post.comments) }
}

class Post extends model('posts', {
  id: id(),
  userId: integer(),
  title: string(),
  body: string(),
  votes: integer().default(),
  publishedAt: timestamp().nullable(),
}) {
  get user() { return this.belongsTo(User, 'userId') }
  get comments() { return this.hasMany(Comment, 'commentableId', { where: { commentableType: 'post' } }) }
}

class Video extends model('videos', { id: id(), name: string() }) {}

class Comment extends model('comments', {
  id: id(),
  userId: integer(),
  body: string(),
  approved: boolean().default(),
  commentableType: string<'post' | 'video'>(),
  commentableId: integer(),
  createdAt: timestamp().default(),
}) {
  get user() { return this.belongsTo(User, 'userId') }
  get commentable() { return this.morphTo('commentableType', 'commentableId', { post: Post, video: Video }) }
}
```

Models have methods, so a column cannot be called `constructor`, `update`, `delete`, `load`, `loadMissing`, `only`, `toJSON`, `belongsTo`, `hasOne`, `hasMany`, `belongsToMany` or `morphTo`.

A getter must be the same for every row. `with`, `load`, `through`, the filters and the counts read it once for all rows, without a row, so a getter that reads a column of its row, such as `this.id`, throws there. On one model, its `get()` and `query()` still work. Put a condition that depends on the row into `query()`, such as `post.comments.query().where('id', '!=', post.id)`. Put a value that is the same for all rows into the callback of `with`.

### Load

```ts
const post = await Post.query()
  .with('user')
  .with('comments', (comments) => comments.where('approved', true).latest().limit(10).with('user'))
  .findOrFail(id)

post.comments.value[0]?.user.value.name
```

- `limit` counts for each post, and not for all posts together.
- A callback must return the query that it gets. This query only says what to load, so it cannot run by itself: `comments.get()` in the callback fails.
- When the key of a `belongsTo` cannot be `null`, its callback only loads: a condition could leave out a user that the type promises. Use `filtered` there.

`load` loads into models that you already have, and throws for a relationship that is loaded. `loadMissing` skips what is loaded, at each level:

```ts
const author = await post.user.value.load((user) => user.with('latestPost'))
const all = await Post.loadMissing(posts, (post) => post.with('comments', (comments) => comments.with('user')))
```

### Start a query, or create

```ts
await user.posts.query().where('publishedAt', null).paginate()
await request.model(user.posts.query()) // 404 for a post of another user
await user.posts.create({ title: 'Hello', body: 'My first post.' }) // sets userId
```

### Keys and fixed values

```ts
class Letter extends model('letters', { id: id(), authorEmail: string() }) {
  get author() { return this.belongsTo(User, 'authorEmail', { relatedKey: 'email' }) }
}

// User
get letters() { return this.hasMany(Letter, 'authorEmail', { ownKey: 'email' }) }
```

- `where`, as in `comments` of `Post`, reads only rows with these values, and `create` writes them.
- The column in `relatedKey` of a `belongsTo` must be unique. Wyvern does not check this.
- Give the two columns of a relationship the same type in the database. With `text` on one side and `uuid` on the other, `with` works, but `whereHas` and the counts fail.

### Derive one relationship from another

- `filtered` takes conditions, `one` takes an order, and `through` takes the next relationship. Each works on the rows that the one before it gives. They only read.
- `one` never picks a row with `null` in a column of its order. A user with only drafts has no `latestPost`.
- A filter such as `whereHas('latestPost', ...)` needs an index on the foreign key, and is fastest with one on the key and the order, here `(user_id, published_at)`: 7 ms in place of 0.14 s for 500,000 posts. The same index helps `with` when it has a `limit`, and `user.posts.query()` with `limit`, `first` or `paginate`.
- When several rows match a `hasOne`, it is the one with the lowest `id`. This also holds in filters: a condition in `whereHas` looks only at that row.
- A `hasOne` needs an index on its foreign key too. `.references(...)` in a migration creates none, so add `.index()`.

### Count and filter

```ts
const users = await User.query()
  .withCount('posts')
  .withMax('posts', 'publishedAt')
  .orderBy('postsCount', 'desc')
  .paginate()
users.data[0]?.postsCount

await User.query().whereHas('posts', (posts) => posts.where('votes', '>', 10)).get()
await User.query().whereDoesntHave('posts').get()
await User.query().whereCount('posts', '>=', 3).get()
```

| Method | Property | Without related rows |
|---|---|---|
| `withCount('posts')` | `postsCount` | 0 |
| `withExists('posts')` | `postsExists` | `false` |
| `withSum('posts', 'votes')` | `postsSumVotes` | 0 |
| `withAvg('posts', 'votes')` | `postsAvgVotes` | `null` |
| `withMin`, `withMax('posts', 'publishedAt')` | `postsMaxPublishedAt` | `null` |

- The property is a part of the model and of its JSON.
- The sum and the average of a `decimal` column are text, so that no digit is lost.
- `withMin` and `withMax` fail on a `string()` column that is a `uuid` in the database, because Postgres has no `min` and `max` for it.
- In an order by such a property, `null` comes last in both directions.
- `load` counts again. `loadMissing` keeps a count that is there.

### Many-to-many

Declare the join table once, and use it from both sides:

```ts
export const roleUser = joinTable('role_user', {
  userId: integer(),
  roleId: integer(),
  level: string<'owner' | 'member'>(),
  createdAt: timestamp().default(),
})
export const postTag = joinTable('post_tag', { postId: integer(), tagId: integer() })

class Role extends model('roles', { id: id(), name: string() }) {
  get users() { return this.belongsToMany(User, roleUser, 'roleId', 'userId') }
}
class Tag extends model('tags', { id: id(), name: string() }) {}

// User
get roles() { return this.belongsToMany(Role, roleUser, 'userId', 'roleId') }
get ownedRoles() { return this.belongsToMany(Role, roleUser, 'userId', 'roleId', { where: { level: 'owner' } }) }
// Post
get tags() { return this.belongsToMany(Tag, postTag, 'postId', 'tagId') }
```

A loaded role has its join row in `role.join`, such as `role.join.level`. In a query, its columns start with `join.`:

```ts
await User.query().with('roles', (roles) => roles.where('join.level', 'owner').latest('join.createdAt')).get()
```

| Method | What it does | Returns |
|---|---|---|
| `attach` | Adds links. Fails when one exists | nothing |
| `attachMissing` | Adds the missing links, and writes the given columns to the others | `Changes` |
| `detach` | Removes links | how many |
| `sync` | Like `attachMissing`, and removes all other links | `Changes` |
| `toggle` | Removes the links that exist, and adds the others | `Changes` |
| `updateJoin(role, values)` | Changes one join row | `false` without a link |
| `create(values, join?)` | Creates a role and its link | the role |

```ts
await user.roles.sync([{ roleId: 1, level: 'owner' }, { roleId: 2, level: 'member' }])
await post.tags.sync([1, 2]) // ids are enough when the join table has no other required column
```

- `Changes` is `{ attached, detached, updated }`, with the ids. `updated` lists only links that got values, so it is empty for ids alone.
- Writes through `ownedRoles` touch only `owner` links. When role 3 is linked as `member`, `user.ownedRoles.sync([3])` fails with a unique violation. `user.roles.updateJoin(3, { level: 'owner' })` changes that link.

**The join table needs a unique index over what makes one link:** `table.unique(['user_id', 'role_id'])` in its migration. `attach` notices an existing link only by this index: without it, a second `attach` links the pair twice. `attachMissing`, `sync` and `toggle` look for the link first, but two calls at once can still link a pair twice. A type column belongs in the index too, but `level` does not: a user has a role once.

`sync` and `toggle` for one owner run one after another. `attach`, `attachMissing`, your own SQL and calls from the other side do not wait for them, so a role that is attached during a `sync` can stay. Calls that do not wait, such as two from both sides at once, can end with a deadlock error for one of them, which then changes nothing. The order of `sync` and `toggle` needs the isolation level Read Committed, which is the default.

### Several kinds of parent

A comment can belong to a post or to a video. One column holds the kind, and one the id. `morphTo` in `commentable` takes both, and the model of each kind. In the other direction, `comments` of `Post` gives the kind in `where`.

```ts
const comments = await Comment.query().with('commentable', { post: (posts) => posts.with('user') }).get()
for (const comment of comments) {
  if (comment.commentableType === 'post') comment.commentable.value?.user.value.name
}

await Comment.query().whereHas('commentable', { post: (posts) => posts.where('title', 'Hello') }).get()
```

- The value is `null` when the parent is gone.
- The type column holds the names from the object, such as `post`. Any other name throws when the parent is read, also a class name such as `App\Models\Post` from a Laravel database.
- While `commentable` is loaded, `update` cannot change `commentableType`. Read the comment again without it.
- A `load` of `commentable` throws when an `update` changes `commentableType` at the same time.
- The counts such as `withCount`, `whereCount`, `through` and `query()` do not take such a relationship.
- `whereDoesntHave` finds everything that `whereHas` leaves out. With `{ post: ... }`, these are also the comments on videos.
- Give the two columns an index: `table.index(['commentable_type', 'commentable_id'])`.
- For tags that posts and videos share, use `belongsToMany` with `where: { taggableType: 'post' }`. The unique index then covers the tag, the type and the id.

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
