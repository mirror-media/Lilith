const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const esbuild = require('esbuild')
require.extensions['.ts'] = (mod, filename) =>
  mod._compile(
    esbuild.transformSync(fs.readFileSync(filename, 'utf8'), {
      loader: 'ts',
      format: 'cjs',
      target: 'node18',
    }).code,
    filename
  )
const express = require('express')
const { createMcpAuth, SCOPES, validateMcpConfig } = require('./auth.ts')
const { mountReadrMcp } = require('./index.ts')
const { assertSecureSessionSecret } = require('./session.ts')
const {
  buildSchema,
  parse,
  validate,
  specifiedRules,
  NoUnusedFragmentsRule,
  coerceInputValue,
} = require('graphql')
const schema = buildSchema(
  fs.readFileSync(
    require('node:path').join(__dirname, '../schema.graphql'),
    'utf8'
  )
)

const issuer = 'https://cms.example.test'
const resource = `${issuer}/mcp`
const redirect = 'https://client.example.test/callback'
const verifier = 'a'.repeat(64)
const challenge = createHash('sha256').update(verifier).digest('base64url')
const digest = (value) => createHash('sha256').update(value).digest('hex')

// Exercise the real Express routing and body parsers without opening a network socket.
async function requestApp(app, path, opts = {}) {
  const { Duplex } = require('node:stream')
  const { IncomingMessage, ServerResponse } = require('node:http')
  return new Promise((resolve, reject) => {
    const wire = []
    const socket = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        wire.push(Buffer.from(chunk))
        cb()
      },
    })
    const req = new IncomingMessage(socket)
    req.method = opts.method || 'GET'
    req.url = path
    req.headers = Object.fromEntries(
      Object.entries(opts.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
    )
    req.headers.host = 'cms.example.test'
    if (opts.body)
      req.headers['content-length'] = String(Buffer.byteLength(opts.body))
    const res = new ServerResponse(req)
    const chunks = []
    res.write = (chunk) => {
      chunks.push(Buffer.from(chunk))
      return true
    }
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk))
      const text = Buffer.concat(chunks).toString()
      resolve({
        status: res.statusCode,
        headers: new Headers(res.getHeaders()),
        setCookies: [].concat(res.getHeader('set-cookie') || []),
        text,
        json: () => JSON.parse(text),
      })
      res.emit('finish')
      socket.destroy()
      return res
    }
    res.on('error', reject)
    app.handle(req, res)
    if (opts.body) req.push(Buffer.from(opts.body))
    req.push(null)
  })
}

async function fixture(t, options = {}) {
  const rows = new Map()
  let user = { id: '1', name: 'Editor', role: 'editor' }
  const client = {
    id: '1',
    name: '<script>alert(1)</script>',
    clientId: 'client',
    isActive: true,
    redirectUris: [redirect],
    allowedScopes: SCOPES,
  }
  const calls = []
  const store = {
    async create({ data }) {
      assert(!rows.has(data.key))
      rows.set(data.key, { ...data, usedAt: null })
      return data
    },
    async findUnique({ where }) {
      return rows.get(where.key) || null
    },
    async updateMany({ where, data }) {
      const row = rows.get(where.key)
      if (!row || row.usedAt || row.expiresAt <= where.expiresAt.gt)
        return { count: 0 }
      rows.set(where.key, { ...row, ...data })
      return { count: 1 }
    },
    async deleteMany({ where }) {
      let count = 0
      for (const [key, row] of rows)
        if (
          (where.key && where.key === key) ||
          (where.expiresAt && row.expiresAt < where.expiresAt.lt)
        ) {
          rows.delete(key)
          count++
        }
      return { count }
    },
  }
  const contextRequests = []
  const common = {
    sudo() {
      return {
        query: {
          User: {
            findOne: async ({ where }) =>
              where.email === 'editor@example.test'
                ? { ...user, email: where.email }
                : null,
          },
        },
      }
    },
    async withRequest(req, res) {
      contextRequests.push({
        headers: { ...req.headers },
        rawHeaders: req.rawHeaders,
      })
      const ctx = {
        req,
        res,
        sessionStrategy: options.sessionStrategy,
        session: ['google', 'password'].includes(req.headers.cookie)
          ? {
              itemId: '1',
              listKey: 'User',
              authenticationMethod:
                req.headers.cookie === 'google' ? 'google' : undefined,
              data: user,
            }
          : undefined,
        prisma: { mcpRecord: store },
        query: {
          User: { findOne: async () => user },
          McpClient: {
            findOne: async ({ where }) =>
              where.clientId === client.clientId ? client : null,
            createOne: async (args) => calls.push(['client', args]),
          },
        },
        sudo() {
          return this
        },
        withSession(session) {
          return { ...this, session }
        },
      }
      for (const list of [
        'Post',
        'Tag',
        'Category',
        'Author',
        'Photo',
        'Video',
        'AudioFile',
      ]) {
        ctx.query[list] = {}
        for (const op of ['findMany', 'findOne', 'createOne', 'updateOne'])
          ctx.query[list][op] = async (args) => {
            if (args.query) {
              const errors = validate(
                schema,
                parse(`fragment Projection on ${list} { ${args.query} }`),
                specifiedRules.filter((r) => r !== NoUnusedFragmentsRule)
              )
              assert.deepEqual(
                errors.map((e) => e.message),
                []
              )
            }
            if (args.data)
              coerceInputValue(
                args.data,
                schema.getType(
                  `${list}${op === 'createOne' ? 'Create' : 'Update'}Input`
                )
              )
            calls.push([list, op, args])
            if (
              ['Tag', 'Category'].includes(list) &&
              ['createOne', 'updateOne'].includes(op) &&
              user.role === 'editor'
            )
              throw new Error('Access denied: You cannot perform this action')
            return op === 'findMany'
              ? [{ id: '2', name: 'Story', state: 'draft' }]
              : { id: '2', name: 'Story', ...args.data }
          }
      }
      if (options.sessionStrategy)
        ctx.session = await options.sessionStrategy.get({ context: ctx })
      return ctx
    },
  }
  const config = { issuer, allowedOrigins: [], dynamicRegistration: true }
  const app = express()
  mountReadrMcp(app, common, config)
  const request = (path, opts) => requestApp(app, path, opts)
  const post = (path, body, headers = {}) =>
    request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  const authorizePath = (scope = SCOPES.join(' '), extra = {}) =>
    '/oauth/mcp/authorize?' +
    new URLSearchParams({
      client_id: 'client',
      redirect_uri: redirect,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource,
      scope,
      state: 'test-state',
      ...extra,
    })
  async function consent(scope, headers = { cookie: 'google' }) {
    const page = await request(authorizePath(scope), { headers })
    assert.equal(page.status, 200, page.text)
    const ticket = /name="ticket" value="([^"]+)"/.exec(page.text)[1]
    return { page, ticket }
  }
  async function code(scope) {
    const { ticket } = await consent(scope)
    const res = await post(
      '/oauth/mcp/consent',
      { ticket, decision: 'allow' },
      { cookie: 'google', origin: issuer }
    )
    assert.equal(res.status, 302, res.text)
    assert.equal(
      new URL(res.headers.get('location')).searchParams.get('state'),
      'test-state'
    )
    return new URL(res.headers.get('location')).searchParams.get('code')
  }
  const exchange = (code, extra = {}) =>
    post('/oauth/mcp/token', {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: 'client',
      redirect_uri: redirect,
      resource,
      ...extra,
    })
  async function tokens(scope) {
    const res = await exchange(await code(scope))
    assert.equal(res.status, 200, res.text)
    return res.json()
  }
  const rpc = (token, method, params = {}, headers = {}) =>
    post(
      '/mcp',
      { jsonrpc: '2.0', id: 1, method, params },
      {
        Accept: 'application/json, text/event-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      }
    )
  const refresh = (token) =>
    post('/oauth/mcp/token', {
      grant_type: 'refresh_token',
      refresh_token: token,
      client_id: 'client',
      resource,
    })
  return {
    app,
    contextRequests,
    rows,
    client,
    calls,
    store,
    common,
    request,
    post,
    authorizePath,
    consent,
    code,
    exchange,
    tokens,
    rpc,
    refresh,
    setUser: (u) => {
      user = u
    },
  }
}

test('discovery, Google redirect, explicit consent and stateless MCP lifecycle', async (t) => {
  const f = await fixture(t)
  const metadata = (
    await f.request('/.well-known/oauth-authorization-server')
  ).json()
  assert.equal(metadata.authorization_endpoint, `${issuer}/oauth/mcp/authorize`)
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256'])
  const resourceMetadata = (
    await f.request('/.well-known/oauth-protected-resource/mcp')
  ).json()
  assert.equal(resourceMetadata.resource, resource)
  for (const cookie of ['', 'invalid-session', 'password']) {
    const res = await f.request(f.authorizePath(), { headers: { cookie } })
    assert.equal(res.status, 302)
    const google = new URL(res.headers.get('location'), issuer)
    assert.equal(google.pathname, '/auth/google')
    assert(google.searchParams.get('from').startsWith('/oauth/mcp/authorize?'))
  }
  const { page } = await f.consent()
  assert(!page.text.includes('<script>'))
  assert(page.text.includes('&lt;script&gt;'))
  assert(
    page.headers
      .get('content-security-policy')
      .includes("frame-ancestors 'none'")
  )
  const tok = await f.tokens()
  assert.equal(tok.expires_in, 900)
  assert.equal(f.rows.has(tok.access_token), false)
  assert.equal(f.rows.get(digest(tok.access_token)).kind, 'access')
  const init = await f.rpc(tok.access_token, 'initialize', {
    protocolVersion: '2025-06-18',
  })
  assert.equal(init.json().result.protocolVersion, '2025-06-18')
  const list = await f.rpc(tok.access_token, 'tools/list')
  assert.equal(list.json().result.tools.length, 22)
  assert.equal(new Set(list.json().result.tools.map((t) => t.name)).size, 22)
  const read = await f.rpc(tok.access_token, 'tools/call', {
    name: 'get_post',
    arguments: { id: '2' },
  })
  assert.equal(read.json().result.isError, undefined)
  assert.equal((await f.rpc(tok.access_token, 'ping')).status, 200)
  assert.equal((await f.request('/mcp')).status, 405)
  const notification = await f.post(
    '/mcp',
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    {
      Authorization: `Bearer ${tok.access_token}`,
      Accept: 'application/json, text/event-stream',
    }
  )
  assert.equal(notification.status, 202)
  assert.equal(notification.text, '')
})

test('cookies alone and invalid bearer cannot authorize MCP; origin/protocol checks', async (t) => {
  const f = await fixture(t)
  const res = await f.rpc(null, 'tools/list', {}, { cookie: 'google' })
  assert.equal(res.status, 401)
  assert(
    res.headers
      .get('www-authenticate')
      .includes('/.well-known/oauth-protected-resource/mcp')
  )
  assert.equal(
    (await f.rpc('invalid', 'tools/list', {}, { cookie: 'google' })).status,
    401
  )
  const tok = await f.tokens()
  assert.equal(
    (
      await f.rpc(
        tok.access_token,
        'tools/list',
        {},
        { Origin: 'https://evil.test' }
      )
    ).status,
    403
  )
  assert.equal(
    (
      await f.rpc(
        tok.access_token,
        'tools/list',
        {},
        { 'MCP-Protocol-Version': 'bad' }
      )
    ).status,
    400
  )
  assert.equal(
    (await f.rpc(tok.access_token, 'tools/list', {}, { Accept: 'text/html' }))
      .status,
    406
  )
})

test('CSRF, consent replay, denied consent, redirect and PKCE validation', async (t) => {
  const f = await fixture(t)
  const { ticket } = await f.consent()
  const body = { ticket, decision: 'allow' }
  assert.equal(
    (await f.post('/oauth/mcp/consent', body, { cookie: 'google' })).status,
    403
  )
  assert.equal(
    (
      await f.post('/oauth/mcp/consent', body, {
        cookie: 'invalid-session',
        origin: issuer,
      })
    ).status,
    403
  )
  const first = await f.post('/oauth/mcp/consent', body, {
    cookie: 'google',
    origin: issuer,
  })
  assert.equal(first.status, 302)
  assert.equal(
    (
      await f.post('/oauth/mcp/consent', body, {
        cookie: 'google',
        origin: issuer,
      })
    ).status,
    400
  )
  const denied = await f.consent()
  const deny = await f.post(
    '/oauth/mcp/consent',
    { ticket: denied.ticket, decision: 'deny' },
    { cookie: 'google', origin: issuer }
  )
  assert.equal(
    new URL(deny.headers.get('location')).searchParams.get('error'),
    'access_denied'
  )
  for (const extra of [
    { redirect_uri: 'https://evil.test' },
    { resource: 'https://other.test/mcp' },
    { code_challenge_method: 'plain' },
  ]) {
    assert.equal(
      (
        await f.request(f.authorizePath(undefined, extra), {
          headers: { cookie: 'google' },
        })
      ).status,
      400
    )
  }
  const code = await f.code()
  assert.equal(
    (await f.exchange(code, { code_verifier: 'b'.repeat(64) })).status,
    400
  )
  assert.equal(
    (await f.exchange(code, { resource: 'https://other.test/mcp' })).status,
    400
  )
  const results = await Promise.all([f.exchange(code), f.exchange(code)])
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400])
})

test('live client/user checks, scope enforcement, expiry and revocation', async (t) => {
  const f = await fixture(t)
  const tok = await f.tokens('readr.posts.read')
  const write = await f.rpc(tok.access_token, 'tools/call', {
    name: 'create_post',
    arguments: { data: { name: 'Test' } },
  })
  assert.equal(write.json().result.isError, true)
  assert(!f.calls.some((c) => c[1] === 'createOne'))
  f.client.isActive = false
  assert.equal((await f.rpc(tok.access_token, 'tools/list')).status, 401)
  f.client.isActive = true
  f.setUser({ id: '1', name: 'Removed', role: '' })
  assert.equal((await f.rpc(tok.access_token, 'tools/list')).status, 401)
  assert.equal(
    (await f.request(f.authorizePath(), { headers: { cookie: 'google' } }))
      .status,
    403
  )
  f.setUser(null)
  assert.equal((await f.rpc(tok.access_token, 'tools/list')).status, 401)
  f.setUser({ id: '1', name: 'Editor', role: 'editor' })
  const row = f.rows.get(digest(tok.access_token))
  row.expiresAt = new Date(0)
  assert.equal((await f.rpc(tok.access_token, 'tools/list')).status, 401)
  const fresh = await f.tokens()
  assert.equal(
    (
      await f.post('/oauth/mcp/revoke', {
        token: fresh.access_token,
        client_id: 'client',
      })
    ).status,
    200
  )
  assert.equal((await f.rpc(fresh.access_token, 'tools/list')).status, 401)
  assert.equal((await f.refresh(fresh.refresh_token)).status, 400)
})

test('refresh rotation and replay invalidate the entire grant, including concurrently issued tokens', async (t) => {
  const f = await fixture(t)
  const tok = await f.tokens()
  const first = await f.refresh(tok.refresh_token)
  assert.equal(first.status, 200)
  assert.notEqual(first.json().refresh_token, tok.refresh_token)
  assert.equal((await f.refresh(tok.refresh_token)).status, 400)
  assert.equal(
    (await f.rpc(first.json().access_token, 'tools/list')).status,
    401
  )
  assert.equal((await f.rpc(tok.access_token, 'tools/list')).status, 401)
  const other = await f.tokens()
  const results = await Promise.all([
    f.refresh(other.refresh_token),
    f.refresh(other.refresh_token),
  ])
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400])
  const rotated = results.find((r) => r.status === 200).json()
  assert.equal((await f.rpc(rotated.access_token, 'tools/list')).status, 401)
})

test('publication scopes cannot be bypassed by nested relationships or publishTime updates', async (t) => {
  const f = await fixture(t)
  const tok = await f.tokens('readr.posts.read readr.posts.write')
  for (const data of [
    { state: 'published' },
    { publishTime: new Date().toISOString() },
    { relatedPosts: { create: [{ name: 'Escalated', state: 'published' }] } },
    {
      relatedPosts: {
        update: [{ where: { id: '2' }, data: { state: 'published' } }],
      },
    },
  ]) {
    const res = await f.rpc(tok.access_token, 'tools/call', {
      name: 'update_post',
      arguments: { id: '2', data },
    })
    assert.equal(res.json().result.isError, true)
  }
  assert.equal(f.calls.length, 0)
  const draft = await f.rpc(tok.access_token, 'tools/call', {
    name: 'create_post',
    arguments: { data: { name: 'Draft', tags: { connect: [{ id: '3' }] } } },
  })
  assert.equal(draft.json().result.isError, undefined)
  assert.equal(f.calls.at(-1)[2].data.state, 'draft')
  const denied = await f.rpc(tok.access_token, 'tools/call', {
    name: 'publish_post',
    arguments: { id: '2' },
  })
  assert.equal(denied.json().result.isError, true)
  const taxonomy = await f.rpc(tok.access_token, 'tools/call', {
    name: 'create_tag',
    arguments: { data: { name: 'Tag' } },
  })
  assert.equal(taxonomy.json().result.isError, true)
  assert(taxonomy.json().result.content[0].text.includes('Access denied'))
  const publisher = await f.tokens()
  const future = new Date(Date.now() + 3600_000).toISOString()
  await f.rpc(publisher.access_token, 'tools/call', {
    name: 'publish_post',
    arguments: { id: '2', publishTime: future },
  })
  assert.equal(f.calls.at(-1)[2].data.state, 'scheduled')
})

test('image upload uses the CMS storage path and rejects invalid data', async (t) => {
  const f = await fixture(t),
    tok = await f.tokens()
  const image = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]).toString('base64')
  const result = await f.rpc(tok.access_token, 'tools/call', {
    name: 'upload_image',
    arguments: { image, mimeType: 'image/png', filename: '../a.png' },
  })
  assert.equal(result.json().result.isError, undefined)
  const call = f.calls.at(-1)
  assert.equal(call[0], 'Photo')
  assert(call[2].data.imageFile.upload.promise)
  const bad = await f.rpc(tok.access_token, 'tools/call', {
    name: 'upload_image',
    arguments: { image: 'aGVsbG8=', mimeType: 'image/png' },
  })
  assert.equal(bad.json().result.isError, true)
})

test('registration bounds and config validation fail closed', async (t) => {
  const f = await fixture(t)
  for (const uris of [
    ['javascript:alert(1)'],
    ['https://example.test/cb#fragment'],
    ['http://evil.test/cb'],
    [],
  ]) {
    assert.equal(
      (await f.post('/oauth/mcp/register', { redirect_uris: uris })).status,
      400
    )
  }
  assert.equal(
    (
      await f.post('/oauth/mcp/register', {
        redirect_uris: [redirect],
        token_endpoint_auth_method: 'client_secret_post',
      })
    ).status,
    400
  )
  const ok = await f.post('/oauth/mcp/register', {
    redirect_uris: [redirect],
    client_name: 'Test',
  })
  assert.equal(ok.status, 201)
  assert.equal(ok.json().token_endpoint_auth_method, 'none')
  for (const value of [
    'http://cms.example',
    'https://cms.example/path',
    'https://user:pass@cms.example',
  ])
    assert.throws(() =>
      validateMcpConfig({
        issuer: value,
        allowedOrigins: [],
        dynamicRegistration: false,
      })
    )
})

test('cleanup removes expired records but retains live refresh replay evidence', async (t) => {
  const f = await fixture(t)
  const tok = await f.tokens()
  await f.refresh(tok.refresh_token)
  const old = f.rows.get(digest(tok.refresh_token))
  assert(old.usedAt)
  f.rows.set('expired', {
    key: 'expired',
    kind: 'code',
    expiresAt: new Date(0),
    payload: {},
    usedAt: null,
  })
  const auth = createMcpAuth(f.common, {
    issuer,
    allowedOrigins: [],
    dynamicRegistration: false,
  })
  await auth.cleanup(await f.common.withRequest({ headers: {} }))
  assert(!f.rows.has('expired'))
  assert(f.rows.has(old.key))
})

test('browser authorization refuses bearer identity overrides and MCP strips CMS credentials', async (t) => {
  const f = await fixture(t)
  for (const header of ['Bearer injected-session', '', 'Basic credentials']) {
    const res = await f.request(f.authorizePath(), {
      headers: { cookie: 'google', authorization: header },
    })
    assert.equal(res.status, 400)
  }
  const { ticket } = await f.consent()
  const res = await f.post(
    '/oauth/mcp/consent',
    { ticket, decision: 'allow' },
    {
      cookie: 'google',
      origin: issuer,
      authorization: 'Bearer injected-session',
    }
  )
  assert.equal(res.status, 400)
  const tok = await f.tokens()
  const count = f.contextRequests.length
  assert.equal(
    (
      await f.rpc(
        tok.access_token,
        'tools/list',
        {},
        { cookie: 'google; keystonejs-session=attacker' }
      )
    ).status,
    200
  )
  const contextRequest = f.contextRequests[count]
  assert.equal(contextRequest.headers.cookie, undefined)
  assert.equal(contextRequest.headers.authorization, undefined)
})

test('tokens in query/body/session headers and tokens of another kind never authenticate MCP', async (t) => {
  const f = await fixture(t),
    tok = await f.tokens()
  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    access_token: tok.access_token,
    session: { data: { role: 'admin' } },
  }
  const unauth = await f.post(`/mcp?access_token=${tok.access_token}`, body, {
    cookie: 'google',
    'Mcp-Session-Id': tok.access_token,
    'X-Session-Token': tok.access_token,
    Accept: 'application/json, text/event-stream',
  })
  assert.equal(unauth.status, 401)
  const code = await f.code()
  const ticket = (await f.consent()).ticket
  const tampered =
    (tok.access_token[0] === 'A' ? 'B' : 'A') + tok.access_token.slice(1)
  for (const token of [
    tok.refresh_token,
    code,
    ticket,
    digest(tok.access_token),
    tampered,
    'eyJhbGciOiJub25lIn0.eyJyb2xlIjoiYWRtaW4ifQ.',
  ]) {
    assert.equal(
      (await f.rpc(token, 'tools/list', {}, { cookie: 'google' })).status,
      401
    )
  }
  const row = f.rows.get(digest(tok.access_token))
  row.payload = { ...row.payload, resource: 'https://other.example/mcp' }
  assert.equal((await f.rpc(tok.access_token, 'tools/list')).status, 401)
})

async function realGoogleFixture(t) {
  const { statelessSessions } = require('@keystone-6/core/session')
  const { withGoogleAuth } = require('@mirrormedia/lilith-google-auth')
  const path = require('node:path')
  const miniApp = require(path.join(
    path.dirname(require.resolve('@mirrormedia/lilith-google-auth')),
    'mini-app.js'
  ))
  const { randomBytes } = require('node:crypto')
  const sessionSecret = randomBytes(48).toString('base64url')
  const raw = statelessSessions({
    secret: sessionSecret,
    maxAge: 3600,
    secure: true,
    sameSite: 'lax',
  })
  let lastAuth,
    exchanges = 0
  const google = {
    buildAuthUrl(args) {
      lastAuth = args
      return `https://accounts.google.com/auth?state=${args.state}`
    },
    async exchangeCode(code) {
      exchanges++
      if (code === 'invalid-token') throw new Error('Google rejected token')
      return {
        email: 'editor@example.test',
        emailVerified: code !== 'unverified',
        hd: code === 'wrong-domain' ? 'other.test' : 'example.test',
        nonce: code === 'wrong-nonce' ? 'bad' : lastAuth.nonce,
      }
    },
  }
  const f = await fixture(t, { sessionStrategy: raw })
  let hostContext
  const cfg = withGoogleAuth(
    {
      server: {
        extendExpressApp: (_app, context) => {
          hostContext = context
        },
      },
    },
    {
      clientId: 'test-client',
      clientSecret: 'test-secret',
      callbackUrl: `${issuer}/auth/google/callback`,
      stateSecret: sessionSecret,
      allowedDomains: ['example.test'],
      passwordLoginEnabled: false,
      passwordLoginAllowListField: 'isPasswordLoginAllowed',
      logger() {},
    }
  )
  // Exercise the shared wrapper, stubbing only its external Google client.
  const createMiniApp = miniApp.createGoogleAuthMiniApp
  miniApp.createGoogleAuthMiniApp = (options) =>
    createMiniApp(options, { google })
  try {
    await cfg.server.extendExpressApp(f.app, f.common)
  } finally {
    miniApp.createGoogleAuthMiniApp = createMiniApp
  }
  assert.equal(hostContext, f.common)
  async function begin() {
    const start = await f.request(
      '/auth/google?from=' + encodeURIComponent(f.authorizePath())
    )
    assert.equal(start.status, 302)
    const stateCookie = start.setCookies
      .find((c) => c.startsWith('lilith-google-auth-state='))
      .split(';')[0]
    return { stateCookie, state: lastAuth.state }
  }
  async function callback(start, code = 'valid', headers = {}, extra = '') {
    return f.request(
      `/auth/google/callback?state=${start.state}&code=${code}${extra}`,
      { headers: { cookie: start.stateCookie, ...headers } }
    )
  }
  async function readSession(cookie) {
    return raw.get({ context: { req: { headers: { cookie } } } })
  }
  return {
    ...f,
    cfg,
    raw,
    sessionSecret,
    begin,
    callback,
    readSession,
    exchanges: () => exchanges,
  }
}

test('real Google callback renews the signed CMS session and never copies injected session data', async (t) => {
  const f = await realGoogleFixture(t)
  const start = await f.begin()
  const result = await f.callback(
    start,
    'valid',
    {
      cookie: `${start.stateCookie}; keystonejs-session=attacker-fixed-session`,
      'X-Auth-Source': 'google',
      'X-User-Id': '999',
    },
    '&session=attacker&itemId=999&authenticationMethod=password&authSource=google'
  )
  assert.equal(result.status, 302)
  const sessionCookie = result.setCookies.find((c) =>
    c.startsWith('keystonejs-session=')
  )
  assert(sessionCookie.includes('HttpOnly'))
  assert(sessionCookie.includes('Secure'))
  assert(sessionCookie.includes('SameSite=Lax'))
  assert(!sessionCookie.includes('attacker-fixed-session'))
  const pair = sessionCookie.split(';')[0]
  const session = await f.readSession(pair)
  assert.deepEqual(session, {
    listKey: 'User',
    itemId: '1',
    authenticationMethod: 'google',
  })
  assert.equal(
    (await f.request(f.authorizePath(), { headers: { cookie: pair } })).status,
    200
  )
  // Even a real, correctly signed CMS session is not an MCP access token.
  const sealed = decodeURIComponent(pair.slice(pair.indexOf('=') + 1))
  assert.equal((await f.rpc(sealed, 'tools/list')).status, 401)
  // A second verified login issues a different random sealed session.
  const again = await f.callback(await f.begin())
  assert.notEqual(
    again.setCookies
      .find((c) => c.startsWith('keystonejs-session='))
      .split(';')[0],
    pair
  )
})

test('missing/tampered state, bad Google token, nonce, email or domain never create a Google session', async (t) => {
  const f = await realGoogleFixture(t)
  for (const code of [
    'invalid-token',
    'wrong-nonce',
    'unverified',
    'wrong-domain',
  ]) {
    const res = await f.callback(await f.begin(), code)
    assert(res.headers.get('location').startsWith('/signin?error='))
    assert(!res.setCookies.some((c) => c.startsWith('keystonejs-session=')))
  }
  const start = await f.begin()
  const before = f.exchanges()
  for (const cookie of ['', start.stateCookie + 'tampered']) {
    const res = await f.callback(start, 'valid', { cookie })
    assert.equal(res.headers.get('location'), '/signin?error=state')
    assert(!res.setCookies.some((c) => c.startsWith('keystonejs-session=')))
  }
  assert.equal(f.exchanges(), before)
  const wrongState = await f.callback({ ...start, state: 'attacker' })
  assert.equal(wrongState.headers.get('location'), '/signin?error=state')
})

test('real Keystone crypto rejects tampered, wrong-secret, unsigned and expired CMS sessions', async (t) => {
  const f = await realGoogleFixture(t)
  const good = await f.callback(await f.begin())
  const pair = good.setCookies
    .find((c) => c.startsWith('keystonejs-session='))
    .split(';')[0]
  const token = decodeURIComponent(pair.slice(pair.indexOf('=') + 1))
  const forgedData = {
    listKey: 'User',
    itemId: '1',
    authSource: 'google',
    authVersion: 2,
    authenticationMethod: 'google',
    data: { role: 'admin' },
  }
  const Iron = require('@hapi/iron')
  const wrongSecret = await Iron.seal(
    forgedData,
    'wrong-signing-secret-with-at-least-32-characters',
    Iron.defaults
  )
  const expired = await Iron.seal(forgedData, f.sessionSecret, {
    ...Iron.defaults,
    ttl: 1000,
    localtimeOffsetMsec: -120000,
  })
  for (const bad of [
    'garbage',
    JSON.stringify(forgedData),
    Buffer.from(JSON.stringify(forgedData)).toString('base64url'),
    token.slice(0, -5) + 'ABCDE',
    wrongSecret,
    expired,
  ]) {
    const cookie = 'keystonejs-session=' + encodeURIComponent(bad)
    assert.equal(await f.readSession(cookie), undefined)
    const res = await f.request(f.authorizePath(), { headers: { cookie } })
    assert.equal(res.status, 302)
    assert(res.headers.get('location').startsWith('/auth/google?'))
  }
  // Rotation invalidates previously signed sessions, including password sessions.
  const previous = 'previous-session-secret-before-google-only-migration'
  const old = await Iron.seal(
    { listKey: 'User', itemId: '1' },
    previous,
    Iron.defaults
  )
  assert.equal(
    await f.readSession(`keystonejs-session=${encodeURIComponent(old)}`),
    undefined
  )
})

test('password allow-list permits CMS login but only a Google session can authorize MCP', async (t) => {
  const f = await realGoogleFixture(t)
  const query =
    'mutation { authenticateUserWithPassword(email: "editor@example.test", password: "secret") { __typename } }'
  const hooks = await f.cfg.graphql.apolloConfig.plugins[0].requestDidStart()
  await assert.doesNotReject(
    hooks.didResolveOperation({
      document: parse(query),
      contextValue: {
        sudo: () => ({
          query: {
            User: { findOne: async () => ({ isPasswordLoginAllowed: true }) },
          },
        }),
      },
    })
  )
  await assert.rejects(
    hooks.didResolveOperation({
      document: parse(query),
      contextValue: {
        sudo: () => ({
          query: {
            User: { findOne: async () => ({ isPasswordLoginAllowed: false }) },
          },
        }),
      },
    }),
    (error) => error.extensions.code === 'PASSWORD_LOGIN_DISABLED'
  )

  // Keystone password login signs just listKey/itemId, even for the same User.
  let passwordCookie
  await f.raw.start({
    data: { listKey: 'User', itemId: '1' },
    context: {
      res: {
        setHeader: (_name, value) => {
          passwordCookie = value.split(';')[0]
        },
      },
    },
  })
  assert.equal((await f.readSession(passwordCookie)).itemId, '1')
  const start = await f.callback(await f.begin())
  const googleCookie = start.setCookies
    .find((c) => c.startsWith('keystonejs-session='))
    .split(';')[0]
  const page = await f.request(f.authorizePath(), {
    headers: { cookie: googleCookie },
  })
  assert.equal(page.status, 200)
  const ticket = /name="ticket" value="([^"]+)"/.exec(page.text)[1]
  const denied = await f.post(
    '/oauth/mcp/consent',
    { ticket, decision: 'allow', authenticationMethod: 'google' },
    {
      cookie: passwordCookie,
      origin: issuer,
      'X-Authentication-Method': 'google',
    }
  )
  assert.equal(denied.status, 403)
  const authorize = await f.request(
    f.authorizePath() + '&authenticationMethod=google',
    {
      headers: { cookie: passwordCookie, 'X-Authentication-Method': 'google' },
    }
  )
  assert.equal(authorize.status, 302)
  assert(authorize.headers.get('location').startsWith('/auth/google?'))
  const allowed = await f.post(
    '/oauth/mcp/consent',
    { ticket, decision: 'allow' },
    { cookie: googleCookie, origin: issuer }
  )
  assert.equal(allowed.status, 302)
  const code = new URL(allowed.headers.get('location')).searchParams.get('code')
  const tokens = await f.exchange(code)
  assert.equal(tokens.status, 200)
  assert.equal(
    (await f.rpc(tokens.json().access_token, 'tools/list')).status,
    200
  )

  // Old provenance fields do not replace the shared package's new marker.
  const Iron = require('@hapi/iron')
  const old = await Iron.seal(
    { listKey: 'User', itemId: '1', authSource: 'google', authVersion: 2 },
    f.sessionSecret,
    Iron.defaults
  )
  assert.equal(
    (
      await f.request(f.authorizePath(), {
        headers: { cookie: `keystonejs-session=${encodeURIComponent(old)}` },
      })
    ).status,
    302
  )
})

test('legacy grants without verified Google provenance cannot exchange or refresh tokens', async (t) => {
  const f = await fixture(t)
  const code = await f.code()
  delete f.rows.get(digest(code)).payload.authenticationMethod
  assert.equal((await f.exchange(code)).status, 400)
  const tokens = await f.tokens()
  delete f.rows.get(digest(tokens.access_token)).payload.authenticationMethod
  delete f.rows.get(digest(tokens.refresh_token)).payload.authenticationMethod
  assert.equal((await f.rpc(tokens.access_token, 'tools/list')).status, 401)
  assert.equal((await f.refresh(tokens.refresh_token)).status, 400)
})

test('Google-enabled CMS rejects missing, padded or known default session secrets even without MCP', () => {
  for (const value of [
    undefined,
    '',
    ' '.repeat(64),
    'short'.padEnd(64),
    'default_session_secret_and_it_should_be_more_than_32_characters',
    ' default_session_secret_and_it_should_be_more_than_32_characters ',
  ]) {
    assert.throws(() => assertSecureSessionSecret(value))
  }
  assert.doesNotThrow(() =>
    assertSecureSessionSecret(
      require('node:crypto').randomBytes(48).toString('base64url')
    )
  )
})
