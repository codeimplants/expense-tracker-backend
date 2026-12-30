import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/** scrypt from Node itself. It runs off the main thread, so checking a password does not hold up other requests. */
const N = 2 ** 15;
const derive = (password: string, salt: Buffer, n: number) => new Promise<Buffer>((resolve, reject) => {
  scrypt(password.normalize('NFKC'), salt, 64, { N: n, r: 8, p: 1, maxmem: 128 * n * 8 * 2 }, (e, key) => (e ? reject(e) : resolve(key)));
});
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${N}$${salt.toString('base64url')}$${(await derive(password, salt, N)).toString('base64url')}`;
}
const NOBODY = `scrypt$${N}$${Buffer.alloc(16).toString('base64url')}$${Buffer.alloc(64).toString('base64url')}`;
/** Takes as long for an unknown account as for a known one, so the time says nothing about who has an account. */
export async function checkPassword(password: string, stored: string | null): Promise<boolean> {
  const [, n, salt, hash] = (stored ?? NOBODY).split('$');
  const want = Buffer.from(hash!, 'base64url');
  const got = await derive(password, Buffer.from(salt!, 'base64url'), Number(n));
  return timingSafeEqual(want, got) && stored !== null;
}
