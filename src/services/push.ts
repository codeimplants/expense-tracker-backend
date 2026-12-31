import { pushWords, type PushLanguage } from '../shared/contract/push-words';
import { eq, inArray, sql } from 'drizzle-orm';
import { createSign } from 'node:crypto';
import type { Config } from '../config';
import type { Db } from '../db';
import { notifications, pushTokens } from '../db/schema';

export interface PushMessage {
  token: string;
  title: string;
  body: string;
  /** What to open. Phones get only text here. */
  data: Record<string, string>;
}
/** `gone`: the app was removed from that phone. `later`: worth another try. */
export type PushResult = 'sent' | 'gone' | 'later';
export type PushSender = (m: PushMessage) => Promise<PushResult>;

/** Firebase Cloud Messaging, with the project's service account. */
export function createFirebase(account: NonNullable<Config['firebase']>, load: typeof fetch = fetch): PushSender {
  let pass: { token: string; until: number } | null = null;
  let asking: Promise<string> | null = null;
  const text = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  async function newPass(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const claim = `${text({ alg: 'RS256', typ: 'JWT' })}.${text({ iss: account.clientEmail, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
    const signed = `${claim}.${createSign('RSA-SHA256').update(claim).sign(account.privateKey, 'base64url')}`;
    const res = await load('https://oauth2.googleapis.com/token', { method: 'POST', signal: AbortSignal.timeout(10_000), body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signed }) });
    const r = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
    if (!res.ok || !r.access_token) throw new Error(`Google refused the Firebase service account (${res.status}).`);
    pass = { token: r.access_token, until: Date.now() + ((r.expires_in ?? 3600) - 120) * 1000 };
    return r.access_token;
  }
  const passNow = () => (pass && pass.until > Date.now() ? Promise.resolve(pass.token) : (asking ??= newPass().finally(() => { asking = null; })));
  return async (m) => {
    const res = await load(`https://fcm.googleapis.com/v1/projects/${account.projectId}/messages:send`, {
      method: 'POST', signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${await passNow()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: {
        token: m.token, notification: { title: m.title, body: m.body }, data: m.data,
        // PRIVATE keeps amounts off a locked screen for people who hide sensitive notifications.
        android: { priority: 'HIGH', ttl: '86400s', notification: { channel_id: 'updates', icon: 'ic_notification', color: '#7A2E78', visibility: 'PRIVATE' } },
        apns: { payload: { aps: { sound: 'default' } } },
      } }),
    });
    if (res.ok) return 'sent';
    const why = await res.text().catch(() => '');
    if (res.status === 404 || /UNREGISTERED|SENDER_ID_MISMATCH/.test(why) || (res.status === 400 && /registration token/i.test(why))) return 'gone';
    if (res.status === 401) pass = null;
    if (res.status === 401 || res.status === 429 || res.status >= 500) return 'later';
    throw new Error(`Firebase refused a notification (${res.status}): ${why.slice(0, 300)}`);
  };
}

/**
 * Sends new notifications to phones. A notification waits in its own row until the change it tells about is saved, so
 * nothing is announced that did not happen. Each row is claimed first, so several servers never send it twice.
 */
export function createPush(db: Db, send: PushSender | null) {
  let working: Promise<void> | null = null;
  let again = false;
  async function round(): Promise<boolean> {
    // Older than an hour is no longer news, such as after the server was off. It is still in the app.
    const { rows } = await db.execute<{ id: string; kind: string; user_id: string; title: string; body: string; group_id: string | null; entity_type: string | null; entity_id: string | null }>(sql`
      update notifications n set pushed_at = now() from (
        select id from notifications where pushed_at is null and created_at > now() - interval '1 hour' order by created_at limit 200 for update skip locked) due
      where n.id = due.id returning n.id, n.kind, n.user_id, n.title, n.body, n.group_id, n.entity_type, n.entity_id`);
    if (!rows.length) return false;
    const phones = await db.select().from(pushTokens).where(inArray(pushTokens.userId, [...new Set(rows.map((r) => r.user_id))]));
    const jobs = rows.flatMap((n) => phones.filter((p) => p.userId === n.user_id).map((p) => ({ n, p })));
    const [reached, waiting, gone] = [new Set<string>(), new Set<string>(), new Set<string>()];
    const next = async (): Promise<void> => {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        const { n, p } = job;
        if (gone.has(p.token)) continue;
        const language = p.language as PushLanguage;
        const data = Object.fromEntries(Object.entries({ id: n.id, groupId: n.group_id, entityType: n.entity_type, entityId: n.entity_id }).filter((x): x is [string, string] => x[1] !== null));
        // A comment or a personal reminder is in somebody's own words.
        const own = n.kind === 'comment' || n.title.startsWith('Reminder from ');
        const r = await send!({ token: p.token, title: pushWords(n.title, language), body: own ? n.body : pushWords(n.body, language), data })
          .catch((e: Error) => { console.error('A phone notification was not sent:', e.message); return e.name === 'TimeoutError' || e.name === 'TypeError' ? 'later' as const : 'failed' as const; });
        if (r === 'sent') reached.add(n.id);
        else if (r === 'later') waiting.add(n.id);
        else if (r === 'gone') gone.add(p.token);
      }
    };
    await Promise.all(Array.from({ length: 10 }, next));
    if (gone.size) await db.delete(pushTokens).where(inArray(pushTokens.token, [...gone]));
    // The minute's background work tries these again. Somebody who got it on one phone does not get it twice.
    const retry = [...waiting].filter((id) => !reached.has(id));
    if (retry.length) await db.update(notifications).set({ pushedAt: null }).where(inArray(notifications.id, retry));
    return rows.length === 200 && !retry.length;
  }
  async function deliver(): Promise<void> {
    if (!send) return;
    if (working) { again = true; return working; }
    working = (async () => {
      do {
        again = false;
        while (await round()) { /* more are waiting */ }
      } while (again);
    })().catch((e: Error) => console.error('Phone notifications failed and will be tried again:', e.message)).finally(() => { working = null; });
    return working;
  }
  return {
    enabled: send !== null,
    deliver,
    /** One phone for one signed-in device. Signing out removes both together. */
    async register(p: { userId: string; sessionId: string; token: string; language: PushLanguage }): Promise<void> {
      await db.transaction(async (tx) => {
        await tx.delete(pushTokens).where(eq(pushTokens.sessionId, p.sessionId));
        await tx.insert(pushTokens).values(p).onConflictDoUpdate({ target: pushTokens.token, set: { userId: p.userId, sessionId: p.sessionId, language: p.language, createdAt: new Date() } });
      });
    },
    async unregister(sessionId: string): Promise<void> { await db.delete(pushTokens).where(eq(pushTokens.sessionId, sessionId)); },
  };
}
export type Push = ReturnType<typeof createPush>;
