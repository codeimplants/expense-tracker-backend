import { categoryById, expenseFromImport, guessImport, openImport, parseTable, readDate, readImport, readNames, readNumber, uuidv7, verifyMoney } from '@app/contract';
import { describe, expect, it } from 'vitest';

const group = { currency: 'INR', me: 'Asha', members: ['Asha', 'Ben', 'Chitra'] };
function read(csv: string, over: Partial<typeof group> = {}) {
  const o = { ...group, ...over };
  const guess = guessImport(parseTable(csv), o.currency);
  const data = readImport(guess, o);
  const ids = data.people.map((_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  const nameOf = (id: string) => data.people[ids.indexOf(id)]!;
  const list = data.rows.map((r) => {
    const e = expenseFromImport(r, uuidv7(), uuidv7(), ids, null);
    verifyMoney(e, r.currency); // the server refuses anything that does not add up
    return [e.occurredOn, e.description, e.kind, `${e.amountMinor} ${e.currency}`, e.payers.map((p) => `${nameOf(p.memberId)} ${p.amountMinor}`).sort().join(', '), e.splitType === 'equal' ? `equal: ${e.shares.map((s) => nameOf(s.memberId)).sort().join(', ')}` : e.shares.map((s) => `${nameOf(s.memberId)} ${s.amountMinor}`).sort().join(', ')];
  });
  return { ...data, guess, list };
}

describe('one cell', () => {
  it('reads the ways apps write a date', () => {
    for (const s of ['2022-04-05', '2022/4/5', '2022-04-05T23:10:00Z', '20220405', '05/04/2022', '5.4.22', '5 Apr 2022', '05-April-2022', 'Apr 5, 2022', 'Tuesday, April 5th, 2022', '05/04/2022 18:30']) expect([s, readDate(s, 'dmy')]).toEqual([s, '2022-04-05']);
    expect(readDate('04/05/2022', 'mdy')).toBe('2022-04-05');
    for (const s of ['31/02/2022', '2022-13-01', 'Dinner', '12.50', '', '1/2']) expect([s, readDate(s, 'dmy')]).toEqual([s, null]);
  });
  it('reads the ways apps write an amount', () => {
    const cases: [string, string | null, boolean?][] = [['1200.5', '1200.5'], ['₹1,20,000.50', '120000.50'], ['Rs. 450', '450'], ['1.234,56 €', '1234.56'], ['12,5', '12.5'], ['1,200', '1200'], ['1.200', '1200', true], ['1.200', '1.200'], ['-45.00', '-45.00'], ['(45)', '-45'], ['−7', '-7'], ['USD 9.99', '9.99'], ['1.5E2', '150.000000'], ["1'200.00", '1200.00'], ['', null], ['abc', null], ['10;20', null], ['45 - 30', null], ['-1,234.5', '-1234.5']];
    for (const [text, want, comma] of cases) expect([text, readNumber(text, comma)]).toEqual([text, want]);
  });
  it('reads names with and without amounts', () => {
    expect(readNames('Asha 10.00; Ben 20')).toEqual([{ name: 'Asha', amount: '10.00' }, { name: 'Ben', amount: '20' }]);
    expect(readNames('Asha, Ben and Chitra Rao')).toEqual([{ name: 'Asha', amount: null }, { name: 'Ben', amount: null }, { name: 'Chitra Rao', amount: null }]);
    expect(readNames('Asha (₹50), Ben: 25,50')).toEqual([{ name: 'Asha', amount: '₹50' }, { name: 'Ben', amount: '25,50' }]);
    expect(['Roommate 2', 'Flat 402, Asha', 'Asha 90.00'].map((x) => readNames(x).map((n) => n.name))).toEqual([['Roommate 2'], ['Flat 402', 'Asha'], ['Asha']]);
  });
});

describe('files of other apps', () => {
  it('reads a list with who paid, for whom and the amounts of each', () => {
    const r = read('Who paid,Amount,Currency,For whom,Split amounts,Purpose,Category,Date & time,Exchange rate,Converted amount,Type,Receipt\nAsha,90,INR,Asha;Ben;Chitra,30;30;30,Dinner,,2022-04-20 20:15:00,,,expense,\nAsha;Ben,10;20,INR,Ben;Chitra,10;20,Boat,,2022-04-21 09:00:00,,,expense,\nBen,30,INR,Asha,30,Paid back,,2022-04-22 10:00:00,,,transfer,\n');
    expect(r.rejected).toEqual([]);
    expect(r.list).toEqual([['2022-04-20', 'Dinner', 'expense', '9000 INR', 'Asha 9000', 'Asha 3000, Ben 3000, Chitra 3000'], ['2022-04-21', 'Boat', 'expense', '3000 INR', 'Asha 1000, Ben 2000', 'Ben 1000, Chitra 2000'], ['2022-04-22', 'Paid back', 'transfer', '3000 INR', 'Ben 3000', 'Asha 3000']]);
  });
  it('reads a column for each person with their share, whatever is written around the name', () => {
    const r = read('Title;Amount;Currency;Date;Paid by;Category;Impacted to Asha;Impacted to Ben;Impacted to Dev\nHotel;1.200,00;EUR;05/04/2022;Asha;Lodging;400,00;400,00;400,00\nBier;10,01;EUR;13/04/2022;Dev;;5,01;5,00;\n', { currency: 'EUR' });
    expect([r.people, r.guess.plan.dateOrder, r.guess.datesUnsure]).toEqual([['Asha', 'Ben', 'Dev'], 'dmy', false]);
    expect(r.list).toEqual([['2022-04-05', 'Hotel', 'expense', '120000 EUR', 'Asha 120000', 'Asha 40000, Ben 40000, Dev 40000'], ['2022-04-13', 'Bier', 'expense', '1001 EUR', 'Dev 1001', 'Asha 501, Ben 500']]);
  });
  it('reads a column for each person with how their balance changed', () => {
    const r = read('Trip report\nMade on,1 May 2022\n\nWhen,What,Total,Asha,Ben,Chitra\n4/20/2022,Dinner,$90.00,60,-30,-30\n4/21/2022,Taxi,$10.00,-5,5,0\nTotal,,100,55,-25,-30\n');
    expect([r.guess.plan.people?.meaning, r.guess.plan.dateOrder, r.currencies, r.rejected]).toEqual(['net', 'mdy', ['USD'], []]);
    expect(r.list).toEqual([['2022-04-20', 'Dinner', 'expense', '9000 USD', 'Asha 9000', 'Asha 3000, Ben 3000, Chitra 3000'], ['2022-04-21', 'Taxi', 'expense', '1000 USD', 'Ben 1000', 'Asha 500, Ben 500']]);
  });
  it('shares the costs of one person’s own app between the people of the group', () => {
    const r = read('Date\tCategory\tNote\tAmount\tType\n20 Apr 2022\tGroceries\tVegetables\t-250.00\tExpense\n21 Apr 2022\tFood\tPizza\t-600\tExpense\n22 Apr 2022\tShopping\tShoes sent back\t100\tRefund\n');
    expect(r.list).toEqual([['2022-04-20', 'Vegetables', 'expense', '25000 INR', 'Asha 25000', 'equal: Asha, Ben, Chitra'], ['2022-04-21', 'Pizza', 'expense', '60000 INR', 'Asha 60000', 'equal: Asha, Ben, Chitra'], ['2022-04-22', 'Shoes sent back', 'income', '10000 INR', 'Asha 10000', 'equal: Asha, Ben, Chitra']]);
    expect(r.rows.map((x) => categoryById(expenseFromImport(x, uuidv7(), uuidv7(), ['a', 'b', 'c'], null).categoryId).key)).toEqual(['groceries', 'restaurant', 'shopping']);
  });
  it('reads a file without headings', () => {
    const r = read('2022-04-20,Dinner,900\n2022-04-21,Taxi,300\n');
    expect([r.guess.file.header, r.list.map((x) => x.slice(0, 4))]).toEqual([['Column 1', 'Column 2', 'Column 3'], [['2022-04-20', 'Dinner', 'expense', '90000 INR'], ['2022-04-21', 'Taxi', 'expense', '30000 INR']]]);
  });
  it('says what is wrong with a row, and leaves it out', () => {
    const r = read('Date,Description,Amount,Currency,Paid by,Split between\nsoon,A,10,INR,Asha,Ben\n2022-04-20,B,ten,INR,Asha,Ben\n2022-04-20,C,0,INR,Asha,Ben\n2022-04-20,D,10,XQZ,Asha,Ben\n2022-04-20,E,10,INR,,Ben\n2022-04-20,F,10,INR,Asha,Ben 3; Asha 4\n2022-04-20,G,10,INR,me,Ben\n');
    expect(r.rejected.map((x) => [x.line, x.reason])).toEqual([[2, 'The date could not be read.'], [3, 'An amount could not be read.'], [4, 'The cost is not above zero.'], [5, 'The currency “XQZ” is not known.'], [6, 'This row does not say who paid.'], [7, 'The people’s shares do not add up to the cost.']]);
    expect(r.list).toEqual([['2022-04-20', 'G', 'expense', '1000 INR', 'Asha 1000', 'equal: Ben']]);
  });
  it('knows a row again whichever columns were chosen, and tells copies apart', () => {
    const csv = 'Date,Title,Amount,Paid by\n2022-04-20,Tea,10,Ben\n2022-04-20,Tea,10,Ben\n';
    const { guess, rows } = read(csv);
    const other = readImport({ ...guess, plan: { ...guess.plan, paidBy: null } }, group);
    expect(other.rows.map((r) => r.key)).toEqual(rows.map((r) => r.key));
    expect(new Set(rows.map((r) => r.key)).size).toBe(2);
  });
  it('includes people who never paid when nobody says who shares', () => {
    const csv = (a: string, b: string) => `Date,Title,Amount,Paid by\n2022-04-20,Tea,90,${a}\n2022-04-21,Cake,60,${b}\n`;
    const known = read(csv('Asha', 'Ben'));
    expect([known.everyone, known.list[0]![5]]).toEqual(['group', 'equal: Asha, Ben, Chitra']);
    // Ash may well be Asha, so the group is not added on top.
    const unsure = read(csv('Ash', 'Ben'));
    expect([unsure.everyone, unsure.list[0]![5]]).toEqual(['file', 'equal: Ash, Ben']);
    const chosen = readImport({ ...unsure.guess, plan: { ...unsure.guess.plan, everyone: 'group' } }, group);
    expect(chosen.people).toEqual(['Ash', 'Ben', 'Asha', 'Chitra']);
    const blank = read('Date,Title,Amount,Paid by,Split between\n2022-04-20,Tea,90,Asha,\n2022-04-21,Cake,60,Ben,Ben\n');
    expect(blank.list.map((x) => x[5])).toEqual(['equal: Asha, Ben, Chitra', 'equal: Ben']);
    expect(read('Date,Title,Amount,Paid by,Split between\n2022-04-21,Cake,60,Ben,Asha\n').people).toEqual(['Ben', 'Asha']);
  });
  it('still reads Splitwise files as before, and refuses what is not a list of expenses', () => {
    const file = openImport([parseTable('Date,Description,Category,Cost,Currency,Asha,Ben\n\n2022-04-20,Dinner,Dining out,90.00,INR,45.00,-45.00\n')], 'INR');
    expect('splitwise' in file && file.splitwise.rows).toHaveLength(1);
    expect(() => openImport([parseTable('hello\nworld\n')], 'INR')).toThrow('No table with dates and amounts');
    const picked = openImport([[['Name', 'Balance'], ['Asha', '5']], [['Date', 'Title', 'Amount'], ['2022-04-20', 'Tea', '10']]], 'INR');
    expect('guess' in picked && picked.guess.file.header).toEqual(['Date', 'Title', 'Amount']);
  });
});
