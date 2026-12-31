import { APP_SCHEME, zCurrency, zEmail, zId, zPassword, zPhone, zTimezone, type Session } from '@app/contract';
import { and, desc, eq, gt } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context';
import { sessions, users } from '../db/schema';
import { ApiError, invalid } from '../errors';
import { deleteAccount } from '../services/account';
import { signedOut } from '../services/auth';
import { profileFor } from './account';
import { params } from './util';

const COOKIE = 'refresh';
const zName = z.string().trim().min(1, 'Enter a name.').max(80);
const zNew = z.object({ currency: zCurrency.optional(), timezone: zTimezone.optional() });
const zCode = z.string().trim().regex(/^\d{4,8}$/, 'Enter the code from the message.');

/** "Chrome on Windows", for the list of signed-in devices. */
export function deviceLabel(req: FastifyRequest): string {
  const own = req.headers['x-device'];
  if (typeof own === 'string' && own.trim()) return own.replace(/[^\p{L}\p{N} ().,'-]/gu, '').trim().slice(0, 60) || 'Phone';
  const ua = req.headers['user-agent'] ?? '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const system = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  return system ? `${browser} on ${system}` : browser;
}

function sessionReply({ config }: Services) {
  const secure = config.apiUrl.startsWith('https://');
  const cookie = { path: '/v1/auth', httpOnly: true, secure, sameSite: 'lax' as const };
  return {
    /** Browsers get the refresh token in a cookie that scripts cannot read. Phones get it in the body and keep it encrypted. */
    send(req: FastifyRequest, reply: FastifyReply, s: Session) {
      if (req.headers['x-client'] !== 'web') return s;
      reply.setCookie(COOKIE, s.refreshToken!, { ...cookie, maxAge: 90 * 86400 });
      return { ...s, refreshToken: null };
    },
    clear: (reply: FastifyReply) => reply.clearCookie(COOKIE, cookie),
  };
}

export async function publicAuthRoutes(app: FastifyInstance, s: Services) {
  const { auth, config, google } = s;
  const out = sessionReply(s);
  const limit = (max: number) => ({ config: { rateLimit: { max: max * config.rateLimitScale, timeWindow: '1 minute' } } });

  app.post('/v1/auth/sign-up', limit(10), async (req, reply) => {
    const body = zNew.extend({ name: zName, email: zEmail, password: zPassword }).parse(req.body);
    return out.send(req, reply, await auth.start(await auth.signUp(body), deviceLabel(req), true));
  });
  app.post('/v1/auth/sign-in', limit(20), async (req, reply) => {
    const body = z.object({ email: zEmail, password: z.string().max(200) }).parse(req.body);
    return out.send(req, reply, await auth.start(await auth.signIn(body.email, body.password, req.ip), deviceLabel(req)));
  });
  app.post('/v1/auth/otp/send', limit(5), (req) => auth.sendCode(z.object({ phone: zPhone }).parse(req.body).phone, 'login'));
  app.post('/v1/auth/otp/verify', limit(20), async (req, reply) => {
    const body = zNew.extend({ challengeId: zId, code: zCode }).parse(req.body);
    const { userId, isNew } = await auth.phoneSignIn(body.challengeId, body.code, body);
    return out.send(req, reply, await auth.start(userId, deviceLabel(req), isNew));
  });
  // Generous, because a phone network can put thousands of people behind one address, and a token cannot be guessed.
  app.post('/v1/auth/refresh', limit(600), async (req, reply) => {
    const { refreshToken } = z.object({ refreshToken: z.string().max(300).optional() }).parse(req.body ?? {});
    const token = req.headers['x-client'] === 'web' ? req.cookies[COOKIE] : refreshToken;
    if (!token) throw signedOut();
    try {
      return out.send(req, reply, await auth.renew(token));
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) out.clear(reply);
      throw e;
    }
  });
  app.post('/v1/auth/password/forgot', limit(5), async (req) => {
    await auth.forgotPassword(z.object({ email: zEmail }).parse(req.body).email);
    return { ok: true };
  });
  app.post('/v1/auth/password/reset', limit(10), async (req) => {
    const { token, password } = z.object({ token: z.string().min(20).max(100), password: zPassword }).parse(req.body);
    await auth.resetPassword(token, password);
    return { ok: true };
  });

  if (!google) return;
  app.get('/v1/auth/google/start', limit(20), async (req, reply) => {
    const { to, path } = z.object({ to: z.enum(['web', 'app']), path: z.string().max(300).regex(/^\/(?!\/)/).default('/') }).parse(req.query);
    // The state is signed and short-lived. The cookie ties it to the browser that started, so nobody can be signed in to another person's account by a link.
    const nonce = crypto.randomUUID();
    reply.setCookie('google', nonce, { path: '/v1/auth/google', httpOnly: true, secure: config.apiUrl.startsWith('https://'), sameSite: 'lax', maxAge: 300 });
    return reply.redirect(google.startUrl(await auth.pass('google', { to, path, nonce })));
  });
  app.get('/v1/auth/google/callback', limit(20), async (req, reply) => {
    const q = z.object({ code: z.string().max(2000).optional(), state: z.string().max(2000) }).parse(req.query);
    const state = await auth.readPass('google', q.state);
    const home = state?.to === 'app' ? `${APP_SCHEME}://signed-in` : `${config.webUrl}/signed-in`;
    reply.clearCookie('google', { path: '/v1/auth/google' });
    if (!state || !q.code || state.nonce !== req.cookies.google) return reply.redirect(`${home}?error=1`);
    try {
      const { userId, isNew } = await auth.googleSignIn(await google.profile(q.code));
      const code = await auth.pass('finish', { sub: userId, new: String(isNew) });
      return await reply.redirect(`${home}?${new URLSearchParams({ code, path: state.path! })}`);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      return reply.redirect(`${home}?${new URLSearchParams({ error: e.message })}`);
    }
  });
  app.post('/v1/auth/google/finish', limit(20), async (req, reply) => {
    const pass = await auth.readPass('finish', z.object({ code: z.string().max(2000) }).parse(req.body).code);
    if (!pass) throw new ApiError(400, 'link_gone', 'Google sign-in took too long. Try again.');
    return out.send(req, reply, await auth.start(pass.sub!, deviceLabel(req), pass.new === 'true'));
  });
}

export async function accountSecurityRoutes(app: FastifyInstance, s: Services) {
  const { db, auth, bus, config } = s;
  const out = sessionReply(s);
  const limited = { config: { rateLimit: { max: 10 * config.rateLimitScale, timeWindow: '1 minute' } } };

  app.post('/v1/me/sign-out', async (req, reply) => {
    await auth.end(req.actor.id, req.actor.sessionId);
    out.clear(reply);
    return { ok: true };
  });
  app.get('/v1/me/devices', async (req) => (await db.select().from(sessions).where(and(eq(sessions.userId, req.actor.id), gt(sessions.expiresAt, new Date()))).orderBy(desc(sessions.lastUsedAt)).limit(100))
    .map((d) => ({ id: d.id, label: d.label, createdAt: d.createdAt, lastUsedAt: d.lastUsedAt, current: d.id === req.actor.sessionId })));
  app.delete('/v1/me/devices/:id', async (req) => {
    await auth.end(req.actor.id, params(req, 'id').id);
    return { ok: true };
  });
  app.post('/v1/me/devices/sign-out-others', async (req) => {
    await auth.end(req.actor.id, undefined, req.actor.sessionId);
    return { ok: true };
  });

  app.put('/v1/me/password', limited, async (req) => {
    await auth.setPassword(req.actor, z.object({ current: z.string().max(200).nullable(), email: zEmail.optional(), password: zPassword }).parse(req.body));
    return profileFor(db, req.actor.id);
  });
  app.post('/v1/me/phone/send', limited, async (req) => {
    const { phone } = z.object({ phone: zPhone }).parse(req.body);
    const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.phone, phone));
    if (taken) throw new ApiError(409, 'phone_taken', taken.id === req.actor.id ? 'That is already your number.' : 'That number is used by another account.');
    return auth.sendCode(phone, 'link', req.actor.id);
  });
  app.post('/v1/me/phone/verify', limited, async (req) => {
    const { challengeId, code } = z.object({ challengeId: zId, code: zCode }).parse(req.body);
    await auth.linkPhone(req.actor, challengeId, code);
    return profileFor(db, req.actor.id);
  });
  app.delete('/v1/me/phone', limited, async (req) => {
    const me = await profileFor(db, req.actor.id);
    // The app no longer asks for passwords, so one of those does not count as a way in.
    if (!me.hasGoogle) throw invalid('This number is how you sign in. You can change it, but not remove it.');
    await db.update(users).set({ phone: null }).where(eq(users.id, req.actor.id));
    return { ...me, phone: null };
  });

  app.post('/v1/me/delete/send', limited, async (req) => {
    const me = await profileFor(db, req.actor.id);
    if (!me.phone) throw invalid('This account has no phone number.');
    return auth.sendCode(me.phone, 'delete', req.actor.id);
  });
  app.post('/v1/me/delete', limited, async (req, reply) => {
    const body = z.object({ password: z.string().max(200).optional(), challengeId: zId.optional(), code: zCode.optional() }).parse(req.body);
    await auth.confirmDelete(req.actor, body);
    const touched = await deleteAccount(db, req.actor.id, 'self');
    auth.forget(req.actor.id);
    bus.account(req.actor.id);
    touched.forEach((id) => bus.group(id));
    out.clear(reply);
    return { ok: true };
  });
}
