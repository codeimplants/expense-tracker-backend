import { APP_NAME } from '@app/contract';
import { debtsFrom, formatMoney, paysNext } from '@app/money';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import type { Services } from '../context';
import { expenses, groupBalances, groupPairs, groups, members } from '../db/schema';
import { loadExpenses } from '../services/expenses';
import { hashToken } from '../services/tokens';

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** People sometimes type contact details into names and descriptions. They never reach the public page. */
export const hideContacts = (text: string): string => text
  .replace(/[^\s@<>]+@[^\s@<>]+/g, '[hidden]')
  .replace(/\+?\d[\d\s().-]{6,}\d/g, (match) => (match.replace(/\D/g, '').length >= 8 && !/^\d{4}-\d{2}-\d{2}$/.test(match) ? '[hidden]' : match));
const safe = (text: string) => escape(hideContacts(text));

const STYLE = `:root{--bg:#fff;--text:#23302C;--muted:#5B6965;--line:#DFE5E3;--accent:#0B7A65;--up:#0B7A65;--down:#C2410C}
@media(prefers-color-scheme:dark){:root{--bg:#141918;--text:#EEF4F2;--muted:#A5B3AE;--line:#2F3936;--accent:#4FCFB0;--up:#4FCFB0;--down:#FF9C6B}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.45 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:680px;margin:0 auto;padding:28px 16px 48px}h1{font-size:26px;margin:0 0 2px;overflow-wrap:anywhere}h2{font-size:17px;margin:28px 0 6px}
p{margin:0;color:var(--muted)}.next{border-left:4px solid var(--accent);padding:4px 0 4px 14px;margin-top:20px;font-size:19px;color:var(--text)}
ul{list-style:none;margin:0;padding:0}li{display:flex;justify-content:space-between;gap:16px;padding:10px 0;border-bottom:1px solid var(--line)}
li>span:first-child{min-width:0;overflow-wrap:anywhere}li>span:last-child{text-align:right;white-space:nowrap}small{display:block;color:var(--muted);font-size:14px}.up{color:var(--up)}.down{color:var(--down)}`;
const CSP = `default-src 'none'; style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow,noarchive"><title>${title}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;

/** A group's balances and latest expenses, for anyone with the link. It is off until the owner turns it on. */
export async function publicPageRoutes(app: FastifyInstance, { db, config }: Services) {
  app.get('/p/:token', { config: { rateLimit: { max: 60 * config.rateLimitScale, timeWindow: '1 minute' } } }, async (req, reply) => {
    const [group] = await db.select().from(groups).where(and(eq(groups.publicTokenHash, hashToken((req.params as { token: string }).token)), isNull(groups.deletedAt)));
    const send = (status: number, title: string, body: string) => reply.code(status)
      .headers({ 'x-robots-tag': 'noindex, nofollow, noarchive', 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': CSP })
      .type('text/html; charset=utf-8').serializer((p: string) => p).send(page(title, body));
    if (!group) return send(404, 'Not available', '<h1>This page is not available</h1><p>The link was turned off or is not complete. Ask the group for a new one.</p>');

    const [people, balances, pairs, list] = await Promise.all([
      db.select({ id: members.id, name: members.name }).from(members).where(eq(members.groupId, group.id)),
      db.select().from(groupBalances).where(and(eq(groupBalances.groupId, group.id), sql`${groupBalances.amountMinor} <> 0`)),
      db.select().from(groupPairs).where(eq(groupPairs.groupId, group.id)),
      loadExpenses(db, and(eq(expenses.groupId, group.id), isNull(expenses.deletedAt), eq(expenses.counted, true)), { limit: 100 }),
    ]);
    const name = (id: string) => safe(people.find((m) => m.id === id)?.name ?? 'Someone');
    const money = (v: bigint, currency: string) => escape(formatMoney(v, currency));
    const next = paysNext(balances, group.currency);
    const rows = (items: string[], empty: string) => (items.length ? `<ul>${items.join('')}</ul>` : `<p>${empty}</p>`);
    const debts = debtsFrom({ balances, pairs }, group.simplifyDebts);
    return send(200, `${safe(group.name)} · ${escape(APP_NAME)}`, `<h1>${safe(group.name)}</h1><p>${group.expenseCount} ${group.expenseCount === 1 ? 'entry' : 'entries'} · view only</p>
<p class="next">${next ? `${name(next.memberId)} should pay next` : balances.length ? 'Balances are in more than one currency' : 'Everyone is settled up'}</p>
<h2>Who owes whom</h2>${rows(debts.map((d) => `<li><span>${name(d.from)} owes ${name(d.to)}</span><span>${money(d.amountMinor, d.currency)}</span></li>`), 'Nobody owes anything.')}
<h2>Balances</h2>${rows(balances.map((b) => `<li><span>${name(b.memberId)}</span><span class="${b.amountMinor < 0n ? 'down' : 'up'}">${b.amountMinor < 0n ? 'owes' : 'is owed'} ${money(b.amountMinor < 0n ? -b.amountMinor : b.amountMinor, b.currency)}</span></li>`), 'All settled up.')}
<h2>Latest expenses</h2>${rows(list.map((e) => `<li><span>${safe(e.description)}<small>${e.occurredOn} · ${e.payers.map((p) => name(p.memberId)).join(', ')} ${e.kind === 'income' ? 'received' : 'paid'}</small></span><span>${money(e.amountMinor, e.currency)}</span></li>`), 'No expenses yet.')}`);
  });
}
