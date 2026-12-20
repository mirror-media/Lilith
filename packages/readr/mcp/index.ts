import type { Express, ErrorRequestHandler } from 'express'
import { createMcpAuth, CommonContext, McpConfig } from './auth'
import { createMcpExpressHandler } from './transport'
import { readrMcpTools } from './tools'

export function mountReadrMcp(
  app: Express,
  context: CommonContext,
  config: McpConfig
) {
  const auth = createMcpAuth(context, config)
  app.use(auth.router)
  app.post(
    '/mcp',
    createMcpExpressHandler({
      name: 'readr-cms',
      version: '1.0.0',
      tools: readrMcpTools,
      context: auth.contextFactory,
      isAuthorized: auth.isAuthorized,
      unauthorizedHeaders: auth.challengeHeaders,
    })
  )
  // This stateless transport has no SSE stream or per-connection server session.
  app.all('/mcp', (_req, res) => {
    res.set('Allow', 'POST, OPTIONS')
    res.status(405).end()
  })
  const handleError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (res.headersSent) return _next(err)
    const status =
      err?.type === 'entity.too.large'
        ? 413
        : err instanceof SyntaxError
        ? 400
        : 500
    res
      .status(status)
      .json({ error: status === 500 ? 'server_error' : 'invalid_request' })
  }
  app.use(['/mcp', '/oauth/mcp'], handleError)
}
