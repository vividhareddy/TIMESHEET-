/** Builds CSV text for server-generated files (template, error reports, exports). */

// A cell starting with one of these could be read as a formula by Excel/Sheets ("CSV injection").
const FORMULA_PREFIX = /^[=+\-@\t\r]/;

/** Quotes a cell per RFC4180 and defuses a leading formula character with a leading apostrophe. */
export function csvCell(value: unknown): string {
  let s = value == null ? '' : String(value);
  if (FORMULA_PREFIX.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildCsv(rows: ReadonlyArray<ReadonlyArray<unknown>>): string {
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
