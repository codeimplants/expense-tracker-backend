import { createHmac, randomUUID } from 'node:crypto';
import { ApiError } from '../errors';
import type { PhotoSize, Storage } from './storage';

export interface ImageKitSettings {
  privateKey: string;
  urlEndpoint: string;
  /** Where the photos go, such as "prod/expense-manager". */
  folder: string;
}
const UPLOAD = 'https://upload.imagekit.io/api/v1/files/upload';
const FILES = 'https://api.imagekit.io/v1/files';
/** What ImageKit makes of the original: a square for the small pictures in a list, and one that fits any screen. */
const SIZES: Record<PhotoSize, string> = { small: 'tr:w-252,h-252,f-webp,q-75', large: 'tr:w-2000,h-2000,c-at_max,f-webp,q-85' };
const LINK_SECONDS = 120;
const PREFIX = 'ik:';
export const isImageKitKey = (key: string): boolean => key.startsWith(PREFIX);

/** An address that works until `expires`. `path` starts with a slash. */
export function signedUrl({ privateKey, urlEndpoint }: Pick<ImageKitSettings, 'privateKey' | 'urlEndpoint'>, path: string, size: PhotoSize, expires: number): string {
  const rest = `${SIZES[size]}${path}`;
  return `${urlEndpoint}/${rest}?ik-t=${expires}&ik-s=${createHmac('sha1', privateKey).update(`${rest}${expires}`).digest('hex')}`;
}
/**
 * Photos in ImageKit. They are private there: only a signed address opens one, and that address stays inside this
 * server, which checks who is asking first. A key holds the id that deletes a photo and the path that shows it.
 */
export function imageKitStorage(settings: ImageKitSettings, send: typeof fetch = fetch): Storage {
  const headers = { authorization: `Basic ${Buffer.from(`${settings.privateKey}:`).toString('base64')}` };
  const call = async (what: string, url: string, init: RequestInit, wait: number): Promise<Response> => {
    try {
      const res = await send(url, { ...init, signal: AbortSignal.timeout(wait) });
      if (res.ok || res.status === 404) return res;
      // The address is left out, because it may carry a signature.
      throw new Error(`answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    } catch (e) {
      console.error(`ImageKit could not ${what}: ${(e as Error).message}`);
      throw new ApiError(503, 'photos_unavailable', 'Photos are not available right now. Try again in a moment.');
    }
  };
  return {
    put: async (groupId, data, mime) => {
      const form = new FormData();
      const name = `${randomUUID()}.${mime.slice(6)}`;
      form.set('file', new Blob([new Uint8Array(data)], { type: mime }), name);
      form.set('fileName', name);
      form.set('folder', `/${settings.folder}/receipts/${groupId}`);
      form.set('useUniqueFileName', 'false');
      form.set('isPrivateFile', 'true');
      const res = await call('save a photo', UPLOAD, { method: 'POST', headers, body: form }, 45_000);
      const saved = (await res.json().catch(() => ({}))) as { fileId?: string; filePath?: string };
      if (!saved.fileId || !saved.filePath) throw new ApiError(503, 'photos_unavailable', 'Photos are not available right now. Try again in a moment.');
      return `${PREFIX}${saved.fileId}:${saved.filePath}`;
    },
    get: async (key, size) => {
      const path = key.slice(key.indexOf(':', PREFIX.length) + 1);
      const res = await call('load a photo', signedUrl(settings, path, size, Math.floor(Date.now() / 1000) + LINK_SECONDS), {}, 20_000);
      if (!res.ok) return null;
      return { data: Buffer.from(await res.arrayBuffer()), mime: res.headers.get('content-type')?.split(';')[0] ?? null };
    },
    // One that is already gone answers 404, which is just as good.
    remove: async (key) => void (await call('delete a photo', `${FILES}/${encodeURIComponent(key.slice(PREFIX.length, key.indexOf(':', PREFIX.length)))}`, { method: 'DELETE', headers }, 15_000)),
  };
}
