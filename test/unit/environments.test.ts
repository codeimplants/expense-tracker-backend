import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config';

const base = { APP_SECRET: 'x'.repeat(32) };
const server = { ...base, API_URL: 'https://api.example.test', WEB_URL: 'https://app.example.test', DATABASE_URL: 'postgres://db' };

describe('servers', () => {
  it('is dev on this computer without any setting', () => expect(loadConfig(base)).toMatchObject({ appEnv: 'dev', production: false }));
  it('treats NODE_ENV=production alone as prod', () => expect(loadConfig({ ...server, NODE_ENV: 'production' })).toMatchObject({ appEnv: 'prod', production: true }));
  it('gives the dev server the same safety rules as prod', () => {
    expect(loadConfig({ ...server, APP_ENV: 'dev', NODE_ENV: 'production' })).toMatchObject({ appEnv: 'dev', production: true });
    expect(() => loadConfig({ ...base, APP_ENV: 'dev', NODE_ENV: 'production' })).toThrow('DATABASE_URL');
  });
  it('refuses an unknown name', () => expect(() => loadConfig({ ...server, APP_ENV: 'qa' })).toThrow('APP_ENV'));
  it('refuses a test messaging key on prod only', () => {
    expect(() => loadConfig({ ...server, APP_ENV: 'prod', MESSAGING_API_KEY: 'sk_test_1' })).toThrow('test key');
    expect(loadConfig({ ...server, APP_ENV: 'dev', MESSAGING_API_KEY: 'sk_test_1' }).messaging).not.toBeNull();
  });
});
