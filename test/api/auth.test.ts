import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { sessions, users } from '../../src/db/schema';
import type { GoogleProfile } from '../../src/services/google';
import { setup, type Json } from './helpers';

let profile: GoogleProfile = { googleId: 'g1', email: 'gina@example.com', emailVerified: true, name: 'Gina' };
const google = { startUrl: (state: string) => `https://accounts.example/?state=${encodeURIComponent(state)}`, profile: async () => profile };
const ctx = setup('auth', { google });
const post = (url: string, payload: object = {}, headers: Record<string, string> = {}) => ctx.app.inject({ method: 'POST', url: `/v1/auth/${url}`, payload, headers });
const phoneIn = async (phone: string, code = '123456') => {
  const sent = (await post('otp/send', { phone })).json();
  return post('otp/verify', { challengeId: sent.challengeId, code });
};

describe('phone and code', () => {
  it('makes an account the first time and signs in to it the next', async () => {
    const sent = await post('otp/send', { phone: '98765 43210' });
    expect(sent.json()).toMatchObject({ devCode: '123456' });
    const { challengeId } = sent.json();
    const wrong = await post('otp/verify', { challengeId, code: '000000' });
    expect([wrong.statusCode, wrong.json().error.code, wrong.json().error.message]).toEqual([422, 'wrong_code', 'That code is not right. You have 4 tries left.']);
    const first = await post('otp/verify', { challengeId, code: '123456', currency: 'USD', timezone: 'America/New_York' });
    expect([first.statusCode, first.json().isNew]).toEqual([200, true]);
    expect((await post('otp/verify', { challengeId, code: '123456' })).statusCode).toBe(422); // a code works once
    const me = (await ctx.as(first.json().accessToken).get('/v1/me')).body;
    expect(me).toMatchObject({ phone: '+919876543210', name: 'Member 3210', email: null, hasPassword: false, defaultCurrency: 'USD', timezone: 'America/New_York' });
    const again = (await phoneIn('+91 98765-43210')).json();
    expect(again.isNew).toBe(false);
    expect((await ctx.as(again.accessToken).get('/v1/me')).body.userId).toBe(me.userId);
  });
  it('refuses a number that is not one', async () => expect((await post('otp/send', { phone: '12345' })).statusCode).toBe(400));

  it('joins a phone and an email in one account, and either one signs in', async () => {
    const a = await ctx.signUp('Asha');
    const sent = (await a.post('/v1/me/phone/send', { phone: '+14155550100' })).body;
    // The code belongs to the person who asked for it, and only links: it cannot sign anyone in.
    const b = await ctx.signUp('Bela');
    expect((await b.post('/v1/me/phone/verify', { challengeId: sent.challengeId, code: '123456' })).status).toBe(422);
    expect((await post('otp/verify', { challengeId: sent.challengeId, code: '123456' })).statusCode).toBe(422);
    expect((await a.post('/v1/me/phone/verify', { challengeId: sent.challengeId, code: '123456' })).body.phone).toBe('+14155550100');
    expect((await ctx.as((await phoneIn('+14155550100')).json().accessToken).get('/v1/me')).body.email).toBe(a.email);
    expect((await b.post('/v1/me/phone/send', { phone: '+14155550100' })).body.error.code).toBe('phone_taken');

    const c = ctx.as((await phoneIn('+14155550101')).json().accessToken);
    expect((await c.del('/v1/me/phone')).status).toBe(422); // it is the only way in
    expect((await c.put('/v1/me/password', { current: null, email: a.email, password: 'correct horse' })).body.error.code).toBe('email_taken');
    expect((await c.put('/v1/me/password', { current: null, email: 'Cara@Example.com', password: 'correct horse' })).body).toMatchObject({ email: 'cara@example.com', hasPassword: true });
    expect((await post('sign-in', { email: 'cara@example.com', password: 'correct horse' })).statusCode).toBe(200);
    expect((await c.del('/v1/me/phone')).status).toBe(422); // the app has no password sign-in any more
    // The code to the phone is enough to delete the account, also when it once got a password.
    expect((await c.post('/v1/me/delete', { password: 'wrong' })).status).toBe(422);
    const gone = (await c.post('/v1/me/delete/send')).body;
    expect((await c.post('/v1/me/delete', { challengeId: gone.challengeId, code: '000000' })).status).toBe(422);
    expect((await c.post('/v1/me/delete', { challengeId: gone.challengeId, code: '123456' })).status).toBe(200);
  });
  it('deletes a phone account with a code', async () => {
    const d = ctx.as((await phoneIn('+14155550102')).json().accessToken);
    expect((await d.post('/v1/me/delete', {})).status).toBe(422);
    const { challengeId } = (await d.post('/v1/me/delete/send')).body;
    expect((await d.post('/v1/me/delete', { challengeId, code: '123456' })).status).toBe(200);
    expect((await d.get('/v1/me')).status).toBe(401);
  });
});

describe('staying signed in', () => {
  const start = async (name: string) => (await post('sign-up', { name, email: `${name}@example.com`, password: 'correct horse' })).json() as { accessToken: string; refreshToken: string };
  const renew = (refreshToken: string) => post('refresh', { refreshToken });
  it('replaces the refresh token, forgives one repeat, and ends the session when an old copy is used', async () => {
    const s = await start('dina');
    const one = (await renew(s.refreshToken)).json();
    expect(one.refreshToken).not.toBe(s.refreshToken);
    expect((await renew(s.refreshToken)).json().refreshToken).toBe(one.refreshToken); // the reply was lost, so it is given again
    const two = (await renew(one.refreshToken)).json();
    expect((await renew(s.refreshToken)).statusCode).toBe(401); // two behind: someone copied it
    expect((await renew(two.refreshToken)).statusCode).toBe(401);
    expect((await ctx.as(two.accessToken).get('/v1/me')).status).toBe(401);
  });
  it('refuses made-up and expired tokens', async () => {
    const s = await start('ella');
    const [id, , mac] = s.refreshToken.split('.');
    for (const bad of ['x', `${id}.5.${mac}`, `${id}.0.AAAA`, `${id}..${mac}`]) expect((await renew(bad)).statusCode).toBe(401);
    await ctx.db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(sessions.id, id!));
    expect((await renew(s.refreshToken)).statusCode).toBe(401);
  });
  it('keeps the web token in a cookie scripts cannot read, and refuses other sites', async () => {
    const web = { 'x-client': 'web', origin: 'http://localhost:8083' };
    const res = await post('sign-up', { name: 'Fay', email: 'fay@example.com', password: 'correct horse' }, web);
    expect(res.json().refreshToken).toBeNull();
    const cookie = res.cookies.find((c) => c.name === 'refresh') as Json;
    expect(cookie).toMatchObject({ httpOnly: true, path: '/v1/auth', sameSite: 'Lax' });
    const send = (origin: string) => ctx.app.inject({ method: 'POST', url: '/v1/auth/refresh', headers: { ...web, origin }, cookies: { refresh: cookie.value } });
    expect((await send('https://evil.example')).statusCode).toBe(403);
    expect((await send('http://localhost:8083')).json().accessToken).toBeTruthy();
    expect((await post('refresh', { refreshToken: cookie.value }, web)).statusCode).toBe(401); // the web never sends it in the body
  });
  it('lists devices and signs the others out', async () => {
    await start('gus');
    const phone = (await post('sign-in', { email: 'gus@example.com', password: 'correct horse' }, { 'x-device': 'Pixel 9 <script>' })).json();
    const me = ctx.as(phone.accessToken);
    const list = (await me.get('/v1/me/devices')).body;
    expect(list.map((d: Json) => [d.label, d.current])).toEqual([['Pixel 9 script', true], ['Browser', false]]);
    await me.post('/v1/me/devices/sign-out-others');
    expect((await me.get('/v1/me/devices')).body).toHaveLength(1);
    await me.post('/v1/me/sign-out');
    expect((await renew(phone.refreshToken)).statusCode).toBe(401);
  });
  it('changes a password and signs out other devices only', async () => {
    const other = await start('hal');
    const me = ctx.as((await post('sign-in', { email: 'hal@example.com', password: 'correct horse' })).json().accessToken);
    expect((await me.put('/v1/me/password', { current: 'wrong', password: 'battery staple' })).status).toBe(422);
    expect((await me.put('/v1/me/password', { current: 'correct horse', password: 'battery staple' })).status).toBe(200);
    expect((await ctx.as(other.accessToken).get('/v1/me')).status).toBe(401);
    expect((await me.get('/v1/me')).status).toBe(200);
  });
});

describe('Google', () => {
  const go = async (cookieFrom?: string) => {
    const begin = await ctx.app.inject({ url: '/v1/auth/google/start?to=web&path=/join/abc' });
    const state = new URL(begin.headers.location as string).searchParams.get('state')!;
    const nonce = cookieFrom ?? begin.cookies.find((c) => c.name === 'google')!.value;
    const back = await ctx.app.inject({ url: `/v1/auth/google/callback?code=x&state=${encodeURIComponent(state)}`, cookies: { google: nonce } });
    return new URL(back.headers.location as string);
  };
  it('signs in, and comes back to where the person was', async () => {
    const url = await go();
    expect([url.origin + url.pathname, url.searchParams.get('path')]).toEqual(['http://localhost:8083/signed-in', '/join/abc']);
    const s = await post('google/finish', { code: url.searchParams.get('code')! });
    expect([s.statusCode, s.json().isNew]).toEqual([200, true]);
    const gina = ctx.as(s.json().accessToken);
    expect((await gina.get('/v1/me')).body).toMatchObject({ name: 'Gina', email: 'gina@example.com', hasGoogle: true, hasPassword: false });
    // With Google as the other way in, a phone number can come and go.
    const { challengeId } = (await gina.post('/v1/me/phone/send', { phone: '+14155550177' })).body;
    expect((await gina.post('/v1/me/phone/verify', { challengeId, code: '123456' })).body.phone).toBe('+14155550177');
    expect((await gina.del('/v1/me/phone')).body.phone).toBeNull();
    // Neither a password nor a phone to prove it with.
    expect((await gina.post('/v1/me/delete', {})).status).toBe(200);
  });
  it('refuses a link made by someone else', async () => expect((await go('another-browser')).searchParams.get('error')).toBe('1'));
  it('gives an address back to its owner when a stranger signed up with it first', async () => {
    const stranger = await ctx.signUp('Ivan');
    profile = { googleId: 'g2', email: stranger.email, emailVerified: true, name: 'The real Ivan' };
    const url = await go();
    expect((await post('google/finish', { code: url.searchParams.get('code')! })).statusCode).toBe(200);
    expect((await stranger.get('/v1/me')).status).toBe(401);
    expect((await post('sign-in', { email: stranger.email, password: 'correct horse' })).statusCode).toBe(401);
    profile = { ...profile, emailVerified: false, googleId: 'g3', email: 'x@example.com' };
    expect((await go()).searchParams.get('error')).toContain('not confirmed');
  });
});

it('stores nothing that opens an account', async () => {
  await ctx.signUp('Jude');
  const [u] = await ctx.db.select().from(users).where(eq(users.email, 'jude@example.com'));
  expect(u!.passwordHash).toMatch(/^scrypt/);
  expect(u!.passwordHash).not.toContain('correct');
  expect((await post('sign-up', { name: 'Jude', email: 'JUDE@example.com', password: 'something else' })).json().error.code).toBe('email_taken');
});
