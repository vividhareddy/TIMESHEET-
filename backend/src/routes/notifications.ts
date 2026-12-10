import type { QueryFilter } from 'mongoose';
import { Router } from 'express';
import { currentUser, requireAuth } from '../auth.js';
import { assertId, HttpError, uniqueViolation } from '../http.js';
import { activitiesEnabled } from '../lib/activityRollout.js';
import { Project } from '../models/project.js';
import { TimesheetEvent, TimesheetModel, type TimesheetEventDoc } from '../models/timesheet.js';
import { TimesheetNotificationRead } from '../models/timesheetNotificationRead.js';
import { TimesheetReminderModel } from '../models/timesheetReminder.js';

const reviewActions: Array<'approved' | 'rejected'> = ['approved', 'rejected'];
const reviewEvents = (): QueryFilter<TimesheetEventDoc> => ({
  action: { $in: reviewActions },
  $or: [{ projectId: { $type: 'string' as const } }, ...(activitiesEnabled() ? [{ entryId: { $type: 'string' as const }, activityKind: { $in: ['training', 'event'] as const } }] : [])],
});
const historyActions: TimesheetEventDoc['action'][] = [...reviewActions, 'submitted', 'resubmitted', 'reopened', 'returned'];

interface NotificationItem {
  id: string;
  projectName: string;
  weekStart: string;
  status: 'approved' | 'rejected' | 'reminder';
  at: string;
  comment: string | null;
  read: boolean;
}

export const notificationsRouter = Router();
notificationsRouter.use(requireAuth);

notificationsRouter.get('/', async (_req, res) => {
  const { id: employeeId, organisationId } = currentUser(res);
  const owner = { organisationId, employeeId };
  const sheets = await TimesheetModel.find(owner).select('_id weekStart entries.status').lean();
  const weeks = new Map(sheets.map((sheet) => [sheet._id, sheet.weekStart]));
  const history = await TimesheetEvent.find({ timesheetId: { $in: [...weeks.keys()] }, action: { $in: historyActions } })
    .sort({ at: 1, _id: 1 }).lean();
  // Older review batches could write multiple events for the same project transition.
  // Keep the first event ID stable, while allowing a new decision after a later review cycle.
  const seenBySheet = new Map<string, Set<string>>();
  const reviewed = history.filter((event) => {
    if (event.action === 'submitted' || event.action === 'resubmitted' || event.action === 'reopened') {
      seenBySheet.delete(event.timesheetId);
      return false;
    }
    const key = event.projectId ?? (activitiesEnabled() ? event.entryId : undefined);
    if (!key) return false;
    const seen = seenBySheet.get(event.timesheetId) ?? new Set<string>();
    if (event.action === 'returned') {
      seen.delete(key);
      return false;
    }
    if (seen.has(key)) return false;
    seen.add(key);
    seenBySheet.set(event.timesheetId, seen);
    return true;
  });

  // Reminders a manager/admin sent for a week that is still not submitted — the latest one per week.
  const submittedWeeks = new Set(sheets.filter((s) => s.entries.some((e) => e.status !== 'draft')).map((s) => s.weekStart));
  const reminderDocs = await TimesheetReminderModel.find({ organisationId, employeeId }).sort({ sentAt: -1 }).lean();
  const latestReminderByWeek = new Map<string, (typeof reminderDocs)[number]>();
  for (const r of reminderDocs) {
    if (submittedWeeks.has(r.weekStart)) continue;
    if (!latestReminderByWeek.has(r.weekStart)) latestReminderByWeek.set(r.weekStart, r);
  }

  const projectIds = [...new Set(reviewed.flatMap((event) => event.projectId ? [event.projectId] : []))];
  const [projects, receipts] = await Promise.all([
    Project.find({ organisationId, _id: { $in: projectIds } })
      .select('_id name').lean(),
    TimesheetNotificationRead.find({ ...owner, read: true }).select('_id').lean(),
  ]);
  const names = new Map(projects.map((project) => [project._id, project.name]));
  const read = new Set(receipts.map((receipt) => receipt._id));

  const items: NotificationItem[] = [
    ...reviewed.map((event) => ({
      id: event._id,
      projectName: event.activityName ?? names.get(event.projectId ?? '') ?? 'Project no longer available',
      weekStart: weeks.get(event.timesheetId)!,
      status: event.action as 'approved' | 'rejected',
      at: event.at.toISOString(),
      comment: event.comment ?? null,
      read: read.has(event._id),
    })),
    ...[...latestReminderByWeek.values()].map((r) => ({
      id: r._id,
      projectName: '',
      weekStart: r.weekStart,
      status: 'reminder' as const,
      at: r.sentAt.toISOString(),
      comment: null,
      read: read.has(r._id),
    })),
  ].sort((a, b) => b.at.localeCompare(a.at));

  res.setHeader('Cache-Control', 'no-store');
  res.json(items);
});

notificationsRouter.patch('/:id', async (req, res) => {
  const id = assertId(req.params.id, 'Notification');
  const { id: employeeId, organisationId } = currentUser(res);
  const { read } = req.body ?? {};
  if (typeof read !== 'boolean') throw new HttpError(400, 'Provide a read status.');
  const owner = { organisationId, employeeId };
  const [event, reminder] = await Promise.all([
    TimesheetEvent.findOne({ _id: id, ...reviewEvents() }).select('timesheetId').lean<Pick<TimesheetEventDoc, 'timesheetId'>>(),
    TimesheetReminderModel.findOne({ _id: id, ...owner }).select('_id').lean(),
  ]);
  if (reminder) {
    // Already scoped to this employee by the query above.
  } else if (!event || !(await TimesheetModel.exists({ _id: event.timesheetId, ...owner }))) {
    throw new HttpError(404, 'Notification not found.');
  }
  const filter = { _id: id, ...owner };
  try {
    await TimesheetNotificationRead.updateOne(filter, { $set: { read } }, { upsert: true });
  } catch (err) {
    // uniqueViolation returns null for "not a duplicate", but may return '' for a duplicate with no index details.
    if (uniqueViolation(err) === null) throw err;
    await TimesheetNotificationRead.updateOne(filter, { $set: { read } });
  }
  res.json({ id, read });
});
