/**
 * Pure helpers for the assistant's Work Progress answers: reading relative date phrases from typed text,
 * matching a name/project mentioned in free text against a caller-supplied (already-authorized) list, and
 * summarizing a set of records. Self-contained on purpose (no app imports), so it can be tested on its own —
 * mirrors leavePlanner.ts's contract.
 */

export type ISODate = string;

const pad = (n: number) => String(n).padStart(2, '0');
const utc = (date: ISODate) => new Date(`${date}T00:00:00Z`);
const iso = (d: Date): ISODate => d.toISOString().slice(0, 10);

export function addDays(date: ISODate, days: number): ISODate {
  const d = utc(date);
  d.setUTCDate(d.getUTCDate() + days);
  return iso(d);
}

/** 0 = Sunday … 6 = Saturday */
const weekdayOf = (date: ISODate) => utc(date).getUTCDay();

/** Monday of the week containing `date`. */
function mondayOf(date: ISODate): ISODate {
  const dow = weekdayOf(date);
  return addDays(date, dow === 0 ? -6 : 1 - dow);
}

export interface DateRange {
  from: ISODate;
  to: ISODate;
  label: string;
}

/**
 * Reads a relative date phrase ("today", "yesterday", "this week", "last week", "this month", "last month")
 * from free text. Returns null when no recognizable phrase is found, so the caller can fall back to "no filter".
 */
export function parseRelativeRange(text: string, today: ISODate): DateRange | null {
  const t = text.toLowerCase();
  if (/\byesterday\b/.test(t)) {
    const y = addDays(today, -1);
    return { from: y, to: y, label: 'yesterday' };
  }
  if (/\btoday\b/.test(t)) return { from: today, to: today, label: 'today' };
  if (/\blast week\b/.test(t)) {
    const thisMonday = mondayOf(today);
    return { from: addDays(thisMonday, -7), to: addDays(thisMonday, -1), label: 'last week' };
  }
  if (/\bthis week\b/.test(t)) return { from: mondayOf(today), to: today, label: 'this week' };
  if (/\blast month\b/.test(t)) {
    const [y, m] = today.split('-').map(Number) as [number, number];
    const prevMonth = m === 1 ? 12 : m - 1;
    const prevYear = m === 1 ? y - 1 : y;
    const lastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
    return { from: `${prevYear}-${pad(prevMonth)}-01`, to: `${prevYear}-${pad(prevMonth)}-${pad(lastDay)}`, label: 'last month' };
  }
  if (/\bthis month\b/.test(t)) return { from: `${today.slice(0, 7)}-01`, to: today, label: 'this month' };
  return null;
}

/** Case-insensitive match of a name mentioned in free text against a caller-supplied, already-authorized list. */
export function matchEmployeeName<T extends { id: string; name: string }>(text: string, people: T[]): T | null {
  const words = text.toLowerCase().split(/\W+/).filter(Boolean);
  let best: T | null = null;
  for (const p of people) {
    const name = p.name.toLowerCase();
    const first = name.split(' ')[0];
    const hit = words.includes(first) || (name.length > 3 && text.toLowerCase().includes(name));
    if (hit && (!best || name.length > best.name.toLowerCase().length)) best = p;
  }
  return best;
}

/** Case-insensitive match of a project mentioned in free text against a caller-supplied, already-authorized list. */
export function matchProjectName<T extends { id: string; name: string; code?: string }>(text: string, projects: T[]): T | null {
  const words = text.toLowerCase().split(/\W+/).filter((w) => w.length >= 2);
  let best: T | null = null;
  for (const p of projects) {
    const haystack = `${p.name} ${p.code ?? ''}`.toLowerCase();
    if (words.some((w) => haystack.includes(w)) && (!best || haystack.length > `${best.name} ${best.code ?? ''}`.length)) best = p;
  }
  return best;
}

export interface ProgressCounts {
  total: number;
  completed: number;
  inProgress: number;
  blocked: number;
  notStarted: number;
  totalHours: number;
}

/** Pure aggregation over a set of work-progress rows — counts by status and total hours. */
export function summarizeProgress(rows: { workStatus: string; hoursSpent: number }[]): ProgressCounts {
  const counts: ProgressCounts = { total: rows.length, completed: 0, inProgress: 0, blocked: 0, notStarted: 0, totalHours: 0 };
  for (const r of rows) {
    counts.totalHours += r.hoursSpent;
    if (r.workStatus === 'completed') counts.completed++;
    else if (r.workStatus === 'in_progress') counts.inProgress++;
    else if (r.workStatus === 'blocked') counts.blocked++;
    else counts.notStarted++;
  }
  counts.totalHours = Math.round(counts.totalHours * 100) / 100;
  return counts;
}
