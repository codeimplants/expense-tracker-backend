import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { imageKitStorage, isImageKitKey, type ImageKitSettings } from './imagekit';

export type PhotoSize = 'small' | 'large';
export interface Storage {
  /** Returns the key that finds the photo again. */
  put(groupId: string, data: Buffer, mime: string): Promise<string>;
  /** Null when there is no such photo. `mime` is null when it is the type it was saved with. */
  get(key: string, size: PhotoSize): Promise<{ data: Buffer; mime: string | null } | null>;
  remove(key: string): Promise<void>;
}

/** Photos in a folder of this server, always in the size they were sent in. */
export function diskStorage(dir: string): Storage {
  const file = (key: string) => {
    if (!/^[a-z0-9-]+$/.test(key)) throw new Error('Unexpected storage key');
    return path.join(dir, key);
  };
  return {
    put: async (_groupId, data) => {
      const key = randomUUID();
      await mkdir(dir, { recursive: true });
      await writeFile(file(key), data);
      return key;
    },
    get: (key) => readFile(file(key)).then((data) => ({ data, mime: null }), () => null),
    remove: (key) => rm(file(key), { force: true }),
  };
}
/** New photos go to ImageKit when it is set up. Ones saved on this server before that stay readable from here. */
export function createStorage(dir: string, settings: ImageKitSettings | null): Storage {
  const disk = diskStorage(dir);
  if (!settings) return disk;
  const cloud = imageKitStorage(settings);
  const home = (key: string) => (isImageKitKey(key) ? cloud : disk);
  return { put: cloud.put, get: (key, size) => home(key).get(key, size), remove: (key) => home(key).remove(key) };
}

/** Looks at the file's first bytes, because the name and type sent by a client prove nothing. */
export function imageType(data: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}
