import { MessagingApiError, MessagingClient } from '@codeimplants/messaging-node';
import { randomUUID } from 'node:crypto';
import type { Config } from '../config';
import { ApiError, tooMany } from '../errors';

export interface SentCode {
  providerId: string;
  expiresAt: Date;
  resendAfter: Date;
  /** Only test environments, where nothing is sent, say what the code is. */
  devCode: string | null;
}
export type CodeCheck = { ok: true } | { ok: false; reason: 'wrong_code' | 'expired' | 'already_used' | 'attempts_exhausted' | 'no_longer_valid' | 'not_found'; left: number | null };
export interface OtpSender {
  send(p: { phone: string; purpose: 'login' | 'account_deletion'; userId?: string }): Promise<SentCode>;
  check(providerId: string, code: string): Promise<CodeCheck>;
}

/** Codes go through Code Implants Messaging, which makes them, sends them and checks them. */
export function messagingOtp(settings: NonNullable<Config['messaging']>): OtpSender {
  const client = new MessagingClient({ apiKey: settings.apiKey, ...(settings.baseUrl ? { baseUrl: settings.baseUrl } : {}) });
  const explain = (e: unknown): never => {
    if (e instanceof MessagingApiError && e.isQuotaRefusal) {
      const wait = e.retryAfterSeconds ?? 30;
      throw tooMany(wait, e.code === 'cooldown_active' ? `Wait ${wait} seconds before asking for another code.` : 'No more codes can be sent to this number today. Try again tomorrow, or sign in with your email.');
    }
    if (e instanceof MessagingApiError && e.status === 400) throw new ApiError(422, 'bad_phone', 'A code cannot be sent to that number. Check it and try again.');
    console.error('Messaging failed:', e instanceof Error ? e.message : e);
    throw new ApiError(503, 'sms_unavailable', 'Codes cannot be sent right now. Try again in a few minutes, or sign in with your email.');
  };
  return {
    async send({ phone, purpose, userId }) {
      const r = await client.otp.send({ phone, purpose, ...(userId ? { appUserId: userId } : {}) }).catch(explain);
      return { providerId: r.otpId, expiresAt: new Date(r.expiresAt), resendAfter: new Date(r.resendAfter), devCode: r.devCode ?? null };
    },
    async check(providerId, code) {
      const r = await client.otp.verify({ otpId: providerId, code }).catch(explain);
      return r.verified ? { ok: true } : { ok: false, reason: r.reason, left: r.reason === 'wrong_code' ? r.attemptsRemaining : null };
    },
  };
}

/** Development without a messaging key: nothing is sent and every code is 123456. Never used in production. */
export function pretendOtp(): OtpSender {
  const open = new Map<string, { left: number; used: boolean; expires: number }>();
  return {
    async send({ phone }) {
      const providerId = randomUUID();
      const expires = Date.now() + 10 * 60_000;
      open.set(providerId, { left: 5, used: false, expires });
      console.log(`Development: the sign-in code for ${phone.slice(0, 3)}*****${phone.slice(-2)} is 123456. No SMS was sent.`);
      return { providerId, expiresAt: new Date(expires), resendAfter: new Date(Date.now() + 30_000), devCode: '123456' };
    },
    async check(providerId, code) {
      const c = open.get(providerId);
      const no = (reason: Exclude<CodeCheck, { ok: true }>['reason'], left: number | null = null): CodeCheck => ({ ok: false, reason, left });
      if (!c) return no('not_found');
      if (c.used) return no('already_used');
      if (c.expires < Date.now()) return no('expired');
      if (c.left <= 0) return no('attempts_exhausted');
      if (code !== '123456') { c.left -= 1; return no('wrong_code', c.left); }
      c.used = true;
      return { ok: true };
    },
  };
}
export const createOtp = (config: Config): OtpSender | null => (config.messaging ? messagingOtp(config.messaging) : config.production ? null : pretendOtp());
