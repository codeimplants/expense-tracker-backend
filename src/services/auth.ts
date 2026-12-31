import { APP_NAME, uuidv7, type Session } from '@app/contract';
import createJwtUtils from '@codeimplants/authkit/dist/utils/jwtUtils.js';
import { and, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Config } from '../config';
import type { Actor } from '../context';
import { isTaken, type Db } from '../db';
import { emailTokens, otpChallenges, sessions, users } from '../db/schema';
import { ApiError, invalid } from '../errors';
import type { GoogleProfile } from './google';
import { clearTries, limitTries } from './limits';
import type { Mailer } from './mailer';
import type { CodeCheck, OtpSender } from './otp';
import { checkPassword, hashPassword } from './passwords';
import { hashToken, newToken } from './tokens';

const ACCESS_SECONDS = 15 * 60;
const SESSION_DAYS = 90;
/** How long the token before the current one still works, for a phone that lost its connection while renewing. */
const GRACE_MS = 24 * 3600_000;
const REMEMBER_MS = 30_000;
const CODE_TEXT: Record<Exclude<CodeCheck, { ok: true }>['reason'], string> = {
  wrong_code: 'That code is not right.', expired: 'That code has expired. Ask for a new one.', already_used: 'That code was already used. Ask for a new one.',
  attempts_exhausted: 'Too many wrong codes. Ask for a new one.', no_longer_valid: 'A newer code was sent. Use that one.', not_found: 'That code has expired. Ask for a new one.',
};
export const signedOut = () => new ApiError(401, 'signed_out', 'Sign in to continue.');
export interface NewPerson {
  currency?: string | undefined;
  timezone?: string | undefined;
}
type Purpose = 'login' | 'link' | 'delete';

/**
 * Sign-in by email and password, by a code sent to a phone, or with Google. All three lead to one account,
 * and a person can stay signed in on several devices.
 *
 * Access tokens are short-lived and checked without a database read. Refresh tokens are replaced each time they
 * are used. A copy of an old one ends that session, so a stolen token is noticed.
 */
export function createAuth({ config, db, mailer, otp, onChange }: { config: Config; db: Db; mailer: Mailer; otp: OtpSender | null; onChange: (userId: string) => void }) {
  const keyFor = (use: string) => createHmac('sha256', config.secret).update(use).digest('hex');
  const refreshKey = keyFor('refresh');
  const jwt = createJwtUtils({ jwtAccessSecret: keyFor('access'), jwtAccessExpiresIn: `${ACCESS_SECONDS}s`, jwtRefreshSecret: keyFor('short'), jwtRefreshExpiresIn: '5m' });
  const times = (n: number) => n * config.rateLimitScale;

  // ---- Who is asking ----
  const known = new Map<string, { actor: Actor; until: number }>();
  /** Forgets what this process remembers about a person. The live bus calls it on every server. */
  const forget = (userId: string) => { for (const [k, v] of known) if (v.actor.id === userId) known.delete(k); };

  async function authenticate(token: string): Promise<Actor> {
    const claims = await jwt.verifyAccessToken(token).catch(() => { throw signedOut(); }) as { sub?: string; sid?: string };
    if (!claims.sub || !claims.sid) throw signedOut();
    const cached = known.get(claims.sid);
    if (cached && cached.until > Date.now()) return cached.actor;
    const [row] = await db.select({ id: users.id, name: users.name }).from(sessions).innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.id, claims.sid), eq(sessions.userId, claims.sub), gt(sessions.expiresAt, new Date())));
    if (!row) throw signedOut();
    if (known.size > 20_000) known.clear();
    const actor = { ...row, sessionId: claims.sid };
    known.set(claims.sid, { actor, until: Date.now() + REMEMBER_MS });
    return actor;
  }

  // ---- Sessions ----
  const sign = (id: string, counter: number) => `${id}.${counter}.${createHmac('sha256', refreshKey).update(`${id}.${counter}`).digest('base64url')}`;
  const access = async (userId: string, sid: string) => ({ accessToken: await jwt.generateAccessToken({ sub: userId, sid } as never), expiresIn: ACCESS_SECONDS });
  const until = () => new Date(Date.now() + SESSION_DAYS * 86400_000);

  async function start(userId: string, label: string, isNew = false): Promise<Session> {
    const id = uuidv7();
    await db.insert(sessions).values({ id, userId, label, expiresAt: until() });
    return { ...(await access(userId, id)), refreshToken: sign(id, 0), isNew };
  }
  async function renew(token: string): Promise<Session> {
    const [id = '', count = '', mac = ''] = token.split('.');
    const counter = Number(count);
    const want = Buffer.from(sign(id, counter));
    const got = Buffer.from(`${id}.${count}.${mac}`);
    if (!/^[0-9a-f-]{36}$/.test(id) || !Number.isInteger(counter) || want.length !== got.length || !timingSafeEqual(want, got)) throw signedOut();
    const now = new Date();
    const [next] = await db.update(sessions).set({ counter: counter + 1, rotatedAt: now, lastUsedAt: now, expiresAt: until() })
      .where(and(eq(sessions.id, id), eq(sessions.counter, counter), gt(sessions.expiresAt, now))).returning();
    if (next) return { ...(await access(next.userId, id)), refreshToken: sign(id, next.counter), isNew: false };
    const [row] = await db.select().from(sessions).where(and(eq(sessions.id, id), gt(sessions.expiresAt, now)));
    if (!row) throw signedOut();
    // Two tabs renewed at once, or the reply to the last renewal never arrived: hand out the current token again.
    if (counter === row.counter - 1 && now.getTime() - row.rotatedAt.getTime() < GRACE_MS) return { ...(await access(row.userId, id)), refreshToken: sign(id, row.counter), isNew: false };
    await end(row.userId, id);
    throw signedOut();
  }
  async function end(userId: string, only?: string, except?: string): Promise<void> {
    await db.delete(sessions).where(and(eq(sessions.userId, userId), only ? eq(sessions.id, only) : undefined, except ? ne(sessions.id, except) : undefined));
    forget(userId);
    onChange(userId);
  }

  // ---- Codes ----
  async function sendCode(phone: string, purpose: Purpose, userId?: string) {
    if (!otp) throw new ApiError(503, 'phone_off', 'Signing in with a phone number is not set up on this server.');
    await limitTries(db, `otp:${phone}`, times(6), 3600, 'Too many codes were sent to this number. Wait an hour and try again.');
    const sent = await otp.send({ phone, purpose: purpose === 'delete' ? 'account_deletion' : 'login', ...(userId ? { userId } : {}) });
    const id = uuidv7();
    await db.insert(otpChallenges).values({ id, phone, purpose, userId: userId ?? null, providerId: sent.providerId, expiresAt: sent.expiresAt });
    return { challengeId: id, expiresAt: sent.expiresAt, resendAfter: sent.resendAfter, devCode: config.production ? null : sent.devCode };
  }
  /** Returns the number that the code proves someone has. Each challenge works once. */
  async function checkCode(challengeId: string, code: string, purpose: Purpose, userId?: string): Promise<string> {
    const [c] = await db.select().from(otpChallenges).where(eq(otpChallenges.id, challengeId));
    if (!otp || !c || c.purpose !== purpose || c.usedAt || c.userId !== (userId ?? null)) throw new ApiError(422, 'bad_code', CODE_TEXT.not_found);
    await limitTries(db, `code:${challengeId}`, times(10), 3600);
    const r = await otp.check(c.providerId, code);
    if (!r.ok) throw new ApiError(422, r.reason === 'wrong_code' ? 'wrong_code' : 'bad_code', r.left !== null && r.left > 0 ? `${CODE_TEXT[r.reason]} You have ${r.left} ${r.left === 1 ? 'try' : 'tries'} left.` : r.left === 0 ? CODE_TEXT.attempts_exhausted : CODE_TEXT[r.reason]);
    const [used] = await db.update(otpChallenges).set({ usedAt: new Date() }).where(and(eq(otpChallenges.id, c.id), isNull(otpChallenges.usedAt))).returning();
    if (!used) throw new ApiError(422, 'bad_code', CODE_TEXT.already_used);
    return c.phone;
  }

  const fresh = (p: NewPerson) => ({ ...(p.currency ? { defaultCurrency: p.currency } : {}), ...(p.timezone ? { timezone: p.timezone } : {}) });
  const emailTaken = () => new ApiError(409, 'email_taken', 'That email already has an account. Sign in instead.');

  return {
    authenticate, forget, start, renew, end, sendCode, checkCode,

    async signUp(p: { name: string; email: string; password: string } & NewPerson): Promise<string> {
      const id = uuidv7();
      await db.insert(users).values({ id, name: p.name, email: p.email, passwordHash: await hashPassword(p.password), ...fresh(p) })
        .catch((e: unknown) => { throw isTaken(e) ? emailTaken() : e; });
      return id;
    },
    async signIn(email: string, password: string, ip: string): Promise<string> {
      // The first limit stops guessing. The second is loose, so nobody can lock another person out for long.
      const key = `in:${email}:${ip}`;
      await limitTries(db, key, times(10), 900);
      await limitTries(db, `in:${email}`, times(100), 900);
      const [u] = await db.select({ id: users.id, hash: users.passwordHash }).from(users).where(eq(users.email, email));
      if (!(await checkPassword(password, u?.hash ?? null))) throw new ApiError(401, 'bad_password', 'The email or password is not right.');
      await clearTries(db, key);
      return u!.id;
    },
    async phoneSignIn(challengeId: string, code: string, p: NewPerson): Promise<{ userId: string; isNew: boolean }> {
      const phone = await checkCode(challengeId, code, 'login');
      const [made] = await db.insert(users).values({ id: uuidv7(), name: `Member ${phone.slice(-4)}`, phone, ...fresh(p) }).onConflictDoNothing().returning({ id: users.id });
      if (made) return { userId: made.id, isNew: true };
      const [u] = await db.select({ id: users.id }).from(users).where(eq(users.phone, phone));
      return { userId: u!.id, isNew: false };
    },
    async googleSignIn(g: GoogleProfile): Promise<{ userId: string; isNew: boolean }> {
      if (!g.emailVerified) throw new ApiError(403, 'google_unverified', 'Google has not confirmed that email address, so it cannot be used here.');
      const [linked] = await db.select({ id: users.id }).from(users).where(eq(users.googleId, g.googleId));
      if (linked) return { userId: linked.id, isNew: false };
      const [same] = await db.select().from(users).where(eq(users.email, g.email));
      if (same && same.emailVerifiedAt === null && same.phone) {
        // The address was typed into a phone account and never confirmed. Its real owner gets an account of their own.
        await db.update(users).set({ email: null, passwordHash: null }).where(eq(users.id, same.id));
      } else if (same) {
        // Whoever set a password before this address was confirmed may not own it, so that password stops working.
        const isOwner = same.emailVerifiedAt !== null;
        await db.update(users).set({ googleId: g.googleId, emailVerifiedAt: same.emailVerifiedAt ?? new Date(), ...(isOwner ? {} : { passwordHash: null }) }).where(eq(users.id, same.id));
        if (!isOwner) await end(same.id);
        return { userId: same.id, isNew: false };
      }
      const id = uuidv7();
      await db.insert(users).values({ id, name: g.name.trim().slice(0, 80) || 'Me', email: g.email, emailVerifiedAt: new Date(), googleId: g.googleId });
      return { userId: id, isNew: true };
    },

    /** Says the same whether or not the address has an account. */
    async forgotPassword(email: string): Promise<void> {
      await limitTries(db, `forgot:${email}`, times(5), 3600);
      const [u] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
      if (!u) return;
      const token = newToken();
      await db.insert(emailTokens).values({ tokenHash: hashToken(token), userId: u.id, expiresAt: new Date(Date.now() + 3600_000) });
      await mailer.send({
        to: email, subject: `Reset your ${APP_NAME} password`,
        text: `Open this link to choose a new password. It works once, for one hour.\n\n${config.webUrl}/reset-password?token=${token}\n\nIf you did not ask for this, you can ignore this email. Your password has not changed.`,
      });
    },
    /** Works once. Every device is signed out, and other links that were sent stop working. */
    async resetPassword(token: string, password: string): Promise<void> {
      const passwordHash = await hashPassword(password);
      const userId = await db.transaction(async (tx) => {
        const [t] = await tx.delete(emailTokens).where(and(eq(emailTokens.tokenHash, hashToken(token)), gt(emailTokens.expiresAt, new Date()))).returning();
        if (!t) throw new ApiError(400, 'link_gone', 'This link has expired or was already used. Ask for a new one.');
        await tx.update(users).set({ passwordHash, emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, now())`, updatedAt: new Date() }).where(eq(users.id, t.userId));
        await tx.delete(emailTokens).where(eq(emailTokens.userId, t.userId));
        return t.userId;
      });
      await end(userId);
    },
    /** Adds an email and password to an account made with a phone number, or changes them. */
    async setPassword(actor: Actor, p: { current: string | null; email?: string | undefined; password: string }): Promise<void> {
      const [u] = await db.select().from(users).where(eq(users.id, actor.id));
      if (u!.passwordHash) {
        await limitTries(db, `pw:${actor.id}`, times(10), 900);
        if (!(await checkPassword(p.current ?? '', u!.passwordHash))) throw new ApiError(422, 'bad_password', 'Your current password is not right.');
      }
      const email = p.email ?? u!.email;
      if (!email) throw invalid('Enter an email address to sign in with.');
      await db.update(users).set({ email, passwordHash: await hashPassword(p.password), updatedAt: new Date(), ...(email === u!.email ? {} : { emailVerifiedAt: null }) }).where(eq(users.id, actor.id))
        .catch((e: unknown) => { throw isTaken(e) ? new ApiError(409, 'email_taken', 'That email is used by another account.') : e; });
      await end(actor.id, undefined, actor.sessionId);
    },
    async linkPhone(actor: Actor, challengeId: string, code: string): Promise<void> {
      const phone = await checkCode(challengeId, code, 'link', actor.id);
      await db.update(users).set({ phone, updatedAt: new Date() }).where(eq(users.id, actor.id))
        .catch((e: unknown) => { throw isTaken(e) ? new ApiError(409, 'phone_taken', 'That number is used by another account.') : e; });
    },
    /** Deleting an account needs a code sent to its phone, or its password. An account with only Google has neither, and needs no more than being signed in. */
    async confirmDelete(actor: Actor, p: { password?: string | undefined; challengeId?: string | undefined; code?: string | undefined }): Promise<void> {
      const [u] = await db.select().from(users).where(eq(users.id, actor.id));
      if (u!.phone && otp && p.challengeId && p.code) {
        const phone = await checkCode(p.challengeId, p.code, 'delete', actor.id);
        if (phone !== u!.phone) throw new ApiError(422, 'bad_code', CODE_TEXT.not_found);
      } else if (u!.passwordHash) {
        await limitTries(db, `pw:${actor.id}`, times(10), 900);
        if (!(await checkPassword(p.password ?? '', u!.passwordHash))) throw new ApiError(422, 'bad_password', 'That password is not right.');
      } else if (u!.phone && otp) throw invalid('Enter the code sent to your phone.');
    },

    // ---- Short-lived passes ----
    /** Lets a WebSocket connect, or Google sign-in return, without putting an access token in an address. */
    pass: (use: string, data: Record<string, string>) => jwt.generateRefreshToken({ use, ...data } as never),
    async readPass(use: string, token: string): Promise<Record<string, string> | null> {
      const claims = (await jwt.verifyRefreshToken(token).catch(() => null)) as Record<string, string> | null;
      return claims?.use === use ? claims : null;
    },
  };
}
export type Auth = ReturnType<typeof createAuth>;
