import { config } from '@keystone-6/core'
import { listDefinition as lists } from './lists'
import appConfig from './config'
import { createProxyMiddleware } from 'http-proxy-middleware'
import envVar from './environment-variables'
import express, { Request, Response, NextFunction } from 'express'
import { createAuth } from '@keystone-6/auth'
import { statelessSessions } from '@keystone-6/core/session'
import { mountReadrMcp } from './mcp'
import {
  createReadrSessionAuth,
  assertSecureSessionSecret,
} from './mcp/session'
import type { CommonContext } from './mcp/auth'

const { withAuth } = createAuth({
  listKey: 'User',
  identityField: 'email',
  sessionData: 'name role',
  secretField: 'password',
  initFirstItem:
    envVar.accessControlStrategy === 'gql'
      ? undefined
      : {
          // If there are no items in the database, keystone will ask you to create
          // a new user, filling in these fields.
          fields: ['name', 'email', 'password', 'role'],
        },
})

const { session, withReadrGoogleAuth } = createReadrSessionAuth(
  statelessSessions({
    ...appConfig.session,
    secure: envVar.googleAuth.isEnabled
      ? envVar.googleAuth.callbackUrl.startsWith('https://')
      : process.env.NODE_ENV === 'production',
    sameSite: 'lax',
  })
)
if (
  envVar.mcp.enabled &&
  envVar.accessControlStrategy === 'cms' &&
  !envVar.googleAuth.isEnabled
) {
  throw new Error('READr MCP requires the CMS Google OAuth configuration')
}

if (
  envVar.googleAuth.isEnabled ||
  (envVar.mcp.enabled && envVar.accessControlStrategy === 'cms')
) {
  assertSecureSessionSecret(process.env.SESSION_SECRET)
}

if (envVar.mcp.enabled && envVar.accessControlStrategy === 'cms') {
  if (new URL(envVar.googleAuth.callbackUrl).origin !== envVar.mcp.issuer) {
    throw new Error('MCP_ISSUER must match the existing Google callback origin')
  }
}

const keystoneConfig = withAuth(
  config({
    db: {
      provider: appConfig.database.provider,
      url: appConfig.database.url,
      idField: {
        kind: 'autoincrement',
      },
    },
    ui: {
      // If `isDisabled` is set to `true` then the Admin UI will be completely disabled.
      isDisabled: envVar.isUIDisabled,
      // For our starter, we check that someone has session data before letting them see the Admin UI.
      isAccessAllowed: (context) => !!context.session?.data,
    },
    lists,
    session,
    storage: {
      files: {
        kind: 'local',
        type: 'file',
        storagePath: appConfig.files.storagePath,
        serverRoute: {
          path: '/files',
        },
        generateUrl: (path) => `/files${path}`,
      },
      images: {
        kind: 'local',
        type: 'image',
        storagePath: appConfig.images.storagePath,
        serverRoute: {
          path: '/images',
        },
        generateUrl: (path) => `/images${path}`,
      },
    },
    server: {
      healthCheck: {
        path: '/health_check',
        data: { status: 'healthy' },
      },
      extendExpressApp: (app, commonContext) => {
        if (envVar.mcp.enabled && envVar.accessControlStrategy === 'cms') {
          mountReadrMcp(
            app,
            commonContext as unknown as CommonContext,
            envVar.mcp
          )
        }
        // This middleware is available in Express v4.16.0 onwards
        // Set to 50mb because DraftJS Editor playload could be really large
        const jsonBodyParser = express.json({ limit: '50mb' })
        app.use(jsonBodyParser)

        // Check if the request is sent by an authenticated user
        const authenticationMw = async (
          req: Request,
          res: Response,
          next: NextFunction
        ) => {
          const context = await commonContext.withRequest(req, res)
          // User has been logged in
          if (context?.session?.data?.role) {
            return next()
          }

          // Otherwise, redirect them to login page
          res.redirect('/signin')
        }

        const previewProxyMiddleware = createProxyMiddleware({
          target: envVar.previewServerOrigin,
          changeOrigin: true,
          onProxyRes: (proxyRes) => {
            // The response from preview nuxt server might be with Cache-Control header.
            // However, we don't want to get cached responses for `draft` posts.
            // Therefore, we do not cache html response intentionlly by overwritting the Cache-Control header.
            proxyRes.headers['cache-control'] = 'no-store'
          },
        })

        // Proxy requests with `/story/id` url path to preview nuxt server
        app.get('/story/:id', authenticationMw, previewProxyMiddleware)

        // Proxy requests with `/event/:slug` url path to preview nuxt server
        app.get('/event/:slug', authenticationMw, previewProxyMiddleware)

        // Proxy requests with `/news/:id` url path to preview nuxt server
        app.get('/news/:id', authenticationMw, previewProxyMiddleware)

        // Proxy requests with `/_nuxt/*` url path to preview nuxt server
        app.use(
          '/_nuxt/*',
          createProxyMiddleware({
            target: envVar.previewServerOrigin,
            changeOrigin: true,
          })
        )
      },
    },
  })
)

// Google Workspace sign-in. withReadrGoogleAuth mounts the mini-app at the head
// of server.extendExpressApp and, when the password kill switch is on, adds
// the Apollo plugin that blocks the password mutation. isEnabled comes from
// envVar.googleAuth: a blank GOOGLE_AUTH_CLIENT_ID returns the config as is.
export default withReadrGoogleAuth(keystoneConfig, {
  ...envVar.googleAuth,
  stateSecret: appConfig.session.secret,
  passwordLoginAllowListField: 'isPasswordLoginAllowed',
})
