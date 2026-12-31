import { uuidv7, type ExpenseWire, type GroupWire, type Role } from '@app/contract';
import { members } from '../../src/db/schema';
import { computeShares, type SplitType } from '@app/money';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll } from 'vitest';
import { buildApp } from '../../src/app';
import type { Config } from '../../src/config';
import type { Services } from '../../src/context';
import { migrateDb, openDb, type Db } from '../../src/db';
import { createServices } from '../../src/services';

const SERVER = 'postgres://postgres:postgres@127.0.0.1:5435';
export type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Person {
  id: string;
  name: string;
  email: string;
  token: string;
  get(url: string): Promise<{ status: number; body: Json }>;
  put(url: string, body: unknown): Promise<{ status: number; body: Json }>;
  post(url: string, body?: unknown): Promise<{ status: number; body: Json }>;
  del(url: string): Promise<{ status: number; body: Json }>;
}

/** One fresh database and one app for each test file. */
export function setup(name: string, own: Parameters<typeof createServices>[2] = {}, config: Partial<Config> = {}) {
  const ctx = {} as { app: Awaited<ReturnType<typeof buildApp>>; db: Db; pool: pg.Pool; services: Services; mail: { to: string; subject: string; text: string }[]; signUp(name: string): Promise<Person>; as(token: string): Omit<Person, 'id' | 'name' | 'email' | 'token'> };
  let close = async () => {};
  beforeAll(async () => {
    const database = `expense_test_${name}`;
    const admin = new pg.Client({ connectionString: `${SERVER}/postgres` });
    await admin.connect();
    await admin.query(`drop database if exists "${database}" with (force)`);
    await admin.query(`create database "${database}"`);
    await admin.end();
    const opened = openDb(`${SERVER}/${database}`);
    ctx.db = opened.db;
    await migrateDb(ctx.db);
    ctx.mail = [];
    ctx.services = createServices({
      appEnv: 'dev', port: 0, dbPool: 10, messaging: null, nexus: null, support: { whatsapp: null, email: null, phone: null }, adminToken: null, jobs: false, apiUrl: 'http://localhost:4003', webUrl: 'http://localhost:8083', extraOrigins: [], databaseUrl: `${SERVER}/${database}`, secret: 'test-secret-test-secret-test-secret-1',
      uploadDir: mkdtempSync(path.join(tmpdir(), 'expense-api-')), smtpUrl: null, mailFrom: 'x@localhost', imageKit: null, google: null, firebase: null, ratesUrl: null,
      rateLimitScale: 100, production: false, logger: false, ...config,
    }, ctx.db, { mailer: { configured: true, send: async (m) => { ctx.mail.push(m); } }, ...own });
    await ctx.services.bus.open();
    ctx.app = await buildApp(ctx.services);
    await ctx.app.ready();
    ctx.pool = opened.pool;
    close = async () => { await ctx.app.close(); await ctx.services.bus.close(); await opened.close(); };
    ctx.as = (token) => {
      const call = async (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, body?: unknown) => {
        const res = await ctx.app.inject({ method, url, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(body !== undefined ? { payload: body as object } : {}) });
        let parsed: Json = res.body;
        try { parsed = JSON.parse(res.body); } catch { /* not JSON */ }
        return { status: res.statusCode, body: parsed };
      };
      return { get: (u) => call('GET', u), put: (u, b) => call('PUT', u, b), post: (u, b) => call('POST', u, b ?? {}), del: (u) => call('DELETE', u) };
    };
    ctx.signUp = async (who) => {
      const email = `${who.toLowerCase()}@example.com`;
      const res = await ctx.app.inject({ method: 'POST', url: '/v1/auth/sign-up', payload: { name: who, email, password: 'correct horse' } });
      if (res.statusCode !== 200) throw new Error(`Sign-up failed: ${res.body}`);
      const token = res.json().accessToken as string;
      const { userId } = (await ctx.as(token).get('/v1/me')).body;
      return { id: userId, name: who, email, token, ...ctx.as(token) };
    };
  });
  afterAll(() => close());
  return ctx;
}

export const groupBody = (over: object = {}) => ({
  name: 'Goa trip', type: 'trip', currency: 'INR', color: '#4F46E5', simplifyDebts: false, archived: false, defaultSplit: null, baseVersion: null, ...over,
});

/** Makes a group owned by the first person, with everyone else added by name and then linked. */
export async function makeGroup(ctx: { db: Db }, people: Person[], names: string[] = [], over: object = {}) {
  const [owner, ...rest] = people;
  const id = uuidv7();
  const ids = Object.fromEntries([...people.map((p) => p.name), ...names].map((n, i) => [n, uuidv7(Date.now() + i)]));
  const res = await owner!.put(`/v1/groups/${id}`, groupBody({
    myMemberId: ids[owner!.name], members: [...rest.map((p) => p.name), ...names].map((name) => ({ id: ids[name], name, friendId: null })), ...over,
  }));
  if (res.status !== 200) throw new Error(JSON.stringify(res.body));
  for (const p of rest) await ctx.db.update(members).set({ userId: p.id }).where(eq(members.id, ids[p.name]!));
  return { id, m: ids, group: res.body as GroupWire };
}
export const setRole = (ctx: { db: Db }, memberId: string, role: Role) => ctx.db.update(members).set({ role }).where(eq(members.id, memberId));

export function expenseBody(groupId: string, payer: string, sharers: string[], amount: bigint, over: Record<string, Json> = {}) {
  const id = (over.id as string) ?? uuidv7();
  const splitType: SplitType = over.splitType ?? 'equal';
  const inputs: bigint[] = over.inputs ?? sharers.map(() => 1n);
  const shares = computeShares({ totalMinor: amount, splitType, seed: id, ...(over.parts ? { parts: over.parts.map((p: Json) => ({ ...p, amountMinor: BigInt(p.amountMinor) })) } : {}), people: sharers.map((memberId, i) => ({ memberId, inputValue: inputs[i]! })) });
  const { inputs: _i, ...rest } = over;
  return {
    id, groupId, kind: 'expense', description: 'Dinner', categoryId: null, amountMinor: String(amount), currency: 'INR', rate: null, rateDate: null, rateSource: null,
    splitType, occurredOn: '2026-12-20', notes: null, payers: [{ memberId: payer, amountMinor: String(amount) }],
    shares: sharers.map((memberId, i) => ({ memberId, inputValue: String(inputs[i]), amountMinor: String(shares.get(memberId)) })), items: [], baseVersion: null, ...rest,
  };
}
export const edit = (e: ExpenseWire, over: object = {}) => {
  const { createdBy: _a, createdAt: _b, updatedAt: _c, version, deletedAt: _d, recurringRuleId: _e, commentCount: _f, attachmentIds: _g, counted: _h, ...rest } = e;
  return { ...rest, baseVersion: version, ...over };
};
