import assert from 'node:assert/strict';
import express from 'express';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

const employee = { id: 'employee-a', organisationId: 'org-a', systemRole: 'associate', calendarId: 'calendar-a', weeklyCapacity: 40, name: 'Test associate', managerId: 'reporting-manager' };
const sheetId = 'a449db7b-ad12-45cd-8664-581c145da720';
const projectId = 'a449db7b-ad12-45cd-8664-581c145da726';
const fixture = {
  user: { id: 'employee-a', organisationId: 'org-a', systemRole: 'associate', calendarId: 'calendar-a', weeklyCapacity: 40 },
  stored: [],
  events: [],
  read: new Map(),
  committedReviews: 0,
  leave: [],
  allocations: [],
  policy: { enabled: false, dailyThreshold: 8, weeklyThreshold: 40, maxWeeklyOvertime: 16, autoFlag: false },
};

const configUrl = '../dist/config.js';
mock.module(configUrl, { namedExports: { config: { mongo: { uri: 'mongodb://127.0.0.1:1/' } } } });
mock.module('../dist/auth.js', { namedExports: {
  currentUser: () => fixture.user,
  requireAuth: (_req, _res, next) => next(),
  requireRole: (...roles) => (_req, res, next) => roles.includes(fixture.user.systemRole) ? next() : res.status(403).json({message:'Forbidden'}),
} });
mock.module('../dist/mongo.js', { namedExports: {
  uniqueViolation: () => undefined, isDbUnavailable: () => false, withTransaction: (run) => run({}),
} });
mock.module('../dist/routes/organisation.js', { namedExports: {
  readSettings: async () => ({ hourIncrement: 0.5, allowWeekendEntry: false, requireDescription: false }),
  readPolicy: async () => fixture.policy,
} });
const dates = await import('../dist/lib/dates.js');
mock.module('../dist/lib/dates.js', { namedExports: { ...dates, currentWeekStart: () => '2026-11-30' } });
mock.module('../dist/models/timesheetNotificationRead.js', { namedExports: {
  TimesheetNotificationRead: {
    find: ({ employeeId }) => ({ select: () => ({ lean: async () => employeeId === employee.id ? [...fixture.read].filter(([, read]) => read).map(([_id]) => ({ _id })) : [] }) }),
    updateOne: async ({ _id }, { $set: { read } }) => fixture.read.set(_id, read),
  },
} });
// No reminders are set up by any test in this file; an empty result keeps GET /notifications and
// GET /timesheets/reminders from falling through to the real (unmocked, unconnected) Mongoose model,
// which otherwise buffers the query until it times out. select()/sort() both return the same chainable
// query (callers use either or both, in either order) so this works for every call site.
const emptyReminderQuery = (result) => {
  const query = { select: () => query, sort: () => query, lean: async () => result };
  return query;
};
mock.module('../dist/models/timesheetReminder.js', { namedExports: {
  TimesheetReminderModel: {
    find: () => emptyReminderQuery([]),
    findOne: () => emptyReminderQuery(null),
    create: async (doc) => ({ ...doc, sentAt: new Date() }),
  },
} });
const models = await import('../dist/models/timesheet.js');
const data = await import('../dist/data.js');
const projects = await import('../dist/models/project.js');
mock.module('../dist/models/project.js', { namedExports: {
  ...projects,
  Project: { find: () => {
    const query = { select: () => query, session: () => query, collation: () => query, sort: () => query, lean: async () => [{ _id: projectId, managerId: 'project-manager', name: 'Test project', color: '#4477aa' }] };
    return query;
  } },
} });
mock.module('../dist/scope.js', { namedExports: {
  directReportIds: async (user) => new Set(user.id === employee.managerId ? [employee.id] : []),
  teamEmployeeIds: async () => new Set([employee.id]),
  managedProjectIds: async (user) => new Set(user.id === 'project-manager' ? [projectId] : []),
  visibleEmployeeIds: async (user) => user.systemRole === 'admin' ? 'all' : new Set([user.id]),
  canSee: (scope, id) => scope === 'all' || scope.has(id),
} });
const requestModels = await import('../dist/models/requests.js');
mock.module('../dist/models/requests.js', { namedExports: {
  ...requestModels,
  OvertimeRequestModel: { find: () => ({ lean: async () => [] }), countDocuments: async () => 0 },
} });
mock.module('../dist/data.js', { namedExports: {
  ...data,
  lockDoc: async () => ({ _id: sheetId, employeeId: employee.id, weekStart, entries: fixture.stored }),
  fetchTimesheets: async (org, filter, _session, activities) => org !== employee.organisationId || (filter.employeeIds && !filter.employeeIds.includes(employee.id)) ? [] : [{
    id: sheetId, employeeId: employee.id, weekStart, history: fixture.events,
    entries: activities ? fixture.stored : fixture.stored.filter((entry) => entry.projectId),
    ...(filter.includeActivities && (!filter.activityEmployeeIds || filter.activityEmployeeIds.has(employee.id)) ? { activities: fixture.stored.filter((entry) => !entry.projectId) } : {}),
  }],
  countEntriesByStatus: async (match, selectors) => {
    const counts = new Map();
    if (match.employeeId && !(match.employeeId === employee.id || match.employeeId.$in?.includes(employee.id))) return counts;
    for (const entry of fixture.stored) {
      if (selectors.status && selectors.status !== entry.status) continue;
      if (selectors.projectId && !selectors.projectId.$in.includes(entry.projectId)) continue;
      if (selectors.activityKind && !selectors.activityKind.$in.includes(entry.activityKind)) continue;
      counts.set(entry.status, (counts.get(entry.status) ?? 0) + 1);
    }
    return counts;
  },
  loadEmployees: async () => new Map([[employee.id, employee]]),
  loadAllocations: async () => fixture.allocations,
  loadCalendars: async () => new Map(),
  loadApprovedLeaves: async () => fixture.leave,
} });
mock.module('../dist/models/timesheet.js', { namedExports: {
  ...models,
  TimesheetModel: {
    exists: async (query) => query._id === sheetId && query.employeeId === employee.id && query.organisationId === employee.organisationId,
    distinct: async (_field, query) => query.organisationId === employee.organisationId && fixture.stored.some((entry) => entry.status !== 'draft') ? [sheetId] : [],
    updateMany: async () => {},
    find: (query) => {
      const result = { session: () => result, select: () => result, lean: async () => query.organisationId === employee.organisationId && (!query.employeeId || query.employeeId === employee.id)
        ? [{ _id: sheetId, employeeId: employee.id, weekStart, entries: fixture.stored }] : [] };
      return result;
    },
    bulkWrite: async (writes) => {
      fixture.committedReviews++;
      for (const { updateOne: { filter, update } } of writes) {
        const entry = fixture.stored.find((row) => row.projectId ? row.projectId === filter['entries.projectId'] : row.entryId === filter['entries.entryId']);
        assert.ok(entry);
        for (const [key, value] of Object.entries(update.$set)) entry[key.replace('entries.$.', '')] = value;
      }
    },
    updateOne: async (_filter, update) => {
      await new models.TimesheetModel({ organisationId: 'org-a', employeeId: 'employee-a', weekStart: '2026-11-30', entries: update.$set.entries }).validate();
      fixture.stored = update.$set.entries;
    },
  },
  TimesheetEvent: {
    deleteMany: () => ({ session: async () => {} }),
    insertMany: async (events) => fixture.events.push(...events.map((event, index) => ({
      ...event, _id: `a449db7b-ad12-45cd-8664-${String(fixture.events.length + index).padStart(12, '0')}`, at: new Date(),
    }))),
    find: ({ timesheetId, action }) => ({ sort: () => ({ lean: async () => fixture.events.filter((row) => timesheetId.$in.includes(row.timesheetId) && action.$in.includes(row.action)) }) }),
    findOne: ({ _id, action }) => ({ select: () => ({ lean: async () => fixture.events.find((row) => row._id === _id && action.$in.includes(row.action)) }) }),
  },
} });
const { reportsRouter } = await import('../dist/routes/reports.js');
const { notificationsRouter } = await import('../dist/routes/notifications.js');
const { approvalsRouter, timesheetsRouter } = await import('../dist/routes/timesheets.js');

const weekStart = '2026-11-30';
const training = { activityKind: 'training', entryId: 'a449db7b-ad12-45cd-8664-581c145da724', name: 'Security', description: 'Required course', trainingSource: 'company_lms', hours: [8, 8, 8, 8, 0, 0, 0] };
const event = { activityKind: 'event', entryId: 'a449db7b-ad12-45cd-8664-581c145da725', name: 'Company event', description: 'Annual meeting', hours: [0, 0, 0, 0, 8, 0, 0] };
async function request(path, data) {
  const route = timesheetsRouter.stack.find((layer) => layer.route?.path === path)?.route;
  const handler = route?.stack.at(-1)?.handle;
  if (!handler) throw new Error(`Route not found: ${path}`);
  let result;
  const response = { json: (body) => { result = body; } };
  await handler(path === '/' ? { query: data } : { body: data }, response, () => {});
  return result;
}
function save(entries, submit = false, removedEntryIds) {
  return request(submit ? '/me/submit' : '/me/draft', { activities: true, weekStart, entries, removedEntryIds });
}

beforeEach(() => {
  process.env.NODE_ENV = 'test';
  process.env.TIMESHEET_ACTIVITY_PREVIEW = '1';
  fixture.stored = [];
  fixture.events = [];
  fixture.read.clear();
  employee.managerId = 'reporting-manager';
  fixture.leave = [];
  fixture.allocations = [];
  fixture.policy.weeklyThreshold = 40;
  fixture.policy.enabled = false;
  fixture.user = { ...employee };
  fixture.committedReviews = 0;
});
afterEach(() => { delete process.env.TIMESHEET_ACTIVITY_PREVIEW; });

describe('employee activity preview routes', () => {
  it('saves, edits, deletes and submits a week without project allocations', async () => {
    const draft = await save([training, event]);
    assert.deepEqual(draft.entries.map(({ status }) => status), ['draft', 'draft']);
    const edited = await save([{ ...training, name: 'Updated course' }], false, [event.entryId]);
    assert.deepEqual(edited.entries.map(({ entryId, name }) => ({ entryId, name })), [{ entryId: training.entryId, name: 'Updated course' }]);
    const submitted = await save([{ ...training, name: 'Updated course' }, event], true);
    assert.deepEqual(submitted.entries.map(({ status }) => status), ['pending', 'pending']);
    assert.equal(fixture.events.at(-1)?.action, 'submitted');
    await save([{ ...training, name: 'Attempt to edit locked entry' }]);
    assert.equal(fixture.stored[0]?.name, 'Updated course');
    await assert.rejects(save([], false, [training.entryId]), /Only draft activities can be removed/);
  });

  it('submits 28 project + 8 training + 4 event hours and resubmits a corrected activity', async () => {
    const projectId = 'a449db7b-ad12-45cd-8664-581c145da726';
    fixture.allocations = [{ employeeId: fixture.user.id, projectId, startDate: weekStart, endDate: '2026-12-06' }];
    const project = { projectId, hours: [8, 8, 8, 4, 0, 0, 0] };
    const course = { ...training, hours: [0, 0, 0, 4, 4, 0, 0] };
    const meeting = { ...event, hours: [0, 0, 0, 0, 4, 0, 0] };
    const submitted = await save([project, course, meeting], true);
    assert.equal(submitted.entries.reduce((total, entry) => total + entry.hours.reduce((a, b) => a + b), 0), 40);
    assert.deepEqual(submitted.entries.map(({ status }) => status), ['pending', 'pending', 'pending']);
    fixture.stored[1] = { ...fixture.stored[1], status: 'returned', managerComment: 'Clarify', originalHours: course.hours };
    const corrected = await save([{ ...course, description: 'Clarified course' }], true);
    assert.equal(fixture.events.at(-1)?.action, 'resubmitted');
    assert.equal(corrected.entries[1]?.status, 'pending');
    assert.equal(corrected.entries[1]?.managerComment, 'Clarify');
    assert.deepEqual(corrected.entries[1]?.originalHours, course.hours);
    assert.deepEqual(corrected.entries[0]?.hours, project.hours);
  });

  it('uses the same weekly target, daily cap, approved leave and increments', async () => {
    await assert.rejects(save([training], true), /below your expected 40h/);
    await assert.rejects(save([training, { ...event, hours: [18, 0, 0, 0, 0, 0, 0] }]), /24 hours in total/);
    await assert.rejects(save([{ ...training, hours: [0.1, 0, 0, 0, 0, 0, 0] }]), /increments/);
    fixture.leave = [{ date: weekStart, duration: 'full', employeeId: fixture.user.id }];
    await assert.rejects(save([training]), /approved full-day leave/);
  });

  it('checks duplicate IDs, weekends and the existing save window', async () => {
    await assert.rejects(save([training, training]), /unique, stable ID/);
    await assert.rejects(save([{ ...event, hours: [0, 0, 0, 0, 0, 4, 0] }]), /Weekend entries/);
    await assert.rejects(request('/me/draft', { activities: true, weekStart: '2026-12-07', entries: [event] }), /current week or the two weeks/);
    const halfDay = await save([{
      ...event, hours: [1, 1, 1, 0, 0, 0, 0],
      entryTypes: ['half_day', 'holiday', 'leave', 'regular', 'regular', 'regular', 'regular'],
    }]);
    assert.deepEqual(halfDay.entries[0]?.hours, [4, 0, 0, 0, 0, 0, 0]);
  });

  it('submits Training and Events even when their combined hours exceed the project overtime threshold', async () => {
    fixture.policy.enabled = true;
    fixture.policy.weeklyThreshold = 39;
    const submitted = await save([training, event], true);
    assert.deepEqual(submitted.entries.map((entry) => entry.status), ['pending', 'pending']);
    assert.equal(submitted.entries.reduce((total, entry) => total + entry.hours.reduce((a, b) => a + b), 0), 40);
  });

  it('rejects ordinary sessions and non-associate preview reads', async () => {
    process.env.NODE_ENV = 'production';
    await assert.rejects(save([training]), /Only project entries/);
    await assert.rejects(request('/', { activities: '1', weekStart }), /unavailable/);
    process.env.NODE_ENV = 'test';
    fixture.user.systemRole = 'manager';
    await assert.rejects(request('/', { activities: '1', weekStart }), /unavailable/);
  });
});


// Exercise the Express middleware and public endpoints end to end with in-memory fixtures.
it('routes weekly employee submissions to distinct reviewers and updates the employee after correction', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/timesheets', timesheetsRouter);
  app.use('/api/approvals', approvalsRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/reports', reportsRouter);
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).json({ message: error.message }));
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.on('error', reject);
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const call = async (path, method = 'GET', body) => {
      const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    const as = (id, role, organisationId = employee.organisationId) => { fixture.user = { ...employee, id, systemRole: role, organisationId }; };
    const p = { timesheetId: sheetId, projectId };
    const t = { timesheetId: sheetId, entryId: training.entryId };
    const e = { timesheetId: sheetId, entryId: event.entryId };
    const review = (action, items, comment) => call('/approvals/review', 'POST', { action, items, comment });
    const list = () => call('/approvals?status=all');
    const own = () => call('/timesheets?activities=1&weekStart=' + weekStart);
    const project = { projectId, hours: [8, 8, 8, 4, 0, 0, 0] };
    const course = { ...training, hours: [0, 0, 0, 4, 4, 0, 0] };
    const meeting = { ...event, hours: [0, 0, 0, 0, 4, 0, 0] };
    const payload = { activities: true, weekStart, entries: [project, course, meeting] };
    fixture.allocations = [{ employeeId: employee.id, projectId, startDate: weekStart, endDate: '2026-12-06', weeklyHours: 28 }];

    as(employee.id, 'associate');
    assert.deepEqual((await call('/timesheets/me/activity-access')).body, { enabled: true });
    assert.equal((await call('/timesheets/me/draft', 'PUT', payload)).status, 200);
    assert.deepEqual((await call('/timesheets/me/submit', 'POST', payload)).body.entries.map((entry) => entry.status), ['pending', 'pending', 'pending']);
    assert.equal((await review('approved', [t])).status, 403);

    as('project-manager', 'manager');
    const queue = (await list()).body;
    assert.equal(queue.length, 1);
    assert.deepEqual(queue[0].categoryHours, { project: 28, training: 8, event: 4 });
    assert.equal(queue[0].expectedHours, 40);
    assert.equal(queue[0].timesheetTotal, 40);
    const hoursReport = () => call('/reports/hours?from=' + weekStart + '&to=' + weekStart);
    assert.equal((await hoursReport()).body.totals.actual, 28);
    assert.equal((await call('/timesheets')).body.some((item) => item.activities?.length), false);
    assert.equal((await review('approved', [p, t])).status, 403);
    assert.equal(fixture.committedReviews, 0);
    assert.equal((await review('approved', [p, p])).status, 400);
    assert.equal((await review('approved', [p])).status, 200);
    assert.equal((await review('approved', [p])).status, 409);

    as('reporting-manager', 'manager');
    const assigned = (await list()).body;
    assert.deepEqual(assigned.map((item) => item.activity.entryId), [training.entryId, event.entryId]);
    assert.equal(assigned[0].weekStatus, 'partially_approved');
    assert.equal((await call('/reports/dashboard/manager')).body.pendingApprovals, 2);
    assert.equal((await hoursReport()).body.totals.actual, 12);
    assert.equal((await review('returned', [t])).status, 400);
    assert.equal((await review('returned', [t], 'Add details')).status, 200);
    assert.equal((await review('rejected', [e], 'Clarify attendance')).status, 200);

    as(employee.id, 'associate');
    const corrections = (await own()).body[0];
    assert.deepEqual(corrections.entries.map((entry) => entry.status), ['approved', 'returned', 'rejected']);
    assert.equal(corrections.entries[1].managerComment, 'Add details');
    assert.ok(corrections.entries[1].reviewedAt);
    assert.equal(corrections.history.find((item) => item.entryId === training.entryId).activityName, 'Security');
    assert.equal((await call('/timesheets/me/submit', 'POST', payload)).status, 200);

    as('cross-org-admin', 'admin', 'org-b');
    assert.equal((await review('approved', [t])).status, 404);
    employee.managerId = null;
    as('reporting-manager', 'manager');
    assert.deepEqual((await list()).body, []);
    as('organisation-admin', 'admin');
    process.env.TIMESHEET_ACTIVITY_PREVIEW = '0';
    assert.equal((await review('approved', [t])).status, 403);
    process.env.TIMESHEET_ACTIVITY_PREVIEW = '1';
    assert.equal((await review('approved', [t, e])).status, 200);
    const report = (await hoursReport()).body;
    assert.equal(report.totals.approved, 40);
    assert.equal(report.projects[0].approved, 28);
    assert.equal(report.allocation[0].actual, 28);
    assert.equal(report.employees[0].actual, 40);

    as(employee.id, 'associate');
    const final = (await own()).body[0];
    const dashboard = (await call('/reports/dashboard/associate')).body;
    assert.equal(dashboard.enteredHours, 40);
    assert.equal(dashboard.currentStatus, 'approved');
    assert.deepEqual(final.entries.map((entry) => entry.status), ['approved', 'approved', 'approved']);
    assert.ok(final.history.some((item) => item.action === 'resubmitted'));
    assert.equal(final.history.filter((item) => item.entryId === training.entryId && item.action === 'approved').length, 1);
    const notifications = (await call('/notifications')).body;
    assert.equal(notifications.filter((item) => item.projectName === 'Security' && item.status === 'approved').length, 1);
    assert.equal(notifications.find((item) => item.projectName === 'Company event' && item.status === 'rejected').comment, 'Clarify attendance');
    const notice = notifications.find((item) => item.projectName === 'Security');
    assert.equal((await call('/notifications/' + notice.id, 'PATCH', { read: true })).status, 200);
    assert.equal((await call('/notifications')).body.find((item) => item.id === notice.id).read, true);
    as('different-associate', 'associate');
    assert.deepEqual((await call('/notifications')).body, []);
    assert.equal((await call('/notifications/' + notice.id, 'PATCH', { read: true })).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
