import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config';
import { imageKitStorage, signedUrl } from '../../src/services/imagekit';
import { createStorage, diskStorage } from '../../src/services/storage';

const settings = { privateKey: 'private_test', urlEndpoint: 'https://ik.imagekit.io/demo', folder: 'dev/expense-manager' };
const photo = Buffer.from([0xff, 0xd8, 0xff, 1]);
/** Answers like ImageKit, and remembers what it was asked. */
function fake(answer: (url: string) => Response) {
  const asked: { url: string; init: RequestInit }[] = [];
  return { asked, send: (async (url: string, init: RequestInit) => { asked.push({ url, init }); return answer(url); }) as unknown as typeof fetch };
}
const uploaded = () => Response.json({ fileId: 'f1', filePath: '/dev/expense-manager/receipts/g1/a.jpeg' });
afterEach(() => vi.restoreAllMocks());

it('signs addresses the way ImageKit’s own library does', () => {
  // Made with the official "imagekit" package for the same key, path and time.
  expect(signedUrl(settings, '/dev/x/receipts/g/a.jpeg', 'small', 1800000000)).toBe('https://ik.imagekit.io/demo/tr:w-252,h-252,f-webp,q-75/dev/x/receipts/g/a.jpeg?ik-t=1800000000&ik-s=7def93b9ccf6ad6625ba1d09e8e1343eef16d6a1');
});
it('saves photos as private files, and deletes them by their id', async () => {
  const { asked, send } = fake((url) => (url.includes('upload') ? uploaded() : new Response(null, { status: 204 })));
  const s = imageKitStorage(settings, send);
  const key = await s.put('g1', photo, 'image/jpeg');
  const form = asked[0]!.init.body as FormData;
  expect([form.get('isPrivateFile'), form.get('folder'), new Headers(asked[0]!.init.headers).get('authorization')]).toEqual(['true', '/dev/expense-manager/receipts/g1', `Basic ${Buffer.from('private_test:').toString('base64')}`]);
  expect(Buffer.from(await (form.get('file') as Blob).arrayBuffer())).toEqual(photo);
  await s.remove(key);
  expect([asked[1]!.url, asked[1]!.init.method]).toEqual(['https://api.imagekit.io/v1/files/f1', 'DELETE']);
});
it('loads the size that was asked for, and never sends the key along', async () => {
  const { asked, send } = fake(() => new Response(new Uint8Array(photo), { headers: { 'content-type': 'image/webp' } }));
  expect(await imageKitStorage(settings, send).get('ik:f1:/dev/a.jpeg', 'large')).toEqual({ data: photo, mime: 'image/webp' });
  expect(asked[0]!.url).toMatch(/^https:\/\/ik\.imagekit\.io\/demo\/tr:w-2000,.*\/dev\/a\.jpeg\?ik-t=\d+&ik-s=[0-9a-f]{40}$/);
  expect(asked[0]!.init.headers).toBeUndefined();
});
it('tells a missing photo from ImageKit being away', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const [gone, down] = [404, 500].map((status) => imageKitStorage(settings, fake(() => new Response('no', { status })).send));
  expect(await gone!.get('ik:f1:/a', 'small')).toBeNull();
  await gone!.remove('ik:f1:/a');
  await expect(down!.get('ik:f1:/a', 'small')).rejects.toMatchObject({ status: 503 });
  await expect(down!.put('g', photo, 'image/png')).rejects.toMatchObject({ status: 503 });
});
it('keeps reading photos that were saved on the server before', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'expense-photos-'));
  const old = await diskStorage(dir).put('g', photo, 'image/jpeg');
  const web = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => uploaded());
  const s = createStorage(dir, settings);
  expect((await s.get(old, 'small'))?.data).toEqual(photo);
  expect(web).not.toHaveBeenCalled();
  expect(await s.put('g1', photo, 'image/jpeg')).toBe('ik:f1:/dev/expense-manager/receipts/g1/a.jpeg');
});
it('asks for both settings', () => {
  const env = { APP_SECRET: 'x'.repeat(32), IMAGEKIT_PRIVATE_KEY: 'k' };
  expect(() => loadConfig(env)).toThrow('IMAGEKIT_URL_ENDPOINT');
  expect(loadConfig({ ...env, IMAGEKIT_URL_ENDPOINT: 'https://ik.imagekit.io/demo/' }).imageKit).toEqual({ ...settings, privateKey: 'k' });
});
