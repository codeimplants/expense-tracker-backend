import { LIMITS, RuleError } from '@app/contract';
import { MoneyError } from '@app/money';
import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import etag from '@fastify/etag';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { sql } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import type { Services } from './context';
import { ApiError } from './errors';
import { accountRoutes } from './routes/account';
import { adminRoutes } from './routes/admin';
import { accountSecurityRoutes, publicAuthRoutes } from './routes/auth';
import { expenseRoutes } from './routes/expenses';
import { fileRoutes } from './routes/files';
import { groupRoutes } from './routes/groups';
import { inviteRoutes } from './routes/invites';
import { joiningRoutes } from './routes/joining';
import { khataRoutes } from './routes/khata';
import { liveSplitRoutes, publicLiveSplitRoutes } from './routes/live-splits';
import { peopleRoutes } from './routes/people';
import { publicPageRoutes } from './routes/public-page';
import { recurringRoutes } from './routes/recurring';
import { reportRoutes } from './routes/reports';
import { signedOut } from './services/auth';

// Money is a bigint in code and text in JSON. This lets JSON.stringify do it, without copying every reply first.
(BigInt.prototype as unknown as { toJSON(): string }).toJSON = function toJSON(this: bigint) { return this.toString(); };

export async function buildApp(s: Services): Promise<FastifyInstance> {
  const { config } = s;
  const app = Fastify({
    logger: config.logger ? { level: 'warn', redact: ['req.headers.authorization', 'req.headers.cookie'] } : false,
    bodyLimit: 1024 * 1024,
    trustProxy: config.production ? 'loopback' : false,
    keepAliveTimeout: 65_000, // longer than nginx keeps its side open, so it never reuses a connection that just closed
  });
  const origins = new Set([config.webUrl, ...config.extraOrigins]);

  app.setReplySerializer((payload) => JSON.stringify(payload));
  app.setErrorHandler((error, req, reply) => {
    const fail = (status: number, code: string, message: string, details: unknown = null) => reply.code(status).send({ error: { code, message, details } });
    if (error instanceof ApiError) {
      const wait = (error.details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds;
      if (wait) reply.header('retry-after', wait);
      return fail(error.status, error.code, error.message, error.details);
    }
    if (error instanceof MoneyError || error instanceof RuleError) return fail(422, error.code, error.message);
    if (error instanceof ZodError) {
      const issue = error.issues[0];
      return fail(400, 'invalid', issue?.message ?? 'Check the form and try again.', { path: issue?.path.join('.') });
    }
    const e = error as { statusCode?: number; code?: string; message?: string };
    if (e.statusCode === 429) return fail(429, 'too_many', 'Too many tries. Wait a minute and try again.');
    if (e.code === 'FST_REQ_FILE_TOO_LARGE') return fail(413, 'too_large', 'That photo is over 8 MB. Choose a smaller one.');
    if (e.statusCode && e.statusCode < 500) return fail(e.statusCode, e.code ?? 'bad_request', e.message ?? 'Bad request.');
    req.log.error(error);
    if (!config.logger) console.error(error);
    return fail(500, 'server_error', 'Something went wrong on our side. Your data was not changed.');
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'not_found', message: 'Not found.', details: null } }));

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'same-site' } });
  await app.register(cors, {
    origin: (origin, done) => done(null, !origin || origins.has(origin)),
    credentials: true, methods: ['GET', 'POST', 'PUT', 'DELETE'], allowedHeaders: ['content-type', 'authorization', 'x-client', 'x-device', 'if-none-match'], exposedHeaders: ['etag', 'retry-after'], maxAge: 7200,
  });
  await app.register(cookie);
  await app.register(rateLimit, { global: true, max: 3000 * config.rateLimitScale, timeWindow: '1 minute' });
  // An unchanged list costs a 304 with no body. A changed one is sent compressed.
  await app.register(etag, { weak: true });
  await app.register(compress, { threshold: 1024, encodings: ['br', 'gzip'], brotliOptions: { params: { 1: 4 } } });
  await app.register(multipart, { limits: { fileSize: LIMITS.attachmentBytes, files: 1, fields: 5 } });
  await app.register(websocket, { options: { maxPayload: 1024 } });
  // Browsers must not use a page from another site to renew or change anything.
  app.addHook('onRequest', async (req) => {
    const { origin } = req.headers;
    if (origin && req.method !== 'GET' && !origins.has(origin)) throw new ApiError(403, 'bad_origin', 'This site may not use the API.');
  });

  /** Answers only when the database does, so monitoring notices when it is down. */
  app.get('/health', { config: { rateLimit: false } }, async (_req, reply) => {
    try {
      await s.db.execute(sql`select 1`);
      return { ok: true, status: 'ok', database: 'ok' };
    } catch {
      return reply.code(503).send({ ok: false, status: 'down', database: 'down' });
    }
  });
  app.get('/v1/config', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=300');
    return {
      google: s.google !== null, email: s.mailer.configured, phone: s.otp !== null, push: s.push.enabled, rates: s.rates.enabled, webUrl: config.webUrl,
      platform: { nexusUrl: config.nexus?.url ?? null, nexusKey: config.nexus?.appKey ?? null, support: config.support },
    };
  });

  await app.register(async (open) => {
    await publicAuthRoutes(open, s);
    await publicLiveSplitRoutes(open, s);
    await publicPageRoutes(open, s);
    open.get('/v1/live', { websocket: true }, async (socket, req) => {
      const pass = await s.auth.readPass('live', (req.query as { ticket?: string }).ticket ?? '');
      if (!pass) return socket.close(4401, 'Sign in again');
      const off = s.bus.connect(pass.sub!, (text) => { if (socket.readyState === 1) socket.send(text); });
      // Closes connections whose phone has gone, and keeps the others open through proxies.
      let alive = true;
      const beat = setInterval(() => {
        if (!alive) return socket.terminate();
        alive = false;
        socket.ping();
      }, 30_000);
      const stop = () => { clearInterval(beat); off(); };
      socket.on('pong', () => { alive = true; });
      socket.on('close', stop);
      socket.on('error', stop);
    });
  });
  await app.register((admin) => adminRoutes(admin, s));

  // Everything below needs a signed-in user.
  await app.register(async (priv) => {
    priv.decorateRequest('actor', null as never);
    priv.addHook('onRequest', async (req) => {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      if (!token) throw signedOut();
      req.actor = await s.auth.authenticate(token);
    });
    for (const routes of [accountRoutes, accountSecurityRoutes, groupRoutes, expenseRoutes, inviteRoutes, joiningRoutes, peopleRoutes, fileRoutes, recurringRoutes, khataRoutes, liveSplitRoutes, reportRoutes]) await routes(priv, s);
  });
  return app;
}
