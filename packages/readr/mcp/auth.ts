import { createHash, randomBytes } from 'crypto'
import { Router, json, urlencoded } from 'express'
import type { Request, Response, NextFunction } from 'express'
import { McpToolError } from './transport'
import type { ReadrMcpContext } from './tools'

export const SCOPES = [
  'readr.posts.read',
  'readr.posts.write',
  'readr.posts.publish',
]
const ROLES = ['admin', 'moderator', 'editor']
const ACCESS_SECONDS = 15 * 60
const GRANT_SECONDS = 30 * 24 * 60 * 60
const scopesByContext = new WeakMap<object, string[]>()

export function requireScope(context: object, scope: string) {
  if (!scopesByContext.get(context)?.includes(scope)) {
    throw new McpToolError('The MCP token does not include the required scope.')
  }
}

export type McpConfig = {
  issuer: string
  allowedOrigins: string[]
  dynamicRegistration: boolean
}

type Client = {
  id: string
  name: string
  clientId: string
  isActive: boolean
  redirectUris: string[]
  allowedScopes: string[]
}
type User = { id: string; name: string; role: string }
type Grant = {
  authenticationMethod: 'google'
  userId: string
  clientId: string
  scopes: string[]
  resource: string
  redirectUri?: string
  challenge?: string
  state?: string
  grantKey?: string
}
type Stored = {
  key: string
  kind: string
  payload: Grant
  expiresAt: Date
  usedAt: Date | null
}
type RecordStore = {
  findUnique(args: { where: { key: string } }): Promise<Stored | null>
  create(args: {
    data: { key: string; kind: string; payload: Grant; expiresAt: Date }
  }): Promise<unknown>
  updateMany(args: {
    where: { key: string; usedAt: null; expiresAt: { gt: Date } }
    data: { usedAt: Date }
  }): Promise<{ count: number }>
  deleteMany(args: {
    where: { key?: string; expiresAt?: { lt: Date } }
  }): Promise<{ count: number }>
}
export type AuthContext = Omit<ReadrMcpContext, 'sudo' | 'session'> & {
  session?: {
    itemId?: string
    listKey?: string
    authenticationMethod?: string
    data?: { role?: string }
  }
  prisma: { mcpRecord: RecordStore }
  query: ReadrMcpContext['query'] & {
    McpClient: {
      findOne(args: Record<string, unknown>): Promise<unknown>
      createOne(args: Record<string, unknown>): Promise<unknown>
    }
  }
  sudo(): AuthContext
}
export type CommonContext = {
  withRequest(req: Request, res: Response): Promise<AuthContext>
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
const one = (value: unknown) =>
  typeof value === 'string' && value.length <= 4096 ? value : ''
const html = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[
        c
      ] || c)
  )
const strings = (value: unknown): string[] =>
  Array.isArray(value) && value.every((x) => typeof x === 'string') ? value : []
const error = (
  res: Response,
  status: number,
  name: string,
  description: string
) => res.status(status).json({ error: name, error_description: description })
const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next)
  }

export function validateMcpConfig(config: McpConfig) {
  const url = new URL(config.issuer)
  if (
    url.origin !== config.issuer ||
    url.username ||
    url.password ||
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      ))
  ) {
    throw new Error(
      'MCP_ISSUER must be a canonical HTTPS origin (HTTP localhost is allowed for development)'
    )
  }
  for (const origin of config.allowedOrigins) {
    if (new URL(origin).origin !== origin || origin === 'null')
      throw new Error('MCP_ALLOWED_ORIGINS must contain exact origins')
  }
}

function validRedirect(uri: string) {
  try {
    const u = new URL(uri)
    return (
      !u.hash &&
      !u.username &&
      !u.password &&
      (u.protocol === 'https:' ||
        (u.protocol === 'http:' &&
          ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
    )
  } catch {
    return false
  }
}

/** Shared database storage makes authorization and rotation safe across Cloud Run instances. */
export function createMcpAuth(common: CommonContext, config: McpConfig) {
  validateMcpConfig(config)
  const resource = `${config.issuer}/mcp`
  const metadataUrl = `${config.issuer}/.well-known/oauth-protected-resource/mcp`
  const router = Router()
  const origins = new Set([config.issuer, ...config.allowedOrigins])
  const challengeHeaders = () => ({
    'WWW-Authenticate': `Bearer resource_metadata="${metadataUrl}", scope="readr.posts.read"`,
  })
  const store = (ctx: AuthContext) => ctx.prisma.mcpRecord
  async function get(ctx: AuthContext, key: string, kind: string) {
    const row = await store(ctx).findUnique({ where: { key } })
    return row?.kind === kind && row.expiresAt.getTime() > Date.now()
      ? row
      : null
  }
  async function save(
    ctx: AuthContext,
    kind: string,
    payload: Grant,
    seconds: number
  ) {
    const token = secret()
    await store(ctx).create({
      data: {
        key: hash(token),
        kind,
        payload,
        expiresAt: new Date(Date.now() + seconds * 1000),
      },
    })
    return token
  }
  async function consume(ctx: AuthContext, row: Stored) {
    return (
      (
        await store(ctx).updateMany({
          where: { key: row.key, usedAt: null, expiresAt: { gt: new Date() } },
          data: { usedAt: new Date() },
        })
      ).count === 1
    )
  }
  async function client(ctx: AuthContext, id: string) {
    return (await ctx.sudo().query.McpClient.findOne({
      where: { clientId: id },
      query: 'id name clientId redirectUris allowedScopes isActive',
    })) as Client | null
  }
  async function user(ctx: AuthContext, id: string) {
    const u = (await ctx.sudo().query.User.findOne({
      where: { id },
      query: 'id name role',
    })) as User | null
    return u && ROLES.includes(u.role) ? u : null
  }
  async function validGrant(ctx: AuthContext, grant: Grant) {
    if (
      grant.authenticationMethod !== 'google' ||
      grant.resource !== resource ||
      !grant.scopes.length ||
      grant.scopes.some((s) => !SCOPES.includes(s))
    )
      return null
    const c = await client(ctx, grant.clientId)
    if (
      !c?.isActive ||
      grant.scopes.some((s) => !strings(c.allowedScopes).includes(s))
    )
      return null
    return user(ctx, grant.userId)
  }
  function hasGoogleSession(ctx: AuthContext) {
    // Read only the Keystone-verified session, never request data or User flags.
    return (
      ctx.session?.authenticationMethod === 'google' &&
      ctx.session.listKey === 'User' &&
      typeof ctx.session.itemId === 'string' &&
      ctx.session.itemId.length > 0
    )
  }
  async function googleUser(ctx: AuthContext) {
    return hasGoogleSession(ctx) && ctx.session?.itemId
      ? user(ctx, ctx.session.itemId)
      : null
  }
  async function issue(ctx: AuthContext, grant: Grant, grantKey?: string) {
    const key = grantKey || hash(await save(ctx, 'grant', grant, GRANT_SECONDS))
    const payload = { ...grant, grantKey: key }
    const accessToken = await save(ctx, 'access', payload, ACCESS_SECONDS)
    const refreshToken = await save(ctx, 'refresh', payload, GRANT_SECONDS)
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: ACCESS_SECONDS,
      scope: grant.scopes.join(' '),
    }
  }
  function redirect(
    res: Response,
    grant: Grant,
    values: Record<string, string>
  ) {
    const target = new URL(grant.redirectUri || '')
    for (const [k, v] of Object.entries(values)) target.searchParams.set(k, v)
    if (grant.state) target.searchParams.set('state', grant.state)
    return res.redirect(target.toString())
  }

  // Only these protocol paths are affected; existing CMS routes retain their middleware.
  router.use(
    [
      '/mcp',
      '/oauth/mcp',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource',
    ],
    (req, res, next) => {
      res.set({
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow',
      })
      const origin = req.headers.origin
      if (origin && !origins.has(origin))
        return error(res, 403, 'access_denied', 'Origin is not allowed')
      if (origin) {
        res.set({
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Expose-Headers':
            'WWW-Authenticate, MCP-Protocol-Version',
        })
        res.vary('Origin')
      }
      if (req.method === 'OPTIONS') {
        res.set({
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers':
            'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id',
        })
        return res.status(204).end()
      }
      next()
    }
  )
  router.use(
    ['/oauth/mcp/authorize', '/oauth/mcp/consent'],
    (req, res, next) => {
      if (req.headers.authorization !== undefined) {
        return error(
          res,
          400,
          'invalid_request',
          'Browser authorization requires the CMS cookie, not an Authorization header'
        )
      }
      next()
    }
  )
  router.use(
    '/oauth/mcp',
    json({ limit: '16kb' }),
    urlencoded({ extended: false, limit: '16kb' })
  )
  router.use('/mcp', json({ limit: '16mb' }))

  router.get('/.well-known/oauth-authorization-server', (_req, res) =>
    res.json({
      issuer: config.issuer,
      authorization_endpoint: `${config.issuer}/oauth/mcp/authorize`,
      token_endpoint: `${config.issuer}/oauth/mcp/token`,
      revocation_endpoint: `${config.issuer}/oauth/mcp/revoke`,
      ...(config.dynamicRegistration
        ? { registration_endpoint: `${config.issuer}/oauth/mcp/register` }
        : {}),
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: SCOPES,
    })
  )
  router.get(
    [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ],
    (_req, res) =>
      res.json({
        resource,
        authorization_servers: [config.issuer],
        scopes_supported: SCOPES,
        bearer_methods_supported: ['header'],
        resource_name: 'READr CMS MCP',
      })
  )

  // Bounded per-instance registration budget; production can also enforce a distributed quota at the load balancer.
  let registrations = 0
  let registrationWindow = Date.now()
  if (config.dynamicRegistration)
    router.post(
      '/oauth/mcp/register',
      wrap(async (req, res) => {
        if (Date.now() - registrationWindow >= 3600_000) {
          registrations = 0
          registrationWindow = Date.now()
        }
        if (registrations >= 30) {
          res.set('Retry-After', '3600')
          return error(
            res,
            429,
            'temporarily_unavailable',
            'Registration rate limit reached'
          )
        }
        const b = req.body || {}
        const uris = strings(b.redirect_uris)
        const scopes = b.scope === undefined ? SCOPES : one(b.scope).split(' ')
        if (
          !uris.length ||
          uris.length > 10 ||
          uris.some((u) => u.length > 2048 || !validRedirect(u)) ||
          !scopes.length ||
          scopes.some((s) => !SCOPES.includes(s)) ||
          (b.token_endpoint_auth_method !== undefined &&
            b.token_endpoint_auth_method !== 'none') ||
          (b.grant_types !== undefined &&
            (!strings(b.grant_types).includes('authorization_code') ||
              strings(b.grant_types).some(
                (g) => !['authorization_code', 'refresh_token'].includes(g)
              ))) ||
          (b.response_types !== undefined &&
            (strings(b.response_types).length !== 1 ||
              b.response_types[0] !== 'code'))
        ) {
          return error(
            res,
            400,
            'invalid_client_metadata',
            'Valid HTTPS/loopback redirect URIs, scopes and a public PKCE client are required'
          )
        }
        registrations++
        const ctx = await common.withRequest(req, res)
        const clientId = `readr_${secret()}`
        const name = one(b.client_name).slice(0, 200) || 'MCP client'
        await ctx.sudo().query.McpClient.createOne({
          data: {
            name,
            clientId,
            redirectUris: uris,
            allowedScopes: scopes,
            isActive: true,
          },
        })
        return res.status(201).json({
          client_id: clientId,
          client_name: name,
          redirect_uris: uris,
          scope: scopes.join(' '),
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        })
      })
    )

  router.get(
    '/oauth/mcp/authorize',
    wrap(async (req, res) => {
      const q = req.query
      const clientId = one(q.client_id),
        redirectUri = one(q.redirect_uri)
      const challenge = one(q.code_challenge),
        scope = q.scope === undefined ? SCOPES[0] : one(q.scope)
      const scopes = scope.split(' ').filter(Boolean)
      if (
        q.response_type !== 'code' ||
        q.code_challenge_method !== 'S256' ||
        !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
        q.resource !== resource ||
        !validRedirect(redirectUri)
      ) {
        return error(
          res,
          400,
          'invalid_request',
          'An exact resource, redirect URI and S256 PKCE challenge are required'
        )
      }
      const ctx = await common.withRequest(req, res)
      const c = await client(ctx, clientId)
      if (!c?.isActive || !strings(c.redirectUris).includes(redirectUri))
        return error(
          res,
          400,
          'invalid_request',
          'Unknown client or redirect URI'
        )
      if (
        !scopes.length ||
        scopes.some(
          (s) => !SCOPES.includes(s) || !strings(c.allowedScopes).includes(s)
        )
      )
        return error(res, 400, 'invalid_scope', 'Unsupported scope')
      const u = await googleUser(ctx)
      if (!u && hasGoogleSession(ctx))
        return error(
          res,
          403,
          'access_denied',
          'Your CMS role cannot authorize MCP'
        )
      if (!u) {
        // Only server-built relative return paths are sent through the CMS's existing Google flow.
        const params = new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          resource,
          scope,
        })
        if (one(q.state)) params.set('state', one(q.state))
        const from = `/oauth/mcp/authorize?${params}`
        return res.redirect(`/auth/google?from=${encodeURIComponent(from)}`)
      }
      const grant: Grant = {
        authenticationMethod: 'google',
        userId: u.id,
        clientId,
        scopes,
        resource,
        redirectUri,
        challenge,
        state: one(q.state),
      }
      const ticket = await save(ctx, 'consent', grant, 5 * 60)
      res.set(
        'Content-Security-Policy',
        "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
      )
      res.set('X-Frame-Options', 'DENY')
      return res.type('html').send(
        `<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><title>READr MCP 授權</title><h1>允許用戶端使用 READr CMS？</h1><p>登入使用者：${html(
          u.name
        )}</p><p>用戶端：${html(c.name)}</p><p>回傳網址：${html(
          redirectUri
        )}</p><ul>${scopes
          .map(
            (s) =>
              `<li>${html(s)} — ${html(
                {
                  'readr.posts.read': '讀取文章與素材',
                  'readr.posts.write': '新增與修改文章、標籤、分類及上傳圖片',
                  'readr.posts.publish': '發布或排程文章',
                }[s] || s
              )}</li>`
          )
          .join(
            ''
          )}</ul><p>權限仍受你的 CMS 角色限制。連線最長有效 30 天，可由管理員停用用戶端。</p><form method="post" action="/oauth/mcp/consent"><input type="hidden" name="ticket" value="${ticket}"><button name="decision" value="allow">允許</button> <button name="decision" value="deny">拒絕</button></form></html>`
      )
    })
  )

  router.post(
    '/oauth/mcp/consent',
    wrap(async (req, res) => {
      if (req.headers.origin !== config.issuer)
        return error(
          res,
          403,
          'access_denied',
          'Consent must come from the CMS origin'
        )
      const ctx = await common.withRequest(req, res)
      const row = await get(ctx, hash(one(req.body?.ticket)), 'consent')
      const u = await googleUser(ctx)
      if (
        !row ||
        !u ||
        u.id !== row.payload.userId ||
        !['allow', 'deny'].includes(req.body?.decision) ||
        !(await validGrant(ctx, row.payload))
      )
        return error(res, 403, 'access_denied', 'Consent is invalid or expired')
      const c = await client(ctx, row.payload.clientId)
      if (!strings(c?.redirectUris).includes(row.payload.redirectUri || ''))
        return error(
          res,
          403,
          'access_denied',
          'Redirect URI is no longer registered'
        )
      if (!(await consume(ctx, row)))
        return error(res, 400, 'invalid_request', 'Consent was already used')
      if (req.body.decision === 'deny')
        return redirect(res, row.payload, { error: 'access_denied' })
      const code = await save(ctx, 'code', row.payload, 5 * 60)
      return redirect(res, row.payload, { code })
    })
  )

  router.post(
    '/oauth/mcp/token',
    wrap(async (req, res) => {
      const b = req.body || {},
        ctx = await common.withRequest(req, res)
      if (b.grant_type === 'authorization_code') {
        const row = await get(ctx, hash(one(b.code)), 'code')
        const verifier = one(b.code_verifier)
        if (
          !row ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
          createHash('sha256').update(verifier).digest('base64url') !==
            row.payload.challenge ||
          b.client_id !== row.payload.clientId ||
          b.redirect_uri !== row.payload.redirectUri ||
          b.resource !== resource ||
          !(await validGrant(ctx, row.payload))
        )
          return error(
            res,
            400,
            'invalid_grant',
            'Invalid or expired authorization code'
          )
        const c = await client(ctx, row.payload.clientId)
        if (!strings(c?.redirectUris).includes(row.payload.redirectUri || ''))
          return error(
            res,
            400,
            'invalid_grant',
            'Redirect URI is no longer registered'
          )
        if (!(await consume(ctx, row)))
          return error(
            res,
            400,
            'invalid_grant',
            'Authorization code was already used'
          )
        return res.json(await issue(ctx, row.payload))
      }
      if (b.grant_type === 'refresh_token') {
        const row = await get(ctx, hash(one(b.refresh_token)), 'refresh')
        if (
          !row ||
          b.client_id !== row.payload.clientId ||
          b.resource !== resource ||
          !row.payload.grantKey ||
          !(await get(ctx, row.payload.grantKey, 'grant')) ||
          !(await validGrant(ctx, row.payload))
        ) {
          return error(
            res,
            400,
            'invalid_grant',
            'Invalid or expired refresh token'
          )
        }
        if (
          b.scope !== undefined &&
          one(b.scope) !== row.payload.scopes.join(' ')
        )
          return error(
            res,
            400,
            'invalid_scope',
            'Refresh cannot change the approved scopes'
          )
        if (!(await consume(ctx, row))) {
          // Preserve used refresh-token hashes until expiry to detect replay. Deleting the
          // parent grant also invalidates tokens concurrently issued by another instance.
          await store(ctx).deleteMany({ where: { key: row.payload.grantKey } })
          return error(
            res,
            400,
            'invalid_grant',
            'Refresh token reuse revoked this grant; authorize again'
          )
        }
        return res.json(await issue(ctx, row.payload, row.payload.grantKey))
      }
      return error(
        res,
        400,
        'unsupported_grant_type',
        'Use authorization_code or refresh_token'
      )
    })
  )

  router.post(
    '/oauth/mcp/revoke',
    wrap(async (req, res) => {
      const ctx = await common.withRequest(req, res)
      const row = await store(ctx).findUnique({
        where: { key: hash(one(req.body?.token)) },
      })
      if (
        row &&
        ['access', 'refresh'].includes(row.kind) &&
        row.payload.clientId === req.body?.client_id &&
        row.payload.grantKey
      ) {
        await store(ctx).deleteMany({ where: { key: row.payload.grantKey } })
      }
      return res.status(200).end()
    })
  )

  // Production cleanup runs as a database-backed job, never a public endpoint.
  async function cleanup(ctx: AuthContext) {
    return store(ctx).deleteMany({ where: { expiresAt: { lt: new Date() } } })
  }

  const contextFactory = {
    async withRequest(req: Request, res: Response): Promise<ReadrMcpContext> {
      // Never let Keystone interpret a supplied MCP bearer as a CMS session,
      // or let an unrelated CMS cookie determine the MCP operation's identity.
      const clean = Object.create(req) as Request
      clean.headers = { ...req.headers }
      delete clean.headers.authorization
      delete clean.headers.cookie
      clean.rawHeaders = (req.rawHeaders || []).filter(
        (_value, index, headers) =>
          !['authorization', 'cookie'].includes(
            headers[index - (index % 2)].toLowerCase()
          )
      )
      const ctx = await common.withRequest(clean, res)
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(
        req.headers.authorization || ''
      )?.[1]
      if (!token) return ctx
      const row = await get(ctx, hash(token), 'access')
      if (
        !row ||
        !row.payload.grantKey ||
        !(await get(ctx, row.payload.grantKey, 'grant'))
      )
        return ctx
      const u = await validGrant(ctx, row.payload)
      if (!u) return ctx
      const authorized = ctx.withSession({
        itemId: u.id,
        listKey: 'User',
        data: u,
      })
      scopesByContext.set(authorized, row.payload.scopes)
      return authorized
    },
  }
  return {
    router,
    contextFactory,
    challengeHeaders,
    cleanup,
    isAuthorized: (ctx: object) => scopesByContext.has(ctx),
  }
}
