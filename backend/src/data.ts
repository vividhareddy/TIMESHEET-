/** Shared loaders and document → API mappers for the operational modules (shapes match frontend/src/types). */
import type { ClientSession, Model } from 'mongoose';
import { EMPLOYEE_PUBLIC_FIELDS, EmployeeModel, employeeFromDoc, type Employee, type EmployeeLean } from './models/employee.js';
import { Calendar as CalendarModel, Holiday } from './models/calendar.js';
import { AllocationModel } from './models/project.js';
import { LeaveRequestModel } from './models/requests.js';
import { LeaveType, LeaveBalance, LeaveBalanceTransaction } from './models/leave.js';
import { TimesheetEvent, TimesheetModel, timesheetEntryId, type ActivityKind, type TrainingSource } from './models/timesheet.js';
import type { CalendarLike } from './lib/workCalc.js';

/** The transaction a query belongs to, or null / undefined when it runs on its own. */
export type Tx = ClientSession | null | undefined;

const iso = (d: Date | null | undefined): string | undefined => (d ? d.toISOString() : undefined);
/** Omits keys whose value is undefined or null (the frontend uses optional fields, not nulls). */
const compact = <T>(o: Record<string, unknown>): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as T;

/**
 * Takes a write lock on one document for the rest of the transaction (the equivalent of
 * SELECT … FOR UPDATE) and returns it, or null when nothing matches. A concurrent transaction
 * touching the same document conflicts and is retried after this one finishes, so checks made
 * after locking cannot be invalidated by a parallel request.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function lockDoc<T>(model: Model<any>, filter: Record<string, unknown>, session: ClientSession): Promise<T | null> {
  return model.findOneAndUpdate(filter, { $inc: { __v: 1 } }, { session, returnDocument: 'after', timestamps: false }).lean<T>().exec();
}

// ---------------------------------------------------------------- employees

export async function loadEmployees(org: string, tx?: Tx): Promise<Map<string, Employee>> {
  const docs = await EmployeeModel.find({ organisationId: org }).select(EMPLOYEE_PUBLIC_FIELDS).session(tx ?? null).lean<EmployeeLean[]>();
  return new Map(docs.map((d) => [d._id, employeeFromDoc(d)]));
}

// ---------------------------------------------------------------- calendars

export type Calendar = CalendarLike & { id: string };

export async function loadCalendars(org: string, tx?: Tx): Promise<Map<string, Calendar>> {
  const calendars = await CalendarModel.find({ organisationId: org }).session(tx ?? null).lean();
  const holidays = await Holiday.find({ calendarId: { $in: calendars.map((c) => c._id) } }).session(tx ?? null).lean();
  return new Map(
    calendars.map((c) => [
      c._id,
      {
        id: c._id,
        workingDays: c.workingDays,
        hoursPerDay: c.hoursPerDay,
        holidays: holidays.filter((h) => h.calendarId === c._id).map((h) => ({ date: h.date, name: h.name, type: h.type })),
      },
    ]),
  );
}

// -------------------------------------------------------------- allocations

export interface Allocation {
  id: string;
  employeeId: string;
  projectId: string;
  projectRole: string;
  weeklyHours: number;
  startDate: string;
  endDate: string;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AllocationLean {
  _id: string;
  employeeId: string;
  projectId: string;
  projectRole: string;
  weeklyHours: number;
  startDate: string;
  endDate: string;
  createdBy?: string | null;
  updatedBy?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export const toAllocation = (d: AllocationLean): Allocation => ({
  id: d._id,
  employeeId: d.employeeId,
  projectId: d.projectId,
  projectRole: d.projectRole,
  weeklyHours: d.weeklyHours,
  startDate: d.startDate,
  endDate: d.endDate,
  createdBy: d.createdBy ?? null,
  updatedBy: d.updatedBy ?? null,
  createdAt: (d.createdAt ?? new Date(0)).toISOString(),
  updatedAt: (d.updatedAt ?? new Date(0)).toISOString(),
});

/** Allocations overlapping [from, to] (both optional). */
export async function loadAllocations(org: string, range?: { from?: string; to?: string; employeeIds?: string[] }, tx?: Tx): Promise<Allocation[]> {
  const filter: Record<string, unknown> = { organisationId: org };
  if (range?.from) filter.endDate = { $gte: range.from };
  if (range?.to) filter.startDate = { $lte: range.to };
  if (range?.employeeIds) filter.employeeId = { $in: range.employeeIds };
  const docs = await AllocationModel.find(filter).sort({ startDate: 1, _id: 1 }).session(tx ?? null).lean<AllocationLean[]>();
  return docs.map(toAllocation);
}

// -------------------------------------------------------------------- leave

export interface LeaveRequest {
  id: string;
  employeeId: string;
  leaveTypeId?: string;
  groupId?: string;
  date: string;
  duration: 'full' | 'half';
  halfSession?: 'morning' | 'afternoon';
  hours: number;
  days: number;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  appliedOn: string;
  reviewerId?: string;
  reviewerComment?: string;
  reviewedAt?: string;
}

export interface LeaveLean {
  _id: string;
  employeeId: string;
  leaveTypeId?: string | null;
  groupId?: string | null;
  date: string;
  duration: 'full' | 'half';
  halfSession?: 'morning' | 'afternoon' | null;
  hours: number;
  days: number;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'cancelled';
  appliedOn: Date;
  reviewerId?: string | null;
  reviewerComment?: string | null;
  reviewedAt?: Date | null;
}

export const toLeave = (d: LeaveLean): LeaveRequest =>
  compact<LeaveRequest>({
    id: d._id,
    employeeId: d.employeeId,
    leaveTypeId: d.leaveTypeId,
    groupId: d.groupId,
    date: d.date,
    duration: d.duration,
    halfSession: d.halfSession,
    hours: d.hours,
    days: d.days ?? 1,
    reason: d.reason,
    status: d.status === 'withdrawn' ? 'cancelled' : d.status,
    appliedOn: d.appliedOn.toISOString(),
    reviewerId: d.reviewerId,
    reviewerComment: d.reviewerComment,
    reviewedAt: iso(d.reviewedAt),
  });

/** Approved leave in [from, to] — the only leave that reduces expected hours. */
export async function loadApprovedLeaves(org: string, from: string, to: string, tx?: Tx): Promise<LeaveRequest[]> {
  const docs = await LeaveRequestModel.find({ organisationId: org, status: 'approved', date: { $gte: from, $lte: to } }).session(tx ?? null).lean<LeaveLean[]>();
  return docs.map(toLeave);
}

// --------------------------------------------------------- leave management

export interface LeaveType {
  id: string;
  name: string;
  code: string;
  description: string;
  annualEntitlement: number;
  allowHalfDay: boolean;
  requireDocument: boolean;
  allowNegativeBalance: boolean;
  allowCarryForward: boolean;
  maxCarryForward: number;
  isActive: boolean;
  createdBy?: string;
  updatedBy?: string;
}

export interface LeaveTypeLean {
  _id: string;
  name: string;
  code: string;
  description: string;
  annualEntitlement: number;
  allowHalfDay: boolean;
  requireDocument: boolean;
  allowNegativeBalance: boolean;
  allowCarryForward: boolean;
  maxCarryForward: number;
  isActive: boolean;
  createdBy?: string | null;
  updatedBy?: string | null;
}

export const toLeaveType = (d: LeaveTypeLean): LeaveType =>
  compact<LeaveType>({
    id: d._id,
    name: d.name,
    code: d.code,
    description: d.description ?? '',
    annualEntitlement: d.annualEntitlement,
    allowHalfDay: d.allowHalfDay,
    requireDocument: d.requireDocument,
    allowNegativeBalance: d.allowNegativeBalance,
    allowCarryForward: d.allowCarryForward,
    maxCarryForward: d.maxCarryForward,
    isActive: d.isActive,
    createdBy: d.createdBy,
    updatedBy: d.updatedBy,
  });

export async function loadLeaveTypes(org: string, tx?: Tx): Promise<LeaveType[]> {
  const docs = await LeaveType.find({ organisationId: org }).sort({ name: 1 }).session(tx ?? null).lean<LeaveTypeLean[]>();
  return docs.map(toLeaveType);
}

export interface LeaveBalance {
  id: string;
  employeeId: string;
  leaveTypeId: string;
  year: number;
  entitlement: number;
  carriedForward: number;
  used: number;
  pending: number;
  adjusted: number;
  available: number;
}

export interface LeaveBalanceLean {
  _id: string;
  employeeId: string;
  leaveTypeId: string;
  year: number;
  entitlement: number;
  carriedForward: number;
  used: number;
  pending: number;
  adjusted: number;
}

/** `available` is always derived, never stored, so it can never drift from the counters that make it up. */
export const toLeaveBalance = (d: LeaveBalanceLean): LeaveBalance => ({
  id: d._id,
  employeeId: d.employeeId,
  leaveTypeId: d.leaveTypeId,
  year: d.year,
  entitlement: d.entitlement,
  carriedForward: d.carriedForward,
  used: d.used,
  pending: d.pending,
  adjusted: d.adjusted,
  available: Math.round((d.entitlement + d.carriedForward + d.adjusted - d.used - d.pending) * 100) / 100,
});

export async function loadLeaveBalances(org: string, year: number, employeeIds?: string[], tx?: Tx): Promise<LeaveBalance[]> {
  const filter: Record<string, unknown> = { organisationId: org, year };
  if (employeeIds) filter.employeeId = { $in: employeeIds };
  const docs = await LeaveBalance.find(filter).session(tx ?? null).lean<LeaveBalanceLean[]>();
  return docs.map(toLeaveBalance);
}

export interface LeaveBalanceTransaction {
  id: string;
  employeeId: string;
  leaveTypeId: string;
  year: number;
  type: string;
  amount: number;
  previousBalance: number;
  newBalance: number;
  reason: string;
  performedBy?: string;
  leaveRequestGroupId?: string;
  createdAt: string;
}

export interface LeaveBalanceTransactionLean {
  _id: string;
  employeeId: string;
  leaveTypeId: string;
  year: number;
  type: string;
  amount: number;
  previousBalance: number;
  newBalance: number;
  reason: string;
  performedBy?: string | null;
  leaveRequestGroupId?: string | null;
  createdAt: Date;
}

export const toLeaveBalanceTransaction = (d: LeaveBalanceTransactionLean): LeaveBalanceTransaction =>
  compact<LeaveBalanceTransaction>({
    id: d._id,
    employeeId: d.employeeId,
    leaveTypeId: d.leaveTypeId,
    year: d.year,
    type: d.type,
    amount: d.amount,
    previousBalance: d.previousBalance,
    newBalance: d.newBalance,
    reason: d.reason,
    performedBy: d.performedBy,
    leaveRequestGroupId: d.leaveRequestGroupId,
    createdAt: d.createdAt.toISOString(),
  });

export async function loadLeaveBalanceTransactions(org: string, employeeId?: string, tx?: Tx): Promise<LeaveBalanceTransaction[]> {
  const filter: Record<string, unknown> = { organisationId: org };
  if (employeeId) filter.employeeId = employeeId;
  const docs = await LeaveBalanceTransaction.find(filter).sort({ createdAt: -1 }).limit(200).session(tx ?? null).lean<LeaveBalanceTransactionLean[]>();
  return docs.map(toLeaveBalanceTransaction);
}

// ----------------------------------------------------------------- overtime

export interface OvertimeRequest {
  id: string;
  employeeId: string;
  projectId: string;
  weekStart: string;
  date?: string;
  hours: number;
  reason: string;
  source: 'timesheet' | 'pre_approval';
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  reviewerId?: string;
  reviewerComment?: string;
  reviewedAt?: string;
  timesheetId?: string;
}

export interface OvertimeLean {
  _id: string;
  employeeId: string;
  projectId: string;
  weekStart: string;
  date?: string | null;
  hours: number;
  reason: string;
  source: 'timesheet' | 'pre_approval';
  status: 'pending' | 'approved' | 'rejected';
  createdAt: Date;
  reviewerId?: string | null;
  reviewerComment?: string | null;
  reviewedAt?: Date | null;
  timesheetId?: string | null;
}

export const toOvertime = (d: OvertimeLean): OvertimeRequest =>
  compact<OvertimeRequest>({
    id: d._id,
    employeeId: d.employeeId,
    projectId: d.projectId,
    weekStart: d.weekStart,
    date: d.date,
    hours: d.hours,
    reason: d.reason,
    source: d.source,
    status: d.status,
    createdAt: d.createdAt.toISOString(),
    reviewerId: d.reviewerId,
    reviewerComment: d.reviewerComment,
    reviewedAt: iso(d.reviewedAt),
    timesheetId: d.timesheetId,
  });

// --------------------------------------------------------------- timesheets

export type EntryStatus = 'draft' | 'pending' | 'approved' | 'rejected' | 'returned';

export type EntryType = 'regular' | 'half_day' | 'overtime' | 'leave' | 'holiday';

export type TaskStatus = 'not_started' | 'in_progress' | 'completed' | 'blocked';

/** One task/activity logged against a project on one specific day (0 = Monday .. 6 = Sunday). */
export interface TimesheetTask {
  id: string;
  day: number;
  title: string;
  description: string;
  hoursSpent: number;
  status: TaskStatus;
  blockers: string;
}

export interface TimesheetEntry {
  projectId: string;
  hours: number[];
  /** Per-day label (Monday..Sunday), independent of the approval `status` below. */
  entryTypes: EntryType[];
  description: string;
  tasks: TimesheetTask[];
  status: EntryStatus;
  managerComment?: string;
  originalHours?: number[];
  reviewedBy?: string;
  reviewedAt?: string;
}

export interface ApprovalEvent {
  id: string;
  at: string;
  actorId: string;
  action: string;
  projectId?: string;
  entryId?: string;
  activityKind?: ActivityKind;
  activityName?: string;
  comment?: string;
}

export interface Timesheet {
  id: string;
  employeeId: string;
  weekStart: string;
  entries: TimesheetEntry[];
  activities?: Exclude<WorkActivityEntry, TimesheetEntry>[];
  submittedAt?: string;
  updatedAt: string;
  history: ApprovalEvent[];
}

interface StoredEntryFields {
  hours: number[];
  entryTypes?: EntryType[] | null;
  originalHours?: number[] | null;
  description?: string;
  tasks?: TimesheetTask[] | null;
  status: EntryStatus;
  managerComment?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: Date | null;
  updatedAt?: Date;
}

/** Project row used by the current, project-only workflow. */
export interface EntryLean extends StoredEntryFields {
  projectId: string;
  activityKind?: 'project';
  entryId?: string;
}

type ManualActivity =
  | { activityKind: 'training'; name: string; trainingSource: TrainingSource; lmsCourseId?: string }
  | { activityKind: 'event'; name: string; trainingSource?: never; lmsCourseId?: never };

export type WorkActivityEntryLean = EntryLean | (StoredEntryFields & ManualActivity & {
  entryId: string;
  projectId?: never;
  description: string;
});

export type WorkActivityEntry =
  | (TimesheetEntry & { activityKind: 'project'; entryId: string })
  | (Omit<TimesheetEntry, 'projectId'> & ManualActivity & { entryId: string; projectId?: never });

export const isProjectWorkEntry = (entry: WorkActivityEntryLean): entry is EntryLean =>
  entry.activityKind === undefined || entry.activityKind === 'project';

export interface TimesheetLean {
  _id: string;
  organisationId: string;
  employeeId: string;
  weekStart: string;
  submittedAt?: Date | null;
  updatedAt: Date;
  entries: EntryLean[];
}

export type WorkActivityTimesheetLean = Omit<TimesheetLean, 'entries'> & { entries: WorkActivityEntryLean[] };

interface EventLean {
  _id: string;
  timesheetId: string;
  at: Date;
  actorId: string;
  action: string;
  projectId?: string | null;
  entryId?: string;
  activityKind?: ActivityKind;
  activityName?: string;
  comment?: string | null;
}

function entryFields(e: StoredEntryFields): Omit<TimesheetEntry, 'projectId'> {
  return compact<Omit<TimesheetEntry, 'projectId'>>({
    hours: e.hours,
    entryTypes: e.entryTypes?.length === 7 ? e.entryTypes : Array(7).fill('regular'),
    description: e.description ?? '',
    tasks: e.tasks ?? [],
    status: e.status,
    managerComment: e.managerComment,
    originalHours: e.originalHours?.length ? e.originalHours : undefined,
    reviewedBy: e.reviewedBy,
    reviewedAt: iso(e.reviewedAt),
  });
}

export const toEntry = (e: EntryLean): TimesheetEntry => ({ projectId: e.projectId, ...entryFields(e) });

/** Activity-aware mapper for later workflows. Legacy IDs are normalized without updating records. */
export function toWorkActivityEntry(entry: WorkActivityEntryLean): WorkActivityEntry {
  const fields = entryFields(entry);
  if (isProjectWorkEntry(entry)) {
    return { ...fields, activityKind: 'project', entryId: timesheetEntryId(entry) ?? entry.projectId, projectId: entry.projectId };
  }
  const { activityKind, entryId, name } = entry;
  if (activityKind === 'event') return { ...fields, activityKind, entryId, name };
  return {
    ...fields, activityKind, entryId, name, trainingSource: entry.trainingSource,
    ...(entry.lmsCourseId === undefined ? {} : { lmsCourseId: entry.lmsCourseId }),
  };
}

export interface TimesheetFilter {
  ids?: string[];
  employeeIds?: string[];
  weekStart?: string;
  from?: string;
  to?: string;
  includeActivities?: boolean;
  activityEmployeeIds?: Set<string>;
}

/** Loads timesheets (entries are embedded) and their history in two queries. */
export type WorkActivityTimesheet = Omit<Timesheet, 'entries'> & { entries: WorkActivityEntry[] };

export function fetchTimesheets(org: string, f?: TimesheetFilter, tx?: Tx): Promise<Timesheet[]>;
export function fetchTimesheets(org: string, f: TimesheetFilter, tx: Tx | undefined, activities: true): Promise<WorkActivityTimesheet[]>;
export async function fetchTimesheets(org: string, f: TimesheetFilter = {}, tx?: Tx, activities = false): Promise<(Timesheet | WorkActivityTimesheet)[]> {
  const filter: Record<string, unknown> = { organisationId: org };
  if (f.ids) filter._id = { $in: f.ids };
  if (f.employeeIds) filter.employeeId = { $in: f.employeeIds };
  if (f.weekStart) filter.weekStart = f.weekStart;
  else if (f.from || f.to) filter.weekStart = { ...(f.from ? { $gte: f.from } : {}), ...(f.to ? { $lte: f.to } : {}) };

  const sheets = await TimesheetModel.find(filter).sort({ weekStart: -1, employeeId: 1 }).session(tx ?? null).lean<WorkActivityTimesheetLean[]>();
  if (!sheets.length) return [];
  const events = await TimesheetEvent.find({ timesheetId: { $in: sheets.map((t) => t._id) } }).sort({ at: 1, _id: 1 }).session(tx ?? null).lean<EventLean[]>();
  const history = new Map<string, ApprovalEvent[]>();
  for (const h of events) {
    const list = history.get(h.timesheetId) ?? [];
    list.push(compact<ApprovalEvent>({
      id: h._id, at: h.at.toISOString(), actorId: h.actorId, action: h.action, projectId: h.projectId,
      entryId: h.entryId, activityKind: h.activityKind, activityName: h.activityName, comment: h.comment,
    }));
    history.set(h.timesheetId, list);
  }
  return sheets.map((t) => {
    const includeManual = f.includeActivities && (!f.activityEmployeeIds || f.activityEmployeeIds.has(t.employeeId));
    const fields = {
      ...compact<Omit<Timesheet, 'entries' | 'history'>>({ id: t._id, employeeId: t.employeeId, weekStart: t.weekStart, submittedAt: iso(t.submittedAt), updatedAt: t.updatedAt.toISOString() }),
      history: (history.get(t._id) ?? []).filter((event) => activities || includeManual || !event.entryId || event.activityKind === 'project'),
    };
    if (activities) return { ...fields, entries: (t.entries ?? []).map(toWorkActivityEntry) };
    const rows = t.entries ?? [];
    const manual = includeManual ? rows.map(toWorkActivityEntry).filter((entry) => entry.activityKind !== 'project') : [];
    return { ...fields, entries: rows.filter(isProjectWorkEntry).map(toEntry), ...(manual.length ? { activities: manual } : {}) };
  });
}

/** Number of timesheet entries per status among the timesheets matching `match` and entries matching `entry`. */
export async function countEntriesByStatus(match: Record<string, unknown>, entry: Record<string, unknown> = {}): Promise<Map<EntryStatus, number>> {
  const prefixed = Object.fromEntries(Object.entries(entry).map(([k, v]) => [`entries.${k}`, v]));
  const rows = await TimesheetModel.aggregate<{ _id: EntryStatus; n: number }>([
    { $match: { ...match, ...(Object.keys(entry).length ? { entries: { $elemMatch: entry } } : {}) } },
    { $unwind: '$entries' },
    ...(Object.keys(prefixed).length ? [{ $match: prefixed }] : []),
    { $group: { _id: '$entries.status', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.n]));
}

export const isEntryLocked = (status: EntryStatus): boolean => status === 'pending' || status === 'approved';
