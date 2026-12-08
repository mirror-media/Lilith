import type { SessionStrategy, KeystoneContext } from '@keystone-6/core/types'
import { withGoogleAuth } from '@mirrormedia/lilith-google-auth'
import type {
  KeystoneConfigLike,
  WithGoogleAuthOptions,
} from '@mirrormedia/lilith-google-auth'

export function assertSecureSessionSecret(secret: string | undefined) {
  if (
    !secret ||
    secret.trim().length < 32 ||
    secret.trim() ===
      'default_session_secret_and_it_should_be_more_than_32_characters'
  ) {
    throw new Error(
      'READr Google OAuth/MCP requires an explicitly configured SESSION_SECRET of at least 32 non-padding characters'
    )
  }
}

/**
 * A server-only capability connects Google's verified sign-in to session creation.
 * Request paths, headers and caller-supplied authSource fields never grant it.
 */
export function createReadrSessionAuth(
  strategy: SessionStrategy<Record<string, unknown>>,
  googleWrapper: typeof withGoogleAuth = withGoogleAuth
) {
  const googleStarts = new WeakSet<object>()
  const session: SessionStrategy<Record<string, unknown>> = {
    ...strategy,
    start: ({ data, context }) => {
      const verifiedGoogle = googleStarts.delete(data)
      return strategy.start({
        context,
        data: {
          listKey: data.listKey,
          itemId: data.itemId,
          authSource: verifiedGoogle ? 'google' : 'password',
          // Old path-derived markers are not trusted for new MCP grants.
          authVersion: verifiedGoogle ? 2 : 0,
        },
      })
    },
  }

  function withReadrGoogleAuth<C extends KeystoneConfigLike>(
    config: C,
    options: WithGoogleAuthOptions
  ): C {
    if (options.isEnabled === false) return config
    const extend = config.server?.extendExpressApp
    // Let the existing package retain its Google verification and password guard.
    // Give only its router the capability; the host routes get the original context.
    const googleOnly: KeystoneConfigLike = googleWrapper(
      {
        ...config,
        server: { ...config.server, extendExpressApp: undefined },
      },
      options
    )
    return {
      ...googleOnly,
      server: {
        ...googleOnly.server,
        extendExpressApp: async (app, context: KeystoneContext) => {
          const googleContext = {
            sudo: () => context.sudo(),
            withRequest: async (
              ...args: Parameters<typeof context.withRequest>
            ) => {
              const requestContext = await context.withRequest(...args)
              const original = requestContext.sessionStrategy
              if (!original) return requestContext
              return {
                ...requestContext,
                sessionStrategy: {
                  ...original,
                  // The Google mini-app calls start only after ID token, state,
                  // nonce, verified email, allowed domain and User lookup succeed.
                  start: async ({
                    data,
                  }: {
                    data: { listKey: string; itemId: string }
                  }) => {
                    const trusted = {
                      listKey: data.listKey,
                      itemId: data.itemId,
                    }
                    googleStarts.add(trusted)
                    try {
                      return await original.start({
                        data: trusted,
                        context: requestContext,
                      })
                    } finally {
                      googleStarts.delete(trusted)
                    }
                  },
                },
              }
            },
          }
          await googleOnly.server?.extendExpressApp?.(app, googleContext)
          await extend?.(app, context)
        },
      },
    } as C
  }
  return { session, withReadrGoogleAuth }
}
