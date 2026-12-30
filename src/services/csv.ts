/** Quotes a cell and stops spreadsheets running text as a formula. */
export function csvText(value: string): string {
  const safe = /^[\s]*[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
export const csvRow = (cells: string[]) => `${cells.join(',')}\r\n`;
