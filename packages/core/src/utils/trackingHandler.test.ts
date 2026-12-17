import test from 'node:test'
import assert from 'node:assert/strict'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { addTrackingFields } = require('./trackingHandler')

type Hooks = {
  resolveInput: (args: unknown) => Promise<Record<string, unknown>>
  afterOperation: (args: unknown) => Promise<void>
}

const makeList = (hooks: Record<string, unknown> = {}) =>
  addTrackingFields({ fields: {}, hooks }).hooks as Hooks

const userSession = { itemId: '7', listKey: 'User', data: { role: 'editor' } }

const resolve = (
  operation: 'create' | 'update',
  resolvedData: Record<string, unknown>,
  session?: unknown,
  item?: Record<string, unknown>
) =>
  makeList().resolveInput({
    operation,
    resolvedData,
    item,
    inputData: {},
    listKey: 'Post',
    context: { session },
  })

const existingItem = { id: 3, createdAt: new Date(0), updatedById: 9 }

test('anonymous create drops a client supplied createdBy', async () => {
  const data = await resolve('create', {
    title: 'x',
    createdBy: { connect: { id: '1' } },
    updatedBy: { connect: { id: '1' } },
  })

  assert.equal('createdBy' in data, false)
  assert.equal('updatedBy' in data, false)
  assert.equal(data.title, 'x')
})

test('logged-in create sets createdBy to the session user', async () => {
  const data = await resolve(
    'create',
    { createdBy: { connect: { id: '1' } } },
    userSession
  )

  assert.deepEqual(data.createdBy, { connect: { id: 7 } })
})

test('logged-in update sets updatedBy to the session user', async () => {
  const data = await resolve(
    'update',
    { updatedBy: { connect: { id: '1' } } },
    userSession,
    existingItem
  )

  assert.deepEqual(data.updatedBy, { connect: { id: 7 } })
})

test('anonymous update leaves createdBy and updatedBy unchanged', async () => {
  const data = await resolve(
    'update',
    {
      createdBy: { connect: { id: '1' } },
      updatedBy: { disconnect: true },
    },
    undefined,
    existingItem
  )

  assert.equal('createdBy' in data, false)
  assert.equal('updatedBy' in data, false)
})

test('the list own resolveInput still runs before the tracking hook', async () => {
  const hooks = makeList({
    resolveInput: async ({
      resolvedData,
    }: {
      resolvedData: Record<string, unknown>
    }) => ({ ...resolvedData, slug: 'from-list' }),
  })

  const data = await hooks.resolveInput({
    operation: 'create',
    resolvedData: { createdBy: { connect: { id: '1' } } },
    item: undefined,
    inputData: {},
    listKey: 'Post',
    context: { session: undefined },
  })

  assert.equal(data.slug, 'from-list')
  assert.equal('createdBy' in data, false)
})

const captureLogs = (t: test.TestContext) => {
  const calls = t.mock.method(console, 'log', () => undefined)
  return () =>
    calls.mock.calls
      .map((c) => c.arguments.join(' '))
      .filter((l) => l.includes('[write-audit]'))
      .map((l) => JSON.parse(l))
}

const after = (hooks: Hooks, args: Record<string, unknown>) =>
  hooks.afterOperation({
    listKey: 'Download',
    inputData: {},
    ...args,
  })

test('a logged-in create logs one write-audit line with the stored filename', async (t) => {
  const logs = captureLogs(t)

  await after(makeList(), {
    operation: 'create',
    item: { id: 42 },
    originalItem: undefined,
    resolvedData: {
      name: 'tv-schedule',
      file: { filename: 'documents/schedule-abc.csv', filesize: 120 },
      createdBy: { connect: { id: 7 } },
    },
    context: { session: userSession },
  })

  const entries = logs()
  assert.equal(entries.length, 1)
  assert.deepEqual(entries[0], {
    severity: 'INFO',
    message: '[write-audit]',
    type: 'write-audit',
    listKey: 'Download',
    operation: 'create',
    itemId: '42',
    userId: '7',
    files: [{ field: 'file', filename: 'documents/schedule-abc.csv' }],
  })
})

test('image fields log the stored image filename', async (t) => {
  const logs = captureLogs(t)

  await after(makeList(), {
    listKey: 'Image',
    operation: 'update',
    item: { id: 5 },
    originalItem: { id: 5 },
    resolvedData: {
      imageFile: {
        id: 'abc123',
        extension: 'png',
        filesize: 10,
        width: 1,
        height: 1,
      },
      file: { filename: undefined, filesize: undefined },
    },
    context: { session: userSession },
  })

  assert.deepEqual(logs()[0].files, [
    { field: 'imageFile', filename: 'abc123.png' },
  ])
})

test('an update without a new file logs no files key', async (t) => {
  const logs = captureLogs(t)

  await after(makeList(), {
    operation: 'update',
    item: { id: 42 },
    originalItem: { id: 42 },
    resolvedData: {
      name: 'tv-schedule',
      file: { filename: undefined, filesize: undefined },
    },
    context: { session: userSession },
  })

  const entries = logs()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].operation, 'update')
  assert.equal('files' in entries[0], false)
})

test('a logged-in delete logs the removed filename from the original item', async (t) => {
  const logs = captureLogs(t)

  await after(makeList(), {
    operation: 'delete',
    item: undefined,
    originalItem: {
      id: 42,
      name: 'tv-schedule',
      file_filename: 'documents/schedule-abc.csv',
      file_filesize: 120,
    },
    resolvedData: undefined,
    context: { session: userSession },
  })

  const entries = logs()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].operation, 'delete')
  assert.equal(entries[0].itemId, '42')
  assert.deepEqual(entries[0].files, [
    { field: 'file', filename: 'documents/schedule-abc.csv' },
  ])
})

test('anonymous writes log nothing', async (t) => {
  const logs = captureLogs(t)

  await after(makeList(), {
    operation: 'create',
    item: { id: 1 },
    originalItem: undefined,
    resolvedData: {},
    context: { session: undefined },
  })

  assert.equal(logs().length, 0)
})

test('the write-audit line never carries content fields', async (t) => {
  const calls = t.mock.method(console, 'log', () => undefined)

  await after(makeList(), {
    operation: 'update',
    item: { id: 42, name: 'secret-title' },
    originalItem: { id: 42, name: 'old-title' },
    inputData: { name: 'secret-title' },
    resolvedData: { name: 'secret-title', content: 'body text' },
    context: {
      session: userSession,
      req: { headers: { cookie: 'keystonejs-session=abc' } },
    },
  })

  const text = calls.mock.calls.map((c) => c.arguments.join(' ')).join('\n')
  assert.ok(text.includes('[write-audit]'))
  assert.ok(!text.includes('secret-title'))
  assert.ok(!text.includes('old-title'))
  assert.ok(!text.includes('body text'))
  assert.ok(!text.includes('keystonejs-session'))
})

test('the list own afterOperation still runs, after the audit line', async (t) => {
  const order: string[] = []
  t.mock.method(console, 'log', (line: string) => {
    if (String(line).includes('[write-audit]')) order.push('audit')
  })
  const hooks = makeList({
    afterOperation: async () => {
      order.push('list')
    },
  })

  await after(hooks, {
    operation: 'create',
    item: { id: 1 },
    originalItem: undefined,
    resolvedData: {},
    context: { session: userSession },
  })

  assert.deepEqual(order, ['audit', 'list'])
})

test('a failing audit line never breaks the write', async (t) => {
  t.mock.method(console, 'log', () => {
    throw new Error('stdout closed')
  })
  let listHookRan = false
  const hooks = makeList({
    afterOperation: async () => {
      listHookRan = true
    },
  })

  await after(hooks, {
    operation: 'create',
    item: { id: 1 },
    originalItem: undefined,
    resolvedData: {},
    context: { session: userSession },
  })

  assert.equal(listHookRan, true)
})
