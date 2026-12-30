import { categoryById, todayIn, type Expense, type Group } from '@app/contract';
import { countedExpense, expenseNets, explainPair, partsTotal, toDecimalString } from '@app/money';
import { strToU8, zip } from 'fflate';
import { csvRow, csvText } from './csv';

type Cell = { text: string } | { number: string };
export interface Sheet {
  name: string;
  header: string[];
  rows: Cell[][];
}
const text = (t: string): Cell => ({ text: t });
const money = (v: bigint, currency: string): Cell => ({ number: toDecimalString(v, currency) });
const KIND = { expense: 'Expense', income: 'Income', transfer: 'Payment' } as const;

export function groupSheets(group: Group, list: readonly Expense[]): [Sheet, Sheet] {
  const nameOf = new Map(group.members.map((m) => [m.id, m.name]));
  const own = new Map(group.categories.map((c) => [c.id, c.name]));
  const today = todayIn(group.timezone);
  const header = ['Date', 'Type', 'Description', 'Category', 'Currency', 'Amount', 'Tip and tax', 'Rate', 'Rate date', 'Rate source', 'Counts as', 'Counts in', 'Paid by', ...group.members.map((m) => `${m.name} (share)`), ...group.members.map((m) => `${m.name} (balance change)`), 'Notes', 'Status'];
  const rows = list.map((e): Cell[] => {
    const c = countedExpense(e, group.currency);
    const nets = expenseNets(c);
    return [
      text(e.occurredOn), text(KIND[e.kind]), text(e.description), text(e.kind === 'transfer' ? '' : own.get(e.categoryId ?? '') ?? categoryById(e.categoryId).name), text(e.currency),
      money(e.amountMinor, e.currency), e.parts.length ? money(partsTotal(e.parts), e.currency) : text(''), e.rate ? { number: e.rate } : text(''), text(e.rateDate ?? ''), text(e.rateSource ?? ''), money(c.amountMinor, c.currency), text(c.currency),
      text(e.payers.map((p) => `${nameOf.get(p.memberId)}${e.payers.length > 1 ? ` ${toDecimalString(p.amountMinor, e.currency)}` : ''}`).join('; ')),
      ...group.members.map((m) => money(e.shares.find((s) => s.memberId === m.id)?.amountMinor ?? 0n, e.currency)),
      ...group.members.map((m) => money(nets.get(m.id) ?? 0n, c.currency)),
      text(e.notes ?? ''), text(e.occurredOn > today ? 'Upcoming, not in balances' : ''),
    ];
  });
  return [
    { name: 'Expenses', header, rows },
    { name: 'Balances', header: ['Name', 'Currency', 'Balance (above zero is owed to them)'], rows: group.balances.map((b) => [text(nameOf.get(b.memberId) ?? ''), text(b.currency), money(b.amountMinor, b.currency)]) },
  ];
}
export function personSheet(name: string, places: readonly { group: Group; memberId: string; list: readonly Expense[] }[]): Sheet {
  const rows = places.flatMap(({ group, memberId, list }) => list.filter((e) => e.counted).flatMap((e): Cell[][] => {
    const c = countedExpense(e, group.currency);
    const [line] = explainPair([c], memberId, group.myMemberId, c.currency);
    return line ? [[text(e.occurredOn), text(group.hidden ? '' : group.name), text(e.description), text(KIND[e.kind]), text(e.currency), money(e.amountMinor, e.currency), money(line.amountMinor, c.currency), text(c.currency)]] : [];
  }));
  return { name: 'Together', header: ['Date', 'Group', 'Description', 'Type', 'Currency', 'Amount', `${name} owes you (below zero: you owe)`, 'Counted in'], rows };
}

const toCsvPart = ({ header, rows }: Sheet) => csvRow(header.map(csvText)) + rows.map((r) => csvRow(r.map((c) => ('number' in c ? c.number : csvText(c.text))))).join('');
export const toCsv = (sheets: readonly Sheet[]): string => `\ufeff${sheets.map(toCsvPart).join('\r\n')}`;

// Spreadsheet files may not hold these control characters.
const xml = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
const column = (n: number): string => (n < 26 ? String.fromCharCode(65 + n) : column(Math.floor(n / 26) - 1) + column(n % 26));
function sheetXml({ header, rows }: Sheet): string {
  // Text goes in as text, never as a formula, so nothing in it can run.
  const cell = (c: Cell, r: number, i: number) => ('number' in c ? `<c r="${column(i)}${r}"><v>${c.number}</v></c>` : `<c r="${column(i)}${r}" t="inlineStr"${r === 1 ? ' s="1"' : ''}><is><t xml:space="preserve">${xml(c.text)}</t></is></c>`);
  const all = [header.map(text), ...rows];
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols><col min="1" max="${header.length}" width="16" customWidth="1"/></cols><sheetData>${all.map((cells, r) => `<row r="${r + 1}">${cells.map((c, i) => cell(c, r + 1, i)).join('')}</row>`).join('')}</sheetData></worksheet>`;
}
/** A small Excel file without a large library. */
export function toXlsx(sheets: readonly Sheet[]): Promise<Buffer> {
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const types = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const files: Record<string, string> = {
    '[Content_Types].xml': `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${types}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${types}.styles+xml"/>${sheets.map((_, n) => `<Override PartName="/xl/worksheets/sheet${n + 1}.xml" ContentType="${types}.worksheet+xml"/>`).join('')}</Types>`,
    '_rels/.rels': `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${head}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets>${sheets.map((s, n) => `<sheet name="${xml(s.name)}" sheetId="${n + 1}" r:id="rId${n + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, n) => `<Relationship Id="rId${n + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${n + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `${head}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`,
  };
  sheets.forEach((s, n) => { files[`xl/worksheets/sheet${n + 1}.xml`] = sheetXml(s); });
  return new Promise((resolve, reject) => {
    zip(Object.fromEntries(Object.entries(files).map(([path, body]) => [path, strToU8(body)])), { level: 6 }, (e, data) => (e ? reject(e) : resolve(Buffer.from(data))));
  });
}
export const fileName = (name: string, ext: string) => `${name.normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'export'}.${ext}`;
