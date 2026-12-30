import { zId } from '@app/contract';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

export const params = <K extends string>(req: FastifyRequest, ...keys: K[]) =>
  Object.fromEntries(keys.map((k) => [k, zId.parse((req.params as Record<string, unknown>)[k])])) as Record<K, string>;
export const zVersionQuery = z.object({ version: z.coerce.number().int().positive().nullable().default(null) });
export const zLimit = z.coerce.number().int().min(1).max(200);

/** The place after the last row of a page: its date and ID, or for expenses its day, date and ID. */
const zTime = z.iso.datetime();
export const zTimeCursor = z.string().max(100).transform((s) => s.split('~')).pipe(z.tuple([zTime, zId]));
export const zExpenseCursor = z.string().max(100).transform((s) => s.split('~')).pipe(z.tuple([z.iso.date(), zTime, zId]));
/** The same, with the running total that the next line starts from. */
export const zExplainCursor = z.string().max(120).transform((s) => s.split('~')).pipe(z.tuple([z.iso.date(), zTime, zId, z.string().regex(/^-?\d{1,18}$/)]));
export const cursor = (...parts: (string | Date)[]) => parts.map((p) => (p instanceof Date ? p.toISOString() : p)).join('~');
