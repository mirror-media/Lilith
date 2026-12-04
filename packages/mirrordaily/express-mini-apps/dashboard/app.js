import { Buffer } from 'node:buffer'
import express from 'express'
import { createProxyMiddleware } from 'http-proxy-middleware'

const METADATA_IDENTITY_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity'
const REFRESH_BEFORE_EXPIRY_MS = 5 * 60 * 1000

/**
 *  Returns a function that resolves to a Google-signed ID token for the
 *  given audience, so the dashboard can require Cloud Run invoker IAM.
 *  @param {string} audience
 *  @returns {() => Promise<string>}
 */
export function createIdTokenProvider(audience) {
  let token
  let expiresAt = 0

  return async () => {
    if (token && Date.now() < expiresAt - REFRESH_BEFORE_EXPIRY_MS) {
      return token
    }
    const res = await fetch(
      `${METADATA_IDENTITY_URL}?audience=${encodeURIComponent(audience)}`,
      { headers: { 'Metadata-Flavor': 'Google' } }
    )
    if (!res.ok) {
      throw new Error(`metadata server responded ${res.status}`)
    }
    const fresh = (await res.text()).trim()
    const payload = JSON.parse(
      Buffer.from(fresh.split('.')[1], 'base64url').toString()
    )
    token = fresh
    expiresAt = payload.exp * 1000
    return token
  }
}

/**
 *  @typedef {import('@keystone-6/core/types').KeystoneContext} KeystoneContext
 *
 *  @typedef {Object} DashboardServerConfig
 *  @property {string} origin
 *  @property {string} path
 *  @property {boolean} [useIdToken]
 *
 *  @param {Object} opts
 *  @param {DashboardServerConfig} opts.dashboardServer
 *  @param {KeystoneContext} opts.keystoneContext
 *  @returns {express.Router}
 */
export function createDashboardMiniApp({ dashboardServer, keystoneContext }) {
  const router = express.Router()

  /**
   *  Check if the request is sent by an authenticated admin user
   *  @param {express.Request} req
   *  @param {express.Response} res
   *  @param {express.NextFunction} next
   */
  const authenticationMw = async (req, res, next) => {
    const context = await keystoneContext.withRequest(req, res)
    // Check if user is logged in and has admin role
    if (context?.session?.data?.role === 'admin') {
      return next()
    }

    // If not logged in, redirect to signin page
    if (!context?.session?.data?.role) {
      return res.redirect('/signin')
    }

    // If logged in but not admin, show forbidden error
    res.status(403).send('Forbidden: Admin access required')
  }

  const getIdToken = dashboardServer.useIdToken
    ? createIdTokenProvider(new URL(dashboardServer.origin).origin)
    : null

  /**
   *  Drop the CMS session and authenticate to the dashboard service as this CMS
   *  @param {express.Request} req
   *  @param {express.Response} res
   *  @param {express.NextFunction} next
   */
  const idTokenMw = async (req, res, next) => {
    // The dashboard never reads the CMS session, so keep it out of the hop.
    delete req.headers.cookie
    if (!getIdToken) {
      return next()
    }
    try {
      req.headers.authorization = `Bearer ${await getIdToken()}`
    } catch (err) {
      console.error('[DASHBOARD] Failed to get ID token:', err.message)
      return res.status(502).send('Dashboard is unavailable')
    }
    next()
  }

  const dashboardProxyMiddleware = createProxyMiddleware({
    target: dashboardServer.origin,
    changeOrigin: true,
  })

  // Use router.use to handle all methods and paths under /dashboard
  router.use(
    dashboardServer.path,
    authenticationMw,
    idTokenMw,
    dashboardProxyMiddleware
  )

  return router
}
