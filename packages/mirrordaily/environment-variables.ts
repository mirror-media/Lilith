import { ACL } from './type'

const {
  IS_UI_DISABLED,
  ACCESS_CONTROL_STRATEGY,
  PREVIEW_SERVER_ORIGIN,
  PREVIEW_SERVER_PATH,
  DASHBOARD_SERVER_ORIGIN,
  DASHBOARD_SERVER_PATH,
  DASHBOARD_SERVER_USE_ID_TOKEN,
  TRAFFIC_DASHBOARD_ENABLED,
  DATABASE_PROVIDER,
  DATABASE_URL,
  SESSION_SECRET,
  SESSION_MAX_AGE,
  GCS_BUCKET,
  GCS_PUBLIC_HOST,
  FILES_BASE_URL,
  FILES_STORAGE_PATH,
  IMAGES_BASE_URL,
  IMAGES_STORAGE_PATH,
  VIDEOS_BASE_URL,
  VIDEOS_STORAGE_PATH,
  LOCK_DURATION,
  IS_CACHE_ENABLED,
  REDIS_SERVER,
  CACHE_IDENTIFIER,
  CACHE_CONNECT_TIMEOUT,
  CACHE_MAXAGE,
  DATA_SERVICE_API,
  TOPIC_SERVICE_API,
  AUTO_TAGGING,
  INVALID_CDN_CACHE_SERVER_URL,
  YOUTUBE_API_KEY,
  TOPIC_SERVICE_URL,
  PROMOTE_TOPIC_SERVICE_URL,
  PROJECT_ID,
  LOCATION,
  COPY_QUEUE_NAME,
  IMAGE_PROCESSOR_URL,
  SCHEDULER_KEY,
  IMAGE_COPY_ON_UPLOAD_ENABLED,
  GOOGLE_AUTH_CLIENT_ID,
  GOOGLE_AUTH_CLIENT_SECRET,
  GOOGLE_AUTH_CALLBACK_URL,
  GOOGLE_AUTH_ALLOWED_DOMAINS,
  GOOGLE_AUTH_PASSWORD_LOGIN_ENABLED,
} = process.env

enum DatabaseProvider {
  Sqlite = 'sqlite',
  Postgres = 'postgresql',
}

const cacheMaxAge = Number(CACHE_MAXAGE)
const cacheConnectTimeout = Number(CACHE_CONNECT_TIMEOUT)

export default {
  isUIDisabled: IS_UI_DISABLED === 'true',
  accessControlStrategy: ACCESS_CONTROL_STRATEGY || ACL.CMS, // the value could be one of 'cms', 'gql' or 'preview'
  previewServer: {
    origin: PREVIEW_SERVER_ORIGIN || 'http://localhost:3001',
    path: PREVIEW_SERVER_PATH || '/preview-server',
  },
  dashboardServer: {
    origin:
      DASHBOARD_SERVER_ORIGIN ||
      'https://traffic-analytics-web-dev-151209114015.asia-east1.run.app',
    path: DASHBOARD_SERVER_PATH || '/dashboard',
    useIdToken: DASHBOARD_SERVER_USE_ID_TOKEN?.toLowerCase() === 'true',
  },
  trafficDashboardEnabled: TRAFFIC_DASHBOARD_ENABLED?.toLowerCase() === 'true',
  database: {
    provider:
      DATABASE_PROVIDER === 'sqlite'
        ? DatabaseProvider.Sqlite
        : DatabaseProvider.Postgres,
    url:
      DATABASE_URL || 'postgres://username:password@localhost:5432/mirrordaily',
  },
  session: {
    secret:
      SESSION_SECRET ||
      'default_session_secret_and_it_should_be_more_than_32_characters',
    maxAge:
      (typeof SESSION_MAX_AGE === 'string' && parseInt(SESSION_MAX_AGE)) ||
      60 * 60 * 24 * 1, // 1 days
  },
  googleAuth: {
    // A blank value must read as "not configured": the mini-app throws on an
    // empty clientId, which would otherwise take the whole CMS down at boot.
    isEnabled: !!GOOGLE_AUTH_CLIENT_ID?.trim(),
    clientId: GOOGLE_AUTH_CLIENT_ID?.trim() || '',
    clientSecret: GOOGLE_AUTH_CLIENT_SECRET || '',
    callbackUrl:
      GOOGLE_AUTH_CALLBACK_URL || 'http://localhost:3003/auth/google/callback',
    allowedDomains: (GOOGLE_AUTH_ALLOWED_DOMAINS || '')
      .split(',')
      .map((d) => d.trim())
      .filter(Boolean),
    passwordLoginEnabled:
      GOOGLE_AUTH_PASSWORD_LOGIN_ENABLED?.toLowerCase() !== 'false',
  },
  gcs: {
    bucket: GCS_BUCKET || 'static-vision-tw-dev',
    // Host used in public file URLs; defaults to the bucket name (domain-named buckets).
    publicHost: GCS_PUBLIC_HOST || GCS_BUCKET || 'static-vision-tw-dev',
  },
  files: {
    baseUrl: FILES_BASE_URL || '/files',
    storagePath: FILES_STORAGE_PATH || 'public/files',
  },
  images: {
    baseUrl: IMAGES_BASE_URL || '/images',
    storagePath: IMAGES_STORAGE_PATH || 'public/images',
  },
  videos: {
    baseUrl: VIDEOS_BASE_URL || '/video-files',
    storagePath: VIDEOS_STORAGE_PATH || 'public/video-files',
  },
  lockDuration:
    (typeof LOCK_DURATION === 'string' && parseInt(LOCK_DURATION)) || 10,
  cache: {
    isEnabled: IS_CACHE_ENABLED === 'true',
    identifier: CACHE_IDENTIFIER ?? 'weekly-cms',
    url: REDIS_SERVER ?? '',
    connectTimeOut: Number.isNaN(cacheConnectTimeout)
      ? 1000 * 10
      : cacheConnectTimeout, // unit: millisecond
    maxAge: Number.isNaN(cacheMaxAge) ? 60 : cacheMaxAge, // unit: second
  },
  dataServiceApi: DATA_SERVICE_API,
  topicServiceApi: TOPIC_SERVICE_API,
  topicServiceUrl: TOPIC_SERVICE_URL,
  promoteTopicServiceUrl: PROMOTE_TOPIC_SERVICE_URL,
  autotagging: AUTO_TAGGING || 'false',
  invalidateCDNCacheServerURL: INVALID_CDN_CACHE_SERVER_URL,
  youtube: {
    apiKey: YOUTUBE_API_KEY,
  },
  projectID: PROJECT_ID || 'mirrordaily',
  location: LOCATION || 'asia-east1',
  copyQueueName: COPY_QUEUE_NAME || 'image-copy-retry-dev',
  imageProcessor: {
    url: IMAGE_PROCESSOR_URL || '',
    schedulerKey: SCHEDULER_KEY || '',
  },
  imageCopyOnUploadEnabled: IMAGE_COPY_ON_UPLOAD_ENABLED === 'true',
}
