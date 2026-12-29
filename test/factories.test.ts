import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { factory } from '../src/index.ts'
import { createTables, databaseApp, inCommand, ownDatabase } from './database.ts'
import { Post } from './types/post.ts'
import { User } from './types/user.ts'

const { url, client } = await ownDatabase()
const { app } = databaseApp(url)
await inCommand(app, createTables)

beforeEach(async () => {
  await client.query('truncate users, posts restart identity')
})

const newUserFactory = () => factory(User, (n) => ({ name: `User ${n}`, email: `user${n}@example.com` }))

test('creates a model with default values', async () => {
  const UserFactory = newUserFactory()

  await inCommand(app, async () => {
    const first = await UserFactory.create()
    const second = await UserFactory.create()

    assert.ok(first instanceof User)
    assert.deepEqual([first.name, first.email], ['User 1', 'user1@example.com'])
    assert.deepEqual([second.name, second.email], ['User 2', 'user2@example.com'])
    assert.equal(await User.query().count(), 2)
  })
})

test('replaces a default value', async () => {
  const UserFactory = newUserFactory()

  await inCommand(app, async () => {
    const taylor = await UserFactory.create({ name: 'Taylor' })
    const withDefaultName = await UserFactory.create({ name: undefined })

    assert.deepEqual([taylor.name, taylor.email], ['Taylor', 'user1@example.com'])
    assert.equal(withDefaultName.name, 'User 2')
  })
})

test('creates several', async () => {
  const UserFactory = newUserFactory()

  await inCommand(app, async () => {
    const users = await UserFactory.createMany(3)
    const namesakes = await UserFactory.createMany(2, { name: 'A' })

    assert.deepEqual(users.map(({ id, email }) => [id, email]), [
      [1, 'user1@example.com'],
      [2, 'user2@example.com'],
      [3, 'user3@example.com'],
    ])
    assert.deepEqual(namesakes.map(({ name }) => name), ['A', 'A'])
    assert.deepEqual(await UserFactory.createMany(0), [])
    assert.equal(await User.query().count(), 5)
  })
})

test('creates the parent that a column names', async () => {
  const UserFactory = newUserFactory()
  const PostFactory = factory(Post, (n) => ({ userId: UserFactory, title: `Post ${n}`, body: 'Text' }))

  await inCommand(app, async () => {
    const posts = await PostFactory.createMany(2)
    const users = await User.query().orderBy('id').get()
    assert.equal(users.length, 2)
    assert.deepEqual(posts.map(({ userId }) => userId), users.map(({ id }) => id))

    const third = await PostFactory.create({ userId: 1 })
    assert.equal(third.userId, 1)
    assert.equal(await User.query().count(), 2)
  })
})
