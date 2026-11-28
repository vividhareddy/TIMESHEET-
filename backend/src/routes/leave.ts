/**
 * Leave requests. One row per calendar day (models/requests.ts); a multi-day Apply Leave submission
 * is several rows sharing `groupId`, always reviewed, cancelled or withdrawn together. Hours are
 * calculated from the employee's working calendar (Full Day = one daily target, Half Day = half);
 * days (1 or 0.5 per row) drive the leave balance, kept separately in models/leave.ts. Reviewed by the
 * employee's reporting manager or an administrator. Cancelled/withdrawn requests are kept for history
 * and are shown to the employee as "Cancelled" (an old 'withdrawn' row reads the same way — see toLeave).
 */
import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongoose';
import { Router } from 'express';
import { withTransaction } from '../mongo.js';
import { currentUser, requireAuth, requireRole } from '../auth.js';
import { HttpError, assertId, assertValid, isISODate, str, uniqueViolation } from '../http.js';
import { loadCalendars, lockDoc, toLeave, type LeaveLean } from '../data.js';
import { EmployeeModel } from '../models/employee.js';
import { LeaveRequestModel, HALF_SESSIONS, type LEAVE_DURATIONS } from '../models/requests.js';
import { LeaveType } from '../models/leave.js';
import { directReportIds, leaveTeammateIds, visibleEmployeeIds } from '../scope.js';
import { isWorkingDay, leaveHours } from '../lib/workCalc.js';
import { addDays, sum } from '../lib/dates.js';
import { applyLeaveBalanceChange, computeAvailable, ensureLeaveBalance } from '../lib/leaveBalance.js';

export const leaveRouter = Router();
leaveRouter.use(requireAuth);

/** GET /api/leave-requests — own; managers also see direct reports and team; admins see all. */
leaveRouter.get('/', async (_req, res) => {
  const user = currentUser(res);
  const docs = await LeaveRequestModel.find({ organisationId: user.organisationId, status: { $ne: 'withdrawn' } }).sort({ date: -1, appliedOn: -1 }).lean<LeaveLean[]>();
  let list = docs.map(toLeave);
  if (user.systemRole === 'manager') {
    const [reports, scope] = await Promise.all([directReportIds(user), visibleEmployeeIds(user)]);
    list = list.filter((l) => l.employeeId === user.id || reports.has(l.employeeId) || (scope !== 'all' && scope.has(l.employeeId)));
  } else if (user.systemRole === 'associate') {
    list = list.filter((l) => l.employeeId === user.id);
  }
  res.json(list);
});

/**
 * GET /api/leave-requests/team-availability?month=YYYY-MM — when the user's teammates (see leaveTeammateIds) are on
 * leave that month, so the assistant can suggest clash-free days. Pending and approved leave only; it returns names,
 * dates and full/half day, never reasons.
 */
leaveRouter.get('/team-availability', async (req, res) => {
  const user = currentUser(res);
  const month = str(req.query.month);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(400, 'month must be in the form YYYY-MM.', { month: 'Use YYYY-MM.' });
  const year = Number(month.slice(0, 4));
  const mon = Number(month.slice(5, 7));
  const from = `${month}-01`;
  const to = `${month}-${String(new Date(Date.UTC(year, mon, 0)).getUTCDate()).padStart(2, '0')}`;

  const ids = [...(await leaveTeammateIds(user, from, to))];
  const [people, leaves] = await Promise.all([
    EmployeeModel.find({ organisationId: user.organisationId, _id: { $in: ids } }).select('name').lean<{ _id: string; name: string }[]>(),
    LeaveRequestModel.find({ organisationId: user.organisationId, employeeId: { $in: ids }, date: { $gte: from, $lte: to }, status: { $in: ['pending', 'approved'] } })
      .select('employeeId date duration status')
      .lean<{ employeeId: string; date: string; duration: 'full' | 'half'; status: 'pending' | 'approved' }[]>(),
  ]);
  const names = new Map(people.map((p) => [String(p._id), p.name]));
  const byDate = new Map<string, { name: string; duration: 'full' | 'half'; status: 'pending' | 'approved' }[]>();
  for (const l of leaves) {
    const list = byDate.get(l.date) ?? [];
    list.push({ name: names.get(l.employeeId) ?? 'A teammate', duration: l.duration, status: l.status });
    byDate.set(l.date, list);
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    month,
    teamSize: people.length,
    days: [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, onLeave]) => ({ date, people: onLeave })),
  });
});

/** POST /api/leave-requests — { leaveTypeId, startDate, endDate, duration, halfSession?, reason } */
leaveRouter.post('/', async (req, res) => {
  const user = currentUser(res);
  const leaveTypeId = str(req.body?.leaveTypeId);
  const startDate = str(req.body?.startDate);
  const endDate = str(req.body?.endDate) || startDate;
  const duration = str(req.body?.duration) as (typeof LEAVE_DURATIONS)[number];
  const halfSession = str(req.body?.halfSession) || null;
  const reason = str(req.body?.reason);

  const errors: Record<string, string> = {};
  if (!leaveTypeId) errors.leaveTypeId = 'Leave type is required.';
  if (!isISODate(startDate)) errors.startDate = 'Start date is required.';
  if (!isISODate(endDate)) errors.endDate = 'End date is required.';
  else if (isISODate(startDate) && endDate < startDate) errors.endDate = 'End date cannot be before the start date.';
  if (duration !== 'full' && duration !== 'half') errors.duration = 'Leave duration must be Full Day or Half Day.';
  if (duration === 'half' && startDate !== endDate) errors.duration = 'Half-day leave can only be requested for a single date.';
  if (duration === 'half' && !(HALF_SESSIONS as readonly string[]).includes(halfSession ?? '')) errors.halfSession = 'Select morning or afternoon.';
  if (!reason) errors.reason = 'Reason is required.';
  else if (reason.length > 1000) errors.reason = 'Use at most 1000 characters.';
  assertValid(errors);

  const leaveType = await LeaveType.findOne({ organisationId: user.organisationId, _id: leaveTypeId }).lean<{ _id: string; isActive: boolean; allowHalfDay: boolean; allowNegativeBalance: boolean }>();
  if (!leaveType || !leaveType.isActive) throw new HttpError(400, 'Select a valid leave type.', { leaveTypeId: 'Unknown or inactive leave type.' });
  if (duration === 'half' && !leaveType.allowHalfDay) throw new HttpError(400, 'Half-day leave is not allowed for this leave type.', { duration: 'Not allowed for this leave type.' });

  const calendar = (await loadCalendars(user.organisationId)).get(user.calendarId);
  if (!calendar) throw new HttpError(400, 'No holiday calendar is assigned to you yet. Contact your administrator.');

  const allDates: string[] = [];
  for (let d = startDate; d <= endDate; d = addDays(d, 1)) allDates.push(d);
  const workingDates = allDates.filter((d) => isWorkingDay(calendar, d));
  if (!workingDates.length) throw new HttpError(400, 'Every date in the selected range is a weekend or holiday on your calendar — no leave is required.', { endDate: 'No working days in this range.' });

  const hoursPerDay = leaveHours(user, calendar, duration);
  const daysPerDay = duration === 'full' ? 1 : 0.5;
  const totalDays = sum(workingDates.map(() => daysPerDay));
  const year = Number(workingDates[0]!.slice(0, 4));
  const groupId = randomUUID();

  const created = await withTransaction(async (session) => {
    const balance = await ensureLeaveBalance(user.organisationId, user.id, leaveTypeId, year, session);
    const availableDays = computeAvailable(balance);
    if (!leaveType.allowNegativeBalance && availableDays < totalDays) {
      throw new HttpError(400, `Insufficient leave balance. Available: ${availableDays} day(s), requested: ${totalDays} day(s).`, { leaveTypeId: 'Insufficient balance.' });
    }

    let docs;
    try {
      docs = await LeaveRequestModel.insertMany(
        workingDates.map((date) => ({
          organisationId: user.organisationId,
          employeeId: user.id,
          leaveTypeId,
          groupId,
          date,
          duration,
          halfSession: duration === 'half' ? halfSession : null,
          hours: hoursPerDay,
          days: daysPerDay,
          reason,
        })),
        { session, ordered: true },
      );
    } catch (err) {
      if (uniqueViolation(err) !== null) throw new HttpError(409, 'You already have a leave request overlapping one or more of these dates.', { endDate: 'Overlaps an existing request.' });
      throw err;
    }

    await applyLeaveBalanceChange({
      organisationId: user.organisationId,
      employeeId: user.id,
      leaveTypeId,
      year,
      field: 'pending',
      delta: totalDays,
      type: 'pending_hold',
      reason: `Leave requested ${startDate}${endDate !== startDate ? ` to ${endDate}` : ''}.`,
      performedBy: user.id,
      leaveRequestGroupId: groupId,
      session,
    });

    return docs.map((d) => toLeave(d.toObject() as unknown as LeaveLean));
  });

  res.status(201).json(created);
});

/** Every row sharing `leadId`'s groupId (or just the one row, for a group-less legacy request). */
async function loadGroup(org: string, leadId: string, session: ClientSession) {
  const lead = await LeaveRequestModel.findOne({ organisationId: org, _id: leadId }).session(session).lean<LeaveLean>();
  if (!lead) return null;
  const docs = lead.groupId
    ? await LeaveRequestModel.find({ organisationId: org, groupId: lead.groupId }).session(session).lean<LeaveLean[]>()
    : [lead];
  return { lead, docs };
}

/** POST /api/leave-requests/:id/review — { status: 'approved' | 'rejected', comment? }. Applies to the whole multi-day group. */
leaveRouter.post('/:id/review', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const id = assertId(req.params.id, 'Leave request');
  const status = str(req.body?.status);
  const comment = str(req.body?.comment) || null;
  if (status !== 'approved' && status !== 'rejected') throw new HttpError(400, 'Invalid status.');
  if (status === 'rejected' && !comment) throw new HttpError(400, 'Add a comment when rejecting leave.', { comment: 'Required.' });

  const rows = await withTransaction(async (session) => {
    const locked = await lockDoc<LeaveLean>(LeaveRequestModel, { organisationId: user.organisationId, _id: id, status: { $ne: 'withdrawn' } }, session);
    if (!locked) throw new HttpError(404, 'Leave request not found.');
    const employee = await EmployeeModel.findById(locked.employeeId).select('managerId').session(session).lean<{ managerId?: string | null }>();
    if (user.systemRole !== 'admin' && employee?.managerId !== user.id) throw new HttpError(403, 'Only the reporting manager or an administrator can review this request.');
    if (locked.status !== 'pending') throw new HttpError(409, 'This request has already been reviewed.');

    const group = (await loadGroup(user.organisationId, id, session))!;
    const ids = group.docs.map((d) => d._id);
    const totalDays = sum(group.docs.map((d) => d.days ?? 1));
    const updateResult = await LeaveRequestModel.updateMany(
      { _id: { $in: ids }, status: 'pending' },
      { $set: { status, reviewerId: user.id, reviewerComment: comment, reviewedAt: new Date() } },
      { session },
    );
    if (updateResult.modifiedCount !== ids.length) throw new HttpError(409, 'This request has already been reviewed.');

    if (group.lead.leaveTypeId) {
      const year = Number(group.docs[0]!.date.slice(0, 4));
      if (status === 'approved') {
        await applyLeaveBalanceChange({
          organisationId: user.organisationId, employeeId: group.lead.employeeId, leaveTypeId: group.lead.leaveTypeId, year,
          field: 'pending', delta: -totalDays, type: 'pending_release', reason: 'Leave approved — hold released.', performedBy: user.id, leaveRequestGroupId: group.lead.groupId ?? undefined, session,
        });
        await applyLeaveBalanceChange({
          organisationId: user.organisationId, employeeId: group.lead.employeeId, leaveTypeId: group.lead.leaveTypeId, year,
          field: 'used', delta: totalDays, type: 'debit', reason: 'Leave approved.', performedBy: user.id, leaveRequestGroupId: group.lead.groupId ?? undefined, session,
        });
      } else {
        await applyLeaveBalanceChange({
          organisationId: user.organisationId, employeeId: group.lead.employeeId, leaveTypeId: group.lead.leaveTypeId, year,
          field: 'pending', delta: -totalDays, type: 'pending_release', reason: `Leave rejected: ${comment}`, performedBy: user.id, leaveRequestGroupId: group.lead.groupId ?? undefined, session,
        });
      }
    }

    const updated = await LeaveRequestModel.find({ _id: { $in: ids } }).session(session).lean<LeaveLean[]>();
    return updated.map(toLeave);
  });
  res.json(rows);
});

/** POST /api/leave-requests/:id/cancel — { comment }. Reverses an already-APPROVED group (manager/admin only). */
leaveRouter.post('/:id/cancel', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const id = assertId(req.params.id, 'Leave request');
  const comment = str(req.body?.comment);
  if (!comment) throw new HttpError(400, 'Add a comment explaining the cancellation.', { comment: 'Required.' });

  const rows = await withTransaction(async (session) => {
    const locked = await lockDoc<LeaveLean>(LeaveRequestModel, { organisationId: user.organisationId, _id: id, status: { $ne: 'withdrawn' } }, session);
    if (!locked) throw new HttpError(404, 'Leave request not found.');
    const employee = await EmployeeModel.findById(locked.employeeId).select('managerId').session(session).lean<{ managerId?: string | null }>();
    if (user.systemRole !== 'admin' && employee?.managerId !== user.id) throw new HttpError(403, 'Only the reporting manager or an administrator can cancel this request.');
    if (locked.status !== 'approved') throw new HttpError(409, 'Only an approved request can be cancelled this way.');

    const group = (await loadGroup(user.organisationId, id, session))!;
    const ids = group.docs.map((d) => d._id);
    const totalDays = sum(group.docs.map((d) => d.days ?? 1));
    const updateResult = await LeaveRequestModel.updateMany(
      { _id: { $in: ids }, status: 'approved' },
      { $set: { status: 'cancelled', reviewerId: user.id, reviewerComment: comment, reviewedAt: new Date() } },
      { session },
    );
    if (updateResult.modifiedCount !== ids.length) throw new HttpError(409, 'This request has already changed status.');

    if (group.lead.leaveTypeId) {
      const year = Number(group.docs[0]!.date.slice(0, 4));
      await applyLeaveBalanceChange({
        organisationId: user.organisationId, employeeId: group.lead.employeeId, leaveTypeId: group.lead.leaveTypeId, year,
        field: 'used', delta: -totalDays, type: 'reversal', reason: comment, performedBy: user.id, leaveRequestGroupId: group.lead.groupId ?? undefined, session,
      });
    }

    const updated = await LeaveRequestModel.find({ _id: { $in: ids } }).session(session).lean<LeaveLean[]>();
    return updated.map(toLeave);
  });
  res.json(rows);
});

/** DELETE /api/leave-requests/:id — the employee withdraws their own pending request (whole group, kept as 'cancelled'). */
leaveRouter.delete('/:id', async (req, res) => {
  const user = currentUser(res);
  const id = assertId(req.params.id, 'Leave request');
  await withTransaction(async (session) => {
    const locked = await lockDoc<LeaveLean>(LeaveRequestModel, { organisationId: user.organisationId, _id: id, status: { $ne: 'withdrawn' } }, session);
    if (!locked) throw new HttpError(404, 'Leave request not found.');
    if (locked.employeeId !== user.id) throw new HttpError(403, 'You can only cancel your own leave requests.');
    if (locked.status !== 'pending') throw new HttpError(409, 'Only pending requests can be cancelled.');

    const group = (await loadGroup(user.organisationId, id, session))!;
    const ids = group.docs.map((d) => d._id);
    const totalDays = sum(group.docs.map((d) => d.days ?? 1));
    await LeaveRequestModel.updateMany({ _id: { $in: ids } }, { $set: { status: 'cancelled', reviewedAt: new Date() } }).session(session);

    if (group.lead.leaveTypeId) {
      const year = Number(group.docs[0]!.date.slice(0, 4));
      await applyLeaveBalanceChange({
        organisationId: user.organisationId, employeeId: user.id, leaveTypeId: group.lead.leaveTypeId, year,
        field: 'pending', delta: -totalDays, type: 'pending_release', reason: 'Withdrawn by employee.', performedBy: user.id, leaveRequestGroupId: group.lead.groupId ?? undefined, session,
      });
    }
  });
  res.status(204).end();
});
