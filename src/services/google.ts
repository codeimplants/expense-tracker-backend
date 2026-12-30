import type { Config } from '../config';
import { ApiError } from '../errors';

export interface GoogleProfile {
  googleId: string;
  email: string;
  emailVerified: boolean;
  name: string;
}
export interface Google {
  /** Where to send the browser. `state` comes back unchanged. */
  startUrl(state: string): string;
  profile(code: string): Promise<GoogleProfile>;
}

export function createGoogle(config: Config, load: typeof fetch = fetch): Google | null {
  if (!config.google) return null;
  const { clientId, clientSecret } = config.google;
  const redirect = `${config.apiUrl}/v1/auth/google/callback`;
  return {
    startUrl: (state) => `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: 'openid email profile', state, prompt: 'select_account' })}`,
    async profile(code) {
      const failed = () => new ApiError(502, 'google_failed', 'Google sign-in did not finish. Try again.');
      const res = await load('https://oauth2.googleapis.com/token', {
        method: 'POST', signal: AbortSignal.timeout(10_000),
        body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, grant_type: 'authorization_code' }),
      }).catch(() => { throw failed(); });
      const { access_token: token } = (await res.json().catch(() => ({}))) as { access_token?: string };
      if (!res.ok || !token) throw failed();
      const who = await load('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }).catch(() => { throw failed(); });
      const p = (await who.json().catch(() => ({}))) as { sub?: string; email?: string; email_verified?: boolean; name?: string };
      if (!who.ok || !p.sub || !p.email) throw failed();
      return { googleId: p.sub, email: p.email.toLowerCase(), emailVerified: p.email_verified === true, name: p.name ?? '' };
    },
  };
}
