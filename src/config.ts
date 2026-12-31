import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { APP_NAME, APP_SLUG } from '@app/contract';
import type { ImageKitSettings } from './services/imagekit';

/** The project folder, from both src/ and the built dist/. */
export const root = path.resolve(import.meta.dirname, '..');
/** APP_ENV=dev reads .env.dev and APP_ENV=prod reads .env.prod. Without that file, or without APP_ENV, it is .env. */
const envFile = [`.env.${process.env.APP_ENV}`, '.env'].map((name) => path.join(root, name)).find((file) => existsSync(file));
if (!process.env.VITEST && envFile) process.loadEnvFile(envFile);

export const APP_ENVS = ['dev', 'prod'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

export interface Config {
  appEnv: AppEnv;
  port: number;
  apiUrl: string;
  webUrl: string;
  extraOrigins: string[];
  databaseUrl: string;
  dbPool: number;
  secret: string;
  /** Receipt photos, when they are kept on this server instead of ImageKit. */
  uploadDir: string;
  imageKit: ImageKitSettings | null;
  smtpUrl: string | null;
  mailFrom: string;
  /** Code Implants Messaging. Without a key, development uses the code 123456 and production has no phone sign-in. */
  messaging: { apiKey: string; baseUrl: string | undefined } | null;
  /** Nexus version control, analytics and support details, passed on to the app. */
  nexus: { url: string; appKey: string } | null;
  support: { whatsapp: string | null; email: string | null; phone: string | null };
  /** What Nexus sends to read this app's users. Without it the admin routes do not exist. */
  adminToken: string | null;
  google: { clientId: string; clientSecret: string } | null;
  /** Firebase, for notifications on phones. Without it they stay inside the app. */
  firebase: { projectId: string; clientEmail: string; privateKey: string } | null;
  ratesUrl: string | null;
  /** Raises the limits for automated tests. Ignored in production. */
  rateLimitScale: number;
  /** True on every server, dev too: it is on the internet, so it follows the same rules as prod. False on your own computer. */
  production: boolean;
  logger: boolean;
  /** Turn off on all but one server if you would rather not have every process check for due work. */
  jobs: boolean;
}

/** The key file from the Firebase console: where it is, or what is in it. */
function readAccount(value: string): NonNullable<Config['firebase']> {
  try {
    const a = JSON.parse(value.trim().startsWith('{') ? value : readFileSync(path.resolve(root, value), 'utf8')) as Record<string, unknown>;
    if (typeof a.project_id === 'string' && typeof a.client_email === 'string' && typeof a.private_key === 'string') return { projectId: a.project_id, clientEmail: a.client_email, privateKey: a.private_key };
  } catch { /* said below, without showing any of the key */ }
  throw new Error('FIREBASE_SERVICE_ACCOUNT must be the path of the service account key file (.json) from the Firebase console.');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const appEnv = (env.APP_ENV || (env.NODE_ENV === 'production' ? 'prod' : 'dev')) as AppEnv;
  if (!APP_ENVS.includes(appEnv)) throw new Error(`APP_ENV must be ${APP_ENVS.join(' or ')} (got "${appEnv}").`);
  const production = env.NODE_ENV === 'production' || appEnv === 'prod';
  const secret = env.APP_SECRET;
  if (!secret || secret.length < 32) throw new Error('APP_SECRET is missing or shorter than 32 characters. Run "npm run dev" once to create .env, or copy .env.example.');
  if (env.ADMIN_SERVICE_TOKEN && env.ADMIN_SERVICE_TOKEN.length < 24) throw new Error('ADMIN_SERVICE_TOKEN must have at least 24 characters.');
  if (production && !env.DATABASE_URL) throw new Error('DATABASE_URL is missing.');
  if (production && (!env.WEB_URL || !env.API_URL)) throw new Error('WEB_URL and API_URL are needed in production.');
  if (appEnv === 'prod' && env.MESSAGING_API_KEY?.startsWith('sk_test_')) throw new Error('MESSAGING_API_KEY is a test key, so nobody would get a sign-in code. Prod needs an sk_live_ key.');
  if (!env.IMAGEKIT_PRIVATE_KEY !== !env.IMAGEKIT_URL_ENDPOINT) throw new Error('ImageKit needs both IMAGEKIT_PRIVATE_KEY and IMAGEKIT_URL_ENDPOINT.');
  const port = Number(env.PORT ?? 4003);
  return {
    appEnv,
    port,
    apiUrl: (env.API_URL ?? `http://localhost:${port}`).replace(/\/$/, ''),
    webUrl: (env.WEB_URL ?? 'http://localhost:8083').replace(/\/$/, ''),
    extraOrigins: (env.EXTRA_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    databaseUrl: env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5435/expense_manager',
    dbPool: Number(env.DB_POOL ?? 10),
    secret,
    uploadDir: path.resolve(root, env.UPLOAD_DIR ?? '.data/uploads'),
    imageKit: env.IMAGEKIT_PRIVATE_KEY && env.IMAGEKIT_URL_ENDPOINT
      ? { privateKey: env.IMAGEKIT_PRIVATE_KEY, urlEndpoint: env.IMAGEKIT_URL_ENDPOINT.replace(/\/+$/, ''), folder: `${appEnv}/${env.IMAGEKIT_STORAGE_APP || APP_SLUG}` } : null,
    smtpUrl: env.SMTP_URL || null,
    mailFrom: env.MAIL_FROM ?? `${APP_NAME} <no-reply@${APP_SLUG}.local>`,
    messaging: env.MESSAGING_API_KEY ? { apiKey: env.MESSAGING_API_KEY, baseUrl: env.MESSAGING_BASE_URL || undefined } : null,
    nexus: env.NEXUS_APP_API_KEY ? { url: (env.NEXUS_API_URL ?? 'https://api.nexus.codeimplants.com').replace(/\/$/, ''), appKey: env.NEXUS_APP_API_KEY } : null,
    support: { whatsapp: env.SUPPORT_WHATSAPP || null, email: env.SUPPORT_EMAIL || null, phone: env.SUPPORT_PHONE || null },
    adminToken: env.ADMIN_SERVICE_TOKEN || null,
    google: env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET } : null,
    firebase: env.FIREBASE_SERVICE_ACCOUNT ? readAccount(env.FIREBASE_SERVICE_ACCOUNT) : null,
    ratesUrl: env.RATES_URL === 'off' ? null : env.RATES_URL || 'https://open.er-api.com/v6/latest/USD',
    rateLimitScale: production ? 1 : Number(env.RATE_LIMIT_SCALE ?? 1),
    production,
    logger: env.LOG !== 'off',
    jobs: env.JOBS !== 'off',
  };
}
