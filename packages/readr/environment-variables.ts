const {
  IS_UI_DISABLED,
  ACCESS_CONTROL_STRATEGY,
  PREVIEW_SERVER_ORIGIN,
  DATABASE_PROVIDER,
  DATABASE_URL,
  SESSION_SECRET,
  SESSION_MAX_AGE,
  GCS_BUCKET,
  FILES_BASE_URL,
  FILES_STORAGE_PATH,
  IMAGES_BASE_URL,
  IMAGES_STORAGE_PATH,
  MEMORY_CACHE_TTL,
  MEMORY_CACHE_SIZE,
  GCS_BASE_URL,
  INVALID_CDN_CACHE_SERVER_URL,
  GOOGLE_AUTH_CLIENT_ID,
  GOOGLE_AUTH_CLIENT_SECRET,
  GOOGLE_AUTH_CALLBACK_URL,
  GOOGLE_AUTH_ALLOWED_DOMAINS,
  GOOGLE_AUTH_PASSWORD_LOGIN_ENABLED,
  IS_MCP_ENABLED,
  MCP_ISSUER,
  MCP_ALLOWED_ORIGINS,
  MCP_DYNAMIC_REGISTRATION_ENABLED,
} = process.env

enum DatabaseProvider {
  Sqlite = 'sqlite',
  Postgres = 'postgresql',
}

export default {
  isUIDisabled: IS_UI_DISABLED === 'true',
  memoryCacheTtl: Number.isNaN(Number(MEMORY_CACHE_TTL))
    ? 300_000
    : Number(MEMORY_CACHE_TTL),
  memoryCacheSize: Number.isNaN(Number(MEMORY_CACHE_SIZE))
    ? 300
    : Number(MEMORY_CACHE_SIZE),
  accessControlStrategy: ACCESS_CONTROL_STRATEGY || 'cms', // the value could be one of 'cms', 'gql' or 'preview'
  previewServerOrigin: PREVIEW_SERVER_ORIGIN || 'http://localhost:3001',
  database: {
    provider:
      DATABASE_PROVIDER === 'sqlite'
        ? DatabaseProvider.Sqlite
        : DatabaseProvider.Postgres,
    url: DATABASE_URL || 'postgres://username:password@localhost:5432/readr',
  },
  session: {
    secret:
      SESSION_SECRET ||
      'default_session_secret_and_it_should_be_more_than_32_characters',
    maxAge:
      (typeof SESSION_MAX_AGE === 'string' && parseInt(SESSION_MAX_AGE)) ||
      60 * 60 * 24 * 1, // 1 days
  },
  mcp: {
    enabled: IS_MCP_ENABLED === 'true',
    issuer: (MCP_ISSUER || '').replace(/\/$/, ''),
    allowedOrigins: (MCP_ALLOWED_ORIGINS || '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
    dynamicRegistration: MCP_DYNAMIC_REGISTRATION_ENABLED === 'true',
  },
  googleAuth: {
    // A blank value must read as "not configured": the mini-app throws on an
    // empty clientId, which would otherwise take the whole CMS down at boot.
    isEnabled: !!GOOGLE_AUTH_CLIENT_ID?.trim(),
    clientId: GOOGLE_AUTH_CLIENT_ID?.trim() || '',
    clientSecret: GOOGLE_AUTH_CLIENT_SECRET || '',
    callbackUrl:
      GOOGLE_AUTH_CALLBACK_URL || 'http://localhost:3000/auth/google/callback',
    allowedDomains: (GOOGLE_AUTH_ALLOWED_DOMAINS || '')
      .split(',')
      .map((d) => d.trim())
      .filter(Boolean),
    passwordLoginEnabled:
      GOOGLE_AUTH_PASSWORD_LOGIN_ENABLED?.toLowerCase() !== 'false',
  },
  gcs: {
    bucket: GCS_BUCKET || 'static-vision-tw-dev',
  },
  files: {
    baseUrl: FILES_BASE_URL || '/files',
    storagePath: FILES_STORAGE_PATH || 'public/files',
  },
  images: {
    baseUrl: IMAGES_BASE_URL || '/images',
    gcsBaseUrl: GCS_BASE_URL || 'https://statics-readr-tw-dev.readr.tw',
    storagePath: IMAGES_STORAGE_PATH || 'public/images',
  },
  invalidateCDNCacheServerURL: INVALID_CDN_CACHE_SERVER_URL,
}
