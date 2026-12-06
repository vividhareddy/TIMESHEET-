/** Timesheet, approval, leave and overtime workflows — the rules the Express backend must enforce. */
import type { ApprovalEvent, Employee, EntryType, LeaveRequest, OvertimeRequest, Timesheet, TimesheetEntry, TimesheetTask } from '@/types';
import type { ApprovalItem, LeaveApplyRequest, ModifyHoursRequest, OvertimeCreateRequest, ReviewRequest, SaveTimesheetRequest, TeamAvailability } from '@/types/api';
import { addDays, currentWeekStart, startOfWeek } from '@/utils/date';
import { sum } from '@/utils/format';
import { allocationsForWeek, computeOvertime, entryTotal, expectedWeekHours, halfDayHours, isEntryLocked, isWorkingDay, leaveHours, timesheetTotal } from '@/utils/timesheet';
import { badRequest, conflict, forbidden, newId, notFound, required, route } from '../http';
import { applyMockBalanceChange, calendarOf, canSee, db, ensureMockBalance, leaveGroup, leaveTeammateIds, managedProjectIds, mockAvailable, visibleEmployeeIds } from './scope';

const nowIso = () => new Date().toISOString();

function findTimesheet(id: string): Timesheet {
  const ts = db().timesheets.find((t) => t.id === id);
  if (!ts) throw notFound('Timesheet');
  return ts;
}

function employeeOf(id: string): Employee {
  const e = db().employees.find((x) => x.id === id);
  if (!e) throw notFound('Employee');
  return e;
}

/** Keep auto-flagged overtime records in sync with submitted hours. */
function syncOvertime(ts: Timesheet): void {
  const { policy } = db();
  if (!policy.enabled || !policy.autoFlag) return;
  const emp = employeeOf(ts.employeeId);
  const submitted = ts.entries.filter((e) => e.status !== 'draft');
  const acceptingProjectIds = new Set(db().projects.filter((p) => p.overtimeAccepted).map((p) => p.id));
  const breakdown = computeOvertime(submitted, ts.weekStart, calendarOf(emp), policy, undefined, acceptingProjectIds);
  for (const [projectId, hours] of Object.entries(breakdown.byProject)) {
    const existing = db().overtime.find((o) => o.timesheetId === ts.id && o.projectId === projectId && o.source === 'timesheet');
    if (existing) {
      if (existing.status === 'pending') existing.hours = hours;
      continue;
    }
    db().overtime.push({
      id: newId('ot'),
      employeeId: ts.employeeId,
      projectId,
      weekStart: ts.weekStart,
      hours,
      reason: 'Additional hours flagged automatically from the submitted timesheet.',
      source: 'timesheet',
      status: 'pending',
      createdAt: nowIso(),
      timesheetId: ts.id,
    });
  }
  db().overtime = db().overtime.filter(
    (o) => !(o.timesheetId === ts.id && o.source === 'timesheet' && o.status === 'pending' && !breakdown.byProject[o.projectId]),
  );
}

function validateHours(hours: unknown, increment: number): number[] {
  if (!Array.isArray(hours) || hours.length !== 7) throw badRequest('Each entry needs 7 daily values (Monday–Sunday).');
  return hours.map((h) => {
    const v = Number(h);
    if (!Number.isFinite(v) || v < 0 || v > 24) throw badRequest('Daily hours must be between 0 and 24.');
    if (Math.abs(v / increment - Math.round(v / increment)) > 1e-9) throw badRequest(`Hours must be in ${increment}-hour increments.`);
    return v;
  });
}

const ENTRY_TYPES: EntryType[] = ['regular', 'half_day', 'overtime', 'leave', 'holiday'];
const TASK_STATUSES: TimesheetTask['status'][] = ['not_started', 'in_progress', 'completed', 'blocked'];
const MIN_TASK_HOURS = 0.01;
const MAX_TASK_HOURS = 12;

/** Defaults to 7 days of 'regular' when omitted, so older clients keep working unchanged. */
function validateEntryTypes(entryTypes: unknown): EntryType[] {
  if (entryTypes === undefined) return Array(7).fill('regular');
  if (!Array.isArray(entryTypes) || entryTypes.length !== 7) throw badRequest('Each entry needs 7 daily entry types (Monday–Sunday).');
  return entryTypes.map((t) => {
    if (!ENTRY_TYPES.includes(t)) throw badRequest(`Unknown entry type "${t}".`);
    return t as EntryType;
  });
}

/** Mirrors routes/timesheets.ts's validateTasks: tasks are the sole source of a day's hours. */
function validateTasks(raw: unknown): TimesheetTask[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw badRequest('Tasks must be a list.');
  return raw.map((item) => {
    const r = (item ?? {}) as Record<string, unknown>;
    const day = Number(r.day);
    if (!Number.isInteger(day) || day < 0 || day > 6) throw badRequest('Each task needs a valid day (Monday–Sunday).');
    const title = String(r.title ?? '').trim();
    if (!title) throw badRequest('Each task needs a title.');
    const hoursSpent = Number(r.hoursSpent);
    if (!Number.isFinite(hoursSpent) || hoursSpent < MIN_TASK_HOURS || hoursSpent > MAX_TASK_HOURS) {
      throw badRequest(`A task's hours must be between ${MIN_TASK_HOURS} and ${MAX_TASK_HOURS}.`);
    }
    const status = TASK_STATUSES.includes(r.status as TimesheetTask['status']) ? (r.status as TimesheetTask['status']) : 'not_started';
    return {
      id: String(r.id ?? '') || crypto.randomUUID(),
      day,
      title,
      description: String(r.description ?? '').trim(),
      hoursSpent,
      status,
      blockers: String(r.blockers ?? '').trim(),
    };
  });
}

function saveOwnTimesheet(user: Employee, body: SaveTimesheetRequest, submit: boolean): Timesheet {
  required(body as unknown as Record<string, unknown>, { weekStart: 'Week' });
  const weekStart = startOfWeek(body.weekStart);
  const { settings } = db();
  const existing = db().timesheets.find((t) => t.employeeId === user.id && t.weekStart === weekStart);
  const allowedProjects = new Set([
    ...allocationsForWeek(db().allocations, user.id, weekStart).map((a) => a.projectId),
    ...(existing?.entries.map((e) => e.projectId) ?? []),
  ]);

  // Authoritative half-day value — the client's auto-calculated figure is a preview only; the
  // server recomputes it from the employee's own schedule so the two can never drift apart.
  const halfDay = halfDayHours(user, calendarOf(user));

  const entries: TimesheetEntry[] = (body.entries ?? []).map((input) => {
    if (!allowedProjects.has(input.projectId)) throw forbidden('You can only record time on projects you are allocated to for this week.');
    const prev = existing?.entries.find((e) => e.projectId === input.projectId);
    if (prev && isEntryLocked(prev.status)) return prev; // locked entries are never changed by the employee
    const entryTypes = validateEntryTypes(input.entryTypes);
    // Tasks describe the work done (and still drive progress reporting) but no longer determine the
    // hours — the employee enters hours directly. A task on a day that isn't regular/overtime is dropped.
    const tasks = validateTasks(input.tasks).filter((t) => entryTypes[t.day] === 'regular' || entryTypes[t.day] === 'overtime');
    const hours = validateHours(input.hours, settings.hourIncrement).map((h, i) => {
      if (entryTypes[i] === 'half_day') return halfDay; // server-computed, never trusts the client's value
      if (entryTypes[i] === 'leave' || entryTypes[i] === 'holiday') return 0; // tracked separately; no project hours that day
      return h;
    });
    if (!settings.allowWeekendEntry && hours[5] + hours[6] > 0) throw badRequest('Weekend entries are not allowed by your organisation.');
    // Deprecated: no longer written from the client. Old stored text is carried over untouched.
    return { ...prev, projectId: input.projectId, hours, entryTypes, tasks, description: prev?.description ?? '', status: prev?.status ?? 'draft' };
  });
  // Locked entries omitted from the payload are preserved.
  for (const prev of existing?.entries ?? []) if (isEntryLocked(prev.status) && !entries.some((e) => e.projectId === prev.projectId)) entries.push(prev);

  const daily = Array.from({ length: 7 }, (_, i) => sum(entries.map((e) => e.hours[i])));
  if (daily.some((d) => d > 24)) throw badRequest('A day cannot exceed 24 hours in total.');

  if (submit) {
    if (weekStart > currentWeekStart()) throw badRequest('Future weeks can only be saved as a draft.');
    const editable = entries.filter((e) => !isEntryLocked(e.status));
    if (!editable.length) throw conflict('All entries for this week are already submitted.');
    if (sum(editable.map(entryTotal)) <= 0) throw badRequest('Enter your project hours before submitting.');
    // Mirrors routes/timesheets.ts: the adjusted weekly target (daily target × working days, minus
    // approved leave/holiday hours) must be met before submitting.
    const weeklyExpected = expectedWeekHours(user, calendarOf(user), db().leaves, weekStart);
    const weeklyEntered = sum(daily);
    if (weeklyEntered < weeklyExpected) {
      throw badRequest(`You have logged ${weeklyEntered}h this week, below your expected ${weeklyExpected}h (adjusted for approved leave and holidays). Enter at least ${weeklyExpected}h before submitting.`);
    }
    if (settings.requireDescription) {
      const missing = editable.find((e) => entryTotal(e) > 0 && e.tasks.length === 0);
      if (missing) {
        const name = db().projects.find((p) => p.id === missing.projectId)?.name ?? 'a project';
        throw badRequest(`Add at least one task for ${name} before submitting.`, { [missing.projectId]: 'At least one task is required.' });
      }
    }
    for (const e of editable) {
      e.status = 'pending';
    }
  }

  const wasSubmitted = existing?.entries.some((e) => e.status !== 'draft') ?? false;
  const event: ApprovalEvent = {
    id: newId('evt'),
    at: nowIso(),
    actorId: user.id,
    action: submit ? (wasSubmitted ? 'resubmitted' : 'submitted') : 'saved',
    comment: submit ? (wasSubmitted ? 'Corrections made and timesheet resubmitted.' : 'Weekly timesheet submitted.') : 'Draft saved.',
  };
  const ts: Timesheet = {
    id: existing?.id ?? newId('ts'),
    employeeId: user.id,
    weekStart,
    entries,
    submittedAt: submit ? nowIso() : existing?.submittedAt,
    updatedAt: nowIso(),
    history: [...(existing?.history ?? []).filter((h) => !(h.action === 'saved' && event.action === 'saved')), event],
  };
  if (existing) Object.assign(existing, ts);
  else db().timesheets.push(ts);
  if (submit) syncOvertime(ts);
  return ts;
}

// ----------------------------------------------------------------- approvals

function approvableProjects(user: Employee): Set<string> | 'all' {
  return user.systemRole === 'admin' ? 'all' : managedProjectIds(user);
}

function assertCanApprove(user: Employee, projectId: string) {
  const scope = approvableProjects(user);
  if (scope !== 'all' && !scope.has(projectId)) throw forbidden('Only the project manager of this project can review these hours.');
}

function toApprovalItem(ts: Timesheet, entry: TimesheetEntry): ApprovalItem {
  const emp = employeeOf(ts.employeeId);
  const project = db().projects.find((p) => p.id === entry.projectId)!;
  const allocs = allocationsForWeek(db().allocations, emp.id, ts.weekStart);
  return {
    id: `${ts.id}|${entry.projectId}`,
    timesheetId: ts.id,
    weekStart: ts.weekStart,
    employee: { id: emp.id, name: emp.name, designation: emp.designation, weeklyCapacity: emp.weeklyCapacity, calendarId: emp.calendarId },
    project: { id: project.id, name: project.name, color: project.color },
    entry,
    total: entryTotal(entry),
    allocation: allocs.find((a) => a.projectId === entry.projectId) ?? null,
    timesheetTotal: timesheetTotal(ts),
    expectedHours: expectedWeekHours(emp, calendarOf(emp), db().leaves, ts.weekStart),
    weekAllocatedHours: sum(allocs.map((a) => a.weeklyHours)),
    weekAllocationCount: allocs.length,
    history: ts.history.filter((h) => !h.projectId || h.projectId === entry.projectId),
  };
}

function findEntry(timesheetId: string, projectId: string) {
  const ts = findTimesheet(timesheetId);
  const entry = ts.entries.find((e) => e.projectId === projectId);
  if (!entry) throw notFound('Timesheet entry');
  return { ts, entry };
}

// --------------------------------------------------------------------- leave

function canReviewLeave(user: Employee, leave: LeaveRequest): boolean {
  if (user.systemRole === 'admin') return true;
  return employeeOf(leave.employeeId).managerId === user.id;
}

// ------------------------------------------------------------------ overtime

function canReviewOvertime(user: Employee, ot: OvertimeRequest): boolean {
  if (user.systemRole === 'admin') return true;
  const { approver } = db().policy;
  if (approver === 'project_manager') return managedProjectIds(user).has(ot.projectId);
  if (approver === 'reporting_manager') return employeeOf(ot.employeeId).managerId === user.id;
  return false;
}

export const workflowRoutes = [
  // --------------------------------------------------------------- timesheets
  route('GET', '/timesheets', (req) => {
    const scope = visibleEmployeeIds(req.user!);
    return db().timesheets.filter(
      (t) => canSee(scope, t.employeeId) && (!req.query.employeeId || t.employeeId === req.query.employeeId) && (!req.query.weekStart || t.weekStart === req.query.weekStart),
    );
  }),
  // Order matters: /timesheets/reminders and /timesheets/remind must be listed before /timesheets/:id.
  route('GET', '/timesheets/reminders', (req) => {
    const weekStart = startOfWeek(req.query.weekStart || currentWeekStart());
    const scope = visibleEmployeeIds(req.user!);
    const rows = db().timesheetReminders.filter((r) => r.weekStart === weekStart && canSee(scope, r.employeeId));
    const latest = new Map<string, (typeof rows)[number]>();
    for (const r of [...rows].sort((a, b) => b.sentAt.localeCompare(a.sentAt))) if (!latest.has(r.employeeId)) latest.set(r.employeeId, r);
    return [...latest.values()].map(({ id: _id, ...rest }) => rest);
  }),
  route('POST', '/timesheets/remind', (req) => {
    const user = req.user!;
    const employeeId = String(req.body?.employeeId ?? '');
    const weekStartInput = String(req.body?.weekStart ?? '');
    if (!employeeId || !weekStartInput) throw badRequest('Provide an employee and week.');
    const weekStart = startOfWeek(weekStartInput);
    if (!canSee(visibleEmployeeIds(user), employeeId)) throw forbidden('You do not have permission to remind this employee.');
    const employee = employeeOf(employeeId);
    if (employee.systemRole !== 'associate') throw badRequest('Only associates submit personal timesheets.');
    if (employee.status !== 'active') throw badRequest('This employee is inactive.');
    const existing = db().timesheets.find((t) => t.employeeId === employeeId && t.weekStart === weekStart);
    if (existing?.entries.some((e) => e.status !== 'draft')) throw conflict('This employee has already submitted this week’s timesheet.');
    const last = db().timesheetReminders
      .filter((r) => r.employeeId === employeeId && r.weekStart === weekStart)
      .sort((a, b) => b.sentAt.localeCompare(a.sentAt))[0];
    if (last && Date.now() - new Date(last.sentAt).getTime() < 24 * 60 * 60 * 1000) throw conflict('A reminder was already sent to this employee today.');
    const reminder = { id: newId('rem'), employeeId, weekStart, sentAt: nowIso(), sentBy: user.id };
    db().timesheetReminders.push(reminder);
    const { id: _id, ...rest } = reminder;
    return rest;
  }, { roles: ['admin', 'manager'] }),
  route('GET', '/timesheets/:id', (req) => {
    const ts = findTimesheet(req.params.id);
    if (!canSee(visibleEmployeeIds(req.user!), ts.employeeId)) throw forbidden();
    return ts;
  }),
  // Only associates have a personal timesheet — mirrors routes/timesheets.ts.
  route('PUT', '/timesheets/me/draft', (req) => saveOwnTimesheet(req.user!, req.body, false), { roles: ['associate'] }),
  route('POST', '/timesheets/me/submit', (req) => saveOwnTimesheet(req.user!, req.body, true), { roles: ['associate'] }),
  route('POST', '/timesheets/:id/reopen', (req) => {
    required(req.body, { reason: 'Reason' });
    const ts = findTimesheet(req.params.id);
    if (ts.entries.every((e) => e.status === 'draft')) throw conflict('This timesheet has not been submitted.');
    ts.entries = ts.entries.map((e) => ({ ...e, status: 'returned', managerComment: String(req.body.reason).trim() }));
    ts.history.push({ id: newId('evt'), at: nowIso(), actorId: req.user!.id, action: 'reopened', comment: String(req.body.reason).trim() });
    ts.updatedAt = nowIso();
    return ts;
  }, { roles: ['admin'] }),

  // ---------------------------------------------------------------- approvals
  route('GET', '/approvals', (req) => {
    const scope = approvableProjects(req.user!);
    const status = req.query.status ?? 'pending';
    const items: ApprovalItem[] = [];
    for (const ts of db().timesheets) {
      if (req.query.weekStart && ts.weekStart !== req.query.weekStart) continue;
      for (const entry of ts.entries) {
        if (entry.status === 'draft') continue;
        if (scope !== 'all' && !scope.has(entry.projectId)) continue;
        if (req.query.projectId && entry.projectId !== req.query.projectId) continue;
        if (status !== 'all' && entry.status !== status) continue;
        items.push(toApprovalItem(ts, entry));
      }
    }
    return items.sort((a, b) => b.weekStart.localeCompare(a.weekStart) || a.employee.name.localeCompare(b.employee.name));
  }, { roles: ['admin', 'manager'] }),

  route('POST', '/approvals/review', (req) => {
    const body = req.body as ReviewRequest;
    if (!['approved', 'rejected', 'returned'].includes(body.action)) throw badRequest('Unknown review action.');
    if (!body.items?.length) throw badRequest('Select at least one entry.');
    const comment = body.comment?.trim();
    if (body.action !== 'approved' && !comment) throw badRequest('A comment is required.', { comment: 'A comment is required.' });
    // Validate everything first so the batch is all-or-nothing.
    const targets = body.items.map(({ timesheetId, projectId }) => {
      if (!projectId) throw badRequest('The mock API only supports project review.');
      const { ts, entry } = findEntry(timesheetId, projectId);
      assertCanApprove(req.user!, projectId);
      if (entry.status !== 'pending') throw conflict('One or more entries are no longer pending. Refresh and try again.');
      return { ts, entry };
    });
    const reviewed = new Set<string>();
    for (const { ts, entry } of targets) {
      const key = `${ts.id}:${entry.projectId}`;
      if (body.action !== 'returned' && reviewed.has(key)) continue;
      reviewed.add(key);
      entry.status = body.action;
      entry.reviewedBy = req.user!.id;
      entry.reviewedAt = nowIso();
      if (comment) entry.managerComment = comment;
      ts.history.push({ id: newId('evt'), at: nowIso(), actorId: req.user!.id, action: body.action, projectId: entry.projectId, comment });
      ts.updatedAt = nowIso();
      // Rejecting hours also rejects their auto-flagged overtime.
      if (body.action === 'rejected') {
        db().overtime.filter((o) => o.timesheetId === ts.id && o.projectId === entry.projectId && o.status === 'pending').forEach((o) => {
          o.status = 'rejected';
          o.reviewerId = req.user!.id;
          o.reviewerComment = 'Underlying timesheet hours were rejected.';
        });
      }
    }
    return { updated: targets.length };
  }, { roles: ['admin', 'manager'] }),

  route('POST', '/approvals/modify', (req) => {
    const body = req.body as ModifyHoursRequest;
    if (!body.reason?.trim()) throw badRequest('A reason is required to modify hours.', { reason: 'A reason is required to modify hours.' });
    const { ts, entry } = findEntry(body.timesheetId, body.projectId);
    assertCanApprove(req.user!, body.projectId);
    if (entry.status !== 'pending') throw conflict('Only pending entries can be modified.');
    const hours = validateHours(body.hours, db().settings.hourIncrement);
    entry.originalHours = entry.originalHours ?? entry.hours;
    entry.hours = hours;
    entry.managerComment = body.reason.trim();
    ts.history.push({ id: newId('evt'), at: nowIso(), actorId: req.user!.id, action: 'modified', projectId: entry.projectId, comment: body.reason.trim() });
    ts.updatedAt = nowIso();
    syncOvertime(ts);
    return ts;
  }, { roles: ['admin', 'manager'] }),

  // -------------------------------------------------------------------- leave
  route('GET', '/leave-requests', (req) => {
    const user = req.user!;
    if (user.systemRole === 'admin') return db().leaves;
    if (user.systemRole === 'manager') {
      const reports = new Set(db().employees.filter((e) => e.managerId === user.id).map((e) => e.id));
      const scope = visibleEmployeeIds(user);
      return db().leaves.filter((l) => l.employeeId === user.id || reports.has(l.employeeId) || canSee(scope, l.employeeId));
    }
    return db().leaves.filter((l) => l.employeeId === user.id);
  }),
  route('GET', '/leave-requests/team-availability', (req): TeamAvailability => {
    const month = req.query.month ?? '';
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw badRequest('month must be in the form YYYY-MM.', { month: 'Use YYYY-MM.' });
    const from = `${month}-01`;
    const to = `${month}-${String(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate()).padStart(2, '0')}`;
    const ids = leaveTeammateIds(req.user!, from, to);
    const byDate = new Map<string, TeamAvailability['days'][number]['people']>();
    for (const l of db().leaves) {
      if (!ids.has(l.employeeId) || l.date < from || l.date > to || (l.status !== 'pending' && l.status !== 'approved')) continue;
      const list = byDate.get(l.date) ?? [];
      list.push({ name: db().employees.find((e) => e.id === l.employeeId)?.name ?? 'A teammate', duration: l.duration, status: l.status });
      byDate.set(l.date, list);
    }
    return { month, teamSize: ids.size, days: [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, people]) => ({ date, people })) };
  }),
  route('POST', '/leave-requests', (req) => {
    const body = req.body as LeaveApplyRequest;
    required(body as unknown as Record<string, unknown>, { leaveTypeId: 'Leave type', startDate: 'Start date', duration: 'Leave duration', reason: 'Reason' });
    if (!['full', 'half'].includes(body.duration)) throw badRequest('Leave duration must be Full Day or Half Day.');
    const endDate = body.endDate || body.startDate;
    if (endDate < body.startDate) throw badRequest('End date cannot be before the start date.', { endDate: 'Before start date.' });
    if (body.duration === 'half' && endDate !== body.startDate) throw badRequest('Half-day leave can only be requested for a single date.', { duration: 'Single date only.' });
    const emp = req.user!;
    const cal = calendarOf(emp);
    if (!cal) throw badRequest('No holiday calendar is assigned to you yet. Contact your administrator.');
    const leaveType = db().leaveTypes.find((t) => t.id === body.leaveTypeId && t.isActive);
    if (!leaveType) throw badRequest('Select a valid leave type.', { leaveTypeId: 'Unknown or inactive leave type.' });
    if (body.duration === 'half' && !leaveType.allowHalfDay) throw badRequest('Half-day leave is not allowed for this leave type.', { duration: 'Not allowed for this leave type.' });

    const allDates: string[] = [];
    for (let d = body.startDate; d <= endDate; d = addDays(d, 1)) allDates.push(d);
    const workingDates = allDates.filter((d) => isWorkingDay(cal, d));
    if (!workingDates.length) throw badRequest('Every date in the selected range is a weekend or holiday on your calendar — no leave is required.', { endDate: 'No working days in this range.' });
    if (workingDates.some((d) => db().leaves.some((l) => l.employeeId === emp.id && l.date === d && l.status !== 'rejected' && l.status !== 'cancelled')))
      throw conflict('You already have a leave request overlapping one or more of these dates.', { endDate: 'Overlaps an existing request.' });

    const hoursPerDay = leaveHours(emp, cal, body.duration);
    const daysPerDay = body.duration === 'full' ? 1 : 0.5;
    const totalDays = Math.round(workingDates.length * daysPerDay * 100) / 100;
    const year = Number(workingDates[0]!.slice(0, 4));
    const balance = ensureMockBalance(emp.id, leaveType.id, year);
    if (!leaveType.allowNegativeBalance && mockAvailable(balance) < totalDays) {
      throw badRequest(`Insufficient leave balance. Available: ${mockAvailable(balance)} day(s), requested: ${totalDays} day(s).`, { leaveTypeId: 'Insufficient balance.' });
    }

    const groupId = newId('grp');
    const created: LeaveRequest[] = workingDates.map((date) => ({
      id: newId('lv'),
      employeeId: emp.id,
      leaveTypeId: leaveType.id,
      groupId,
      date,
      duration: body.duration,
      halfSession: body.duration === 'half' ? body.halfSession : undefined,
      hours: hoursPerDay,
      days: daysPerDay,
      reason: body.reason.trim(),
      status: 'pending',
      appliedOn: nowIso(),
    }));
    db().leaves.push(...created);
    applyMockBalanceChange(emp.id, leaveType.id, year, 'pending', totalDays, 'pending_hold', `Leave requested ${body.startDate}${endDate !== body.startDate ? ` to ${endDate}` : ''}.`, emp.id, groupId);
    return created;
  }),
  route('POST', '/leave-requests/:id/review', (req) => {
    const lead = db().leaves.find((l) => l.id === req.params.id);
    if (!lead) throw notFound('Leave request');
    if (!canReviewLeave(req.user!, lead)) throw forbidden('Only the reporting manager or an administrator can review this request.');
    if (lead.status !== 'pending') throw conflict('This request has already been reviewed.');
    const status = req.body.status;
    if (status !== 'approved' && status !== 'rejected') throw badRequest('Invalid status.');
    const comment = req.body.comment?.trim() || undefined;
    if (status === 'rejected' && !comment) throw badRequest('Add a comment when rejecting leave.', { comment: 'Required.' });

    const group = leaveGroup(lead.id);
    for (const l of group) Object.assign(l, { status, reviewerId: req.user!.id, reviewerComment: comment, reviewedAt: nowIso() });
    if (lead.leaveTypeId) {
      const totalDays = sum(group.map((l) => l.days));
      const year = Number(group[0]!.date.slice(0, 4));
      if (status === 'approved') {
        applyMockBalanceChange(lead.employeeId, lead.leaveTypeId, year, 'pending', -totalDays, 'pending_release', 'Leave approved — hold released.', req.user!.id, lead.groupId);
        applyMockBalanceChange(lead.employeeId, lead.leaveTypeId, year, 'used', totalDays, 'debit', 'Leave approved.', req.user!.id, lead.groupId);
      } else {
        applyMockBalanceChange(lead.employeeId, lead.leaveTypeId, year, 'pending', -totalDays, 'pending_release', `Leave rejected: ${comment}`, req.user!.id, lead.groupId);
      }
    }
    return group;
  }, { roles: ['admin', 'manager'] }),
  route('POST', '/leave-requests/:id/cancel', (req) => {
    const lead = db().leaves.find((l) => l.id === req.params.id);
    if (!lead) throw notFound('Leave request');
    if (!canReviewLeave(req.user!, lead)) throw forbidden('Only the reporting manager or an administrator can cancel this request.');
    if (lead.status !== 'approved') throw conflict('Only an approved request can be cancelled this way.');
    const comment = req.body.comment?.trim();
    if (!comment) throw badRequest('Add a comment explaining the cancellation.', { comment: 'Required.' });

    const group = leaveGroup(lead.id);
    for (const l of group) Object.assign(l, { status: 'cancelled', reviewerId: req.user!.id, reviewerComment: comment, reviewedAt: nowIso() });
    if (lead.leaveTypeId) {
      const totalDays = sum(group.map((l) => l.days));
      const year = Number(group[0]!.date.slice(0, 4));
      applyMockBalanceChange(lead.employeeId, lead.leaveTypeId, year, 'used', -totalDays, 'reversal', comment, req.user!.id, lead.groupId);
    }
    return group;
  }, { roles: ['admin', 'manager'] }),
  route('DELETE', '/leave-requests/:id', (req) => {
    const lead = db().leaves.find((l) => l.id === req.params.id);
    if (!lead) throw notFound('Leave request');
    if (lead.employeeId !== req.user!.id) throw forbidden();
    if (lead.status !== 'pending') throw conflict('Only pending requests can be cancelled.');

    const group = leaveGroup(lead.id);
    for (const l of group) Object.assign(l, { status: 'cancelled', reviewedAt: nowIso() });
    if (lead.leaveTypeId) {
      const totalDays = sum(group.map((l) => l.days));
      const year = Number(group[0]!.date.slice(0, 4));
      applyMockBalanceChange(lead.employeeId, lead.leaveTypeId, year, 'pending', -totalDays, 'pending_release', 'Withdrawn by employee.', req.user!.id, lead.groupId);
    }
  }),

  // ----------------------------------------------------------------- overtime
  route('GET', '/overtime-requests', (req) => {
    const user = req.user!;
    if (user.systemRole === 'admin') return db().overtime;
    if (user.systemRole === 'manager') {
      const projects = managedProjectIds(user);
      const reports = new Set(db().employees.filter((e) => e.managerId === user.id).map((e) => e.id));
      return db().overtime.filter((o) => o.employeeId === user.id || projects.has(o.projectId) || reports.has(o.employeeId));
    }
    return db().overtime.filter((o) => o.employeeId === user.id);
  }),
  route('POST', '/overtime-requests', (req) => {
    const body = req.body as OvertimeCreateRequest;
    required(body as unknown as Record<string, unknown>, { projectId: 'Project', date: 'Date', reason: 'Business reason' });
    const weekStart = startOfWeek(body.date);
    if (!allocationsForWeek(db().allocations, req.user!.id, weekStart).some((a) => a.projectId === body.projectId)) {
      throw badRequest('You are not allocated to this project in that week.', { projectId: 'Select a project you are allocated to.' });
    }
    if (!db().projects.find((p) => p.id === body.projectId)?.overtimeAccepted) {
      throw badRequest('This project does not accept overtime requests.', { projectId: 'This project does not accept overtime requests.' });
    }
    const max = db().policy.maxWeeklyOvertime;
    if (!(body.hours >= 0.5 && body.hours <= max) || (body.hours * 2) % 1 !== 0) throw badRequest(`Enter between 0.5 and ${max} hours in 0.5-hour increments.`, { hours: 'Invalid hours.' });
    const ot: OvertimeRequest = {
      id: newId('ot'),
      employeeId: req.user!.id,
      projectId: body.projectId,
      weekStart,
      date: body.date,
      hours: body.hours,
      reason: body.reason.trim(),
      source: 'pre_approval',
      status: 'pending',
      createdAt: nowIso(),
    };
    db().overtime.push(ot);
    return ot;
  }),
  route('POST', '/overtime-requests/:id/review', (req) => {
    const ot = db().overtime.find((o) => o.id === req.params.id);
    if (!ot) throw notFound('Overtime request');
    if (!canReviewOvertime(req.user!, ot)) throw forbidden('You are not the configured approver for this overtime.');
    if (ot.status !== 'pending') throw conflict('This request has already been reviewed.');
    const status = req.body.status;
    if (status !== 'approved' && status !== 'rejected') throw badRequest('Invalid status.');
    if (status === 'rejected' && !req.body.comment?.trim()) throw badRequest('Add a comment when rejecting overtime.', { comment: 'Required.' });
    Object.assign(ot, { status, reviewerId: req.user!.id, reviewerComment: req.body.comment?.trim() || undefined });
    return ot;
  }, { roles: ['admin', 'manager'] }),
];

