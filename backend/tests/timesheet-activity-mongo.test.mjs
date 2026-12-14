import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

test('real MongoDB validator upgrade and mixed timesheet workflow', {
  skip: process.env.RUN_TIMESHEET_MONGO_TEST !== '1' && 'Requires the disposable loopback replica set',
}, async () => {
  // Never load the application or its configured URI before replacing these values.
  const port = Number(process.env.TIMESHEET_TEST_MONGO_PORT);
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  const dbName = 'timesheet_rollout_test_' + randomUUID().replaceAll('-', '');
  Object.assign(process.env, {
    NODE_ENV: 'test', TIMESHEET_ACTIVITY_PREVIEW: '0', TIMESHEET_NO_LISTEN: '1', LMS_AUTOSTART: '0',
    TIMESHEET_ACTIVITIES_ENABLED: '0', TIMESHEET_VERIFY_SCHEMA_ONLY: '1',
    MONGODB_URI: `mongodb://127.0.0.1:${port}/?replicaSet=timesheet_rollout_test`,
    MONGODB_DB_NAME: dbName, JWT_SECRET: randomUUID() + randomUUID(), LMS_SSO_SECRET: '',
  });
  const mongoose = (await import('mongoose')).default;
  const { connectMongo, disconnectMongo } = await import('../dist/mongo.js');
  const { ensureMongoSchema } = await import('../dist/mongoSchema.js');
  const { app, startDatabase } = await import('../dist/server.js');
  const { signToken } = await import('../dist/auth.js');
  const { addDays, currentWeekStart } = await import('../dist/lib/dates.js');
  const { EmployeeModel } = await import('../dist/models/employee.js');
  const { Organisation } = await import('../dist/models/organisation.js');
  const { AllocationModel, Project } = await import('../dist/models/project.js');
  const { timesheetValidator, timesheetEventValidator } = await import('../dist/models/timesheet.js');
  let server;
  try {
    await connectMongo();
    const db = mongoose.connection.db;
    assert.equal(db.databaseName, dbName);
    assert.equal((await db.admin().command({ hello: 1 })).setName, 'timesheet_rollout_test');

    const legacyTimesheets = structuredClone(timesheetValidator);
    const legacyEntry = legacyTimesheets.$jsonSchema.properties.entries.items;
    legacyEntry.required.push('projectId');
    delete legacyEntry.oneOf;
    for (const field of ['activityKind', 'entryId', 'name', 'trainingSource', 'lmsCourseId']) delete legacyEntry.properties[field];
    const legacyEvents = structuredClone(timesheetEventValidator);
    for (const field of ['activityKind', 'entryId', 'activityName']) delete legacyEvents.$jsonSchema.properties[field];
    await db.createCollection('timesheets', { validator: legacyTimesheets });
    await db.createCollection('timesheet_events', { validator: legacyEvents });

    const organisation = await Organisation.create({ name: 'Isolated rollout test', settings: { requireDescription: false }, overtimePolicy: { enabled: true } });
    async function employee(code, role, managerId) {
      return EmployeeModel.create({ organisationId: organisation.id, employeeCode: code, name: code, email: code.toLowerCase() + '@example.test', passwordHash: 'test fixture, not usable as a password', systemRole: role, managerId });
    }
    // Apply the new schema after inserting the representative legacy BSON below.
    const weekStart = currentWeekStart();
    const ids = { legacy: randomUUID(), legacyWorker: randomUUID(), project: randomUUID(), legacyEvent: randomUUID() };
    const now = new Date();
    const legacy = {
      _id: ids.legacy, organisationId: organisation.id, employeeId: ids.legacyWorker, weekStart, updatedAt: now, __v: 0,
      entries: [{ projectId: ids.project, hours: [8, 8, 8, 8, 8, 0, 0], status: 'draft' }],
    };
    const history = { _id: ids.legacyEvent, timesheetId: ids.legacy, at: now, actorId: ids.legacyWorker, action: 'saved', projectId: null };
    await db.collection('timesheets').insertOne(legacy);
    await db.collection('timesheet_events').insertOne(history);
    // The same count-only preflight can be used on existing collections before applying validators.
    assert.equal(await db.collection('timesheets').countDocuments({ $nor: [timesheetValidator] }), 0);
    assert.equal(await db.collection('timesheet_events').countDocuments({ $nor: [timesheetEventValidator] }), 0);
    await assert.rejects(startDatabase(true), /required validator is not active/);
    await ensureMongoSchema();
    await startDatabase(true);
    assert.deepEqual(await db.collection('timesheets').findOne({ _id: ids.legacy }), legacy);
    assert.deepEqual(await db.collection('timesheet_events').findOne({ _id: ids.legacyEvent }), history);
    const projectManager = await employee('PM', 'manager', null);
    const reportingManager = await employee('RM', 'manager', null);
    const admin = await employee('ADMIN', 'admin', null);
    const worker = await employee('WORKER', 'associate', reportingManager.id);
    const legacyWorker = await EmployeeModel.create({ _id: ids.legacyWorker, organisationId: organisation.id, employeeCode: 'LEGACY', name: 'Legacy employee', email: 'legacy@example.test', passwordHash: 'test fixture, not usable as a password', systemRole: 'associate' });
    await Project.create({ _id: ids.project, organisationId: organisation.id, code: 'TEST', name: 'Test project', client: 'Test', managerId: projectManager.id, startDate: weekStart, endDate: addDays(weekStart, 6), color: '#334455', overtimeAccepted: true });
    for (const owner of [worker, legacyWorker]) {
      await AllocationModel.create({ organisationId: organisation.id, employeeId: owner.id, projectId: ids.project, startDate: weekStart, endDate: addDays(weekStart, 6), weeklyHours: 40 });
    }
    server = await new Promise((resolve, reject) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
      listener.on('error', reject);
    });
    const request = async (actor, method, path, payload, expected = 200) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
        method, headers: { Authorization: 'Bearer ' + signToken(actor.id, false, undefined).token, 'Content-Type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      const output = await response.json();
      assert.equal(response.status, expected, method + ' ' + path + ': ' + JSON.stringify(output));
      return output;
    };
    const project = { projectId: ids.project, hours: [8, 8, 8, 4, 0, 0, 0], tasks: [] };
    const training = { activityKind: 'training', entryId: randomUUID(), name: 'Safety course', description: 'Required', trainingSource: 'other_required', hours: [1, 0, 0, 4, 3, 0, 0] };
    const event = { activityKind: 'event', entryId: randomUUID(), name: 'Team meeting', description: 'Official event', hours: [0, 0, 0, 0, 4, 0, 0] };
    const mixed = { activities: true, weekStart, entries: [project, training, event] };
    // Prove that the upgraded server rejects invalid BSON independently of Mongoose.
    const invalid = { ...legacy, _id: randomUUID(), employeeId: randomUUID(), entries: [{ ...training, status: 'draft', projectId: ids.project }] };
    await assert.rejects(db.collection('timesheets').insertOne(invalid), { code: 121 });

    process.env.TIMESHEET_ACTIVITY_PREVIEW = '0';
    assert.equal((await request(worker, 'GET', '/timesheets/me/activity-access')).enabled, false);
    await request(worker, 'PUT', '/timesheets/me/draft', mixed, 400);
    // Project-only save, submission, review and read must still work with mixed writes disabled.
    const original = { weekStart, entries: [{ ...project, hours: [9, 7, 8, 8, 8, 0, 0] }] };
    await request(legacyWorker, 'PUT', '/timesheets/me/draft', original);
    await request(legacyWorker, 'POST', '/timesheets/me/submit', original);
    const overtime = db.collection('overtime_requests');
    const legacyOvertime = await overtime.findOne({ timesheetId: ids.legacy, source: 'timesheet' });
    assert.equal(legacyOvertime.projectId, ids.project);
    assert.equal(legacyOvertime.hours, 1);
    await request(projectManager, 'POST', '/overtime-requests/' + legacyOvertime._id + '/review', { status: 'approved' });

    const review = (actor, items, action = 'approved', comment, expected) => request(actor, 'POST', '/approvals/review', { items, action, comment }, expected);
    await review(projectManager, [{ timesheetId: ids.legacy, projectId: ids.project }]);
    assert.equal((await request(legacyWorker, 'GET', '/timesheets/' + ids.legacy)).entries[0].status, 'approved');

    process.env.TIMESHEET_ACTIVITIES_ENABLED = '1';
    const draft = await request(worker, 'PUT', '/timesheets/me/draft', mixed);
    const persisted = await db.collection('timesheets').findOne({ _id: draft.id });
    assert.deepEqual(persisted.entries.map(({ status }) => status), ['draft', 'draft', 'draft']);
    assert.equal(persisted.entries[1].entryId, training.entryId);
    assert.equal(persisted.entries[2].projectId, undefined);
    await request(worker, 'POST', '/timesheets/me/submit', { ...mixed, weekStart: addDays(weekStart, -21) }, 400);
    await request(worker, 'PUT', '/timesheets/me/draft', { ...mixed, entries: [project, { ...training, entryTypes: ['overtime', ...Array(6).fill('regular')] }, event] }, 400);
    const submitted = await request(worker, 'POST', '/timesheets/me/submit', mixed);
    assert.deepEqual(submitted.entries.map(({ status }) => status), ['pending', 'pending', 'pending']);
    assert.equal(await overtime.countDocuments({ timesheetId: draft.id }), 0, 'Non-project daily excess must not generate overtime');


    const refs = {
      project: { timesheetId: draft.id, projectId: ids.project },
      training: { timesheetId: draft.id, entryId: training.entryId },
      event: { timesheetId: draft.id, entryId: event.entryId },
    };
    const queue = await request(reportingManager, 'GET', '/approvals');
    assert.deepEqual(queue.map((item) => item.activity?.entryId), [training.entryId, event.entryId]);
    assert.deepEqual(queue[0].categoryHours, { project: 28, training: 8, event: 4 });
    await review(projectManager, [refs.project, refs.training], 'approved', undefined, 403);
    assert.equal((await db.collection('timesheets').findOne({ _id: draft.id })).entries[0].status, 'pending');
    const correctedProjectHours = [9, 7, 8, 4, 0, 0, 0];
    await request(projectManager, 'POST', '/approvals/modify', { ...refs.project, hours: correctedProjectHours, reason: 'Correct the daily project split' });
    const mixedOvertime = await overtime.find({ timesheetId: draft.id, source: 'timesheet' }).toArray();
    assert.equal(mixedOvertime.length, 1);
    assert.equal(mixedOvertime[0].projectId, ids.project);
    assert.equal(mixedOvertime[0].hours, 1, 'Only the project hours exceeding the threshold count as overtime');

    await review(projectManager, [refs.project]);
    await review(reportingManager, [refs.training], 'returned', 'Add detail');
    await review(reportingManager, [refs.event], 'rejected', 'Clarify event');
    const correction = await request(worker, 'GET', '/timesheets/' + draft.id);
    assert.deepEqual(correction.activities.map(({ status }) => status), ['returned', 'rejected']);
    assert.equal(correction.activities[0].managerComment, 'Add detail');
    await request(worker, 'POST', '/timesheets/me/submit', { ...mixed, entries: [project, { ...training, description: 'Added details' }, event] });
    await review(admin, [refs.training, refs.event]);
    const approved = await request(worker, 'GET', '/timesheets/' + draft.id);
    assert.deepEqual([...approved.entries, ...approved.activities].map(({ status }) => status), ['approved', 'approved', 'approved']);
    assert.equal(approved.activities[0].reviewedBy, admin.id);
    assert.ok(approved.activities[0].reviewedAt);
    assert.equal((await db.collection('timesheet_events').findOne({ timesheetId: draft.id, entryId: event.entryId, action: 'rejected' })).comment, 'Clarify event');
    const notifications = await request(worker, 'GET', '/notifications');
    assert.equal(notifications.find((item) => item.projectName === 'Safety course').status, 'approved');
    const report = await request(admin, 'GET', '/reports/hours?from=' + weekStart + '&to=' + weekStart);
    assert.equal(report.totals.approved, 80);
    assert.equal(report.projects[0].approved, 68);

    // A zero-hour draft may remain alongside the approved submission.
    const leftover = { ...event, entryId: randomUUID(), name: 'Unused draft', hours: Array(7).fill(0), status: 'draft' };
    const sheets = db.collection('timesheets');
    await sheets.updateOne({ _id: draft.id }, { $push: { entries: leftover } });
    const locked = await sheets.findOne({ _id: draft.id });
    const historyCount = await db.collection('timesheet_events').countDocuments({ timesheetId: draft.id });
    for (const method of ['PUT', 'POST']) {
      const path = method === 'PUT' ? '/timesheets/me/draft' : '/timesheets/me/submit';
      for (const added of [training, event]) {
        const response = await request(worker, method, path, { ...mixed, entries: [{ ...added, entryId: randomUUID() }] }, 409);
        assert.match(response.message, /fully approved/);
      }
      await request(worker, method, path, { ...mixed, entries: [{ ...training, name: 'Attempted edit' }] }, 409);
      await request(worker, method, path, { ...mixed, entries: [{ ...leftover, hours: event.hours }] }, 409);
      await request(worker, method, path, { ...mixed, entries: [], removedEntryIds: [event.entryId] }, 409);
      await request(worker, method, path, { ...mixed, entries: [], removedEntryIds: [leftover.entryId] }, 409);
    }
    assert.deepEqual(await sheets.findOne({ _id: draft.id }), locked);
    assert.equal(await db.collection('timesheet_events').countDocuments({ timesheetId: draft.id }), historyCount);

    const reopen = '/timesheets/' + draft.id + '/reopen';
    await request(worker, 'POST', reopen, { reason: 'Needs correction' }, 403);
    await request(reportingManager, 'POST', reopen, { reason: 'Needs correction' }, 403);
    await request(admin, 'POST', reopen, { reason: 'Needs correction' });
    const reopened = await request(worker, 'GET', '/timesheets/' + draft.id);
    assert.deepEqual(reopened.activities.map(({ status }) => status), ['returned', 'returned', 'draft']);
    const corrected = { ...mixed, entries: [project, { ...training, description: 'Corrected after reopening' }, event], removedEntryIds: [leftover.entryId] };
    const afterReopen = await request(worker, 'PUT', '/timesheets/me/draft', corrected);
    assert.equal(afterReopen.entries[1].description, 'Corrected after reopening');
    assert.equal(afterReopen.entries.some((entry) => entry.entryId === leftover.entryId), false);
    const resubmitted = await request(worker, 'POST', '/timesheets/me/submit', { ...corrected, removedEntryIds: [] });
    assert.deepEqual(resubmitted.entries.map(({ status }) => status), ['pending', 'pending', 'pending']);

    const weeklyQueue = '/approvals?status=all&weekStart=' + weekStart;
    const scoped = (await request(reportingManager, 'GET', weeklyQueue)).filter((item) => item.timesheetId === draft.id);
    assert.deepEqual(scoped.map((item) => item.activity?.entryId), [training.entryId, event.entryId]);
    assert.equal(scoped[0].timesheetTotal, 40, 'The weekly rollup includes separately reviewed project work');
    await review(reportingManager, [refs.training, refs.project], 'approved', undefined, 403);
    assert.deepEqual((await sheets.findOne({ _id: draft.id })).entries.map(({ status }) => status), ['pending', 'pending', 'pending']);
    const result = await review(reportingManager, scoped.map((item) => ({ timesheetId: item.timesheetId, entryId: item.activity.entryId })));
    assert.equal(result.updated, 2);
    const refreshed = (await request(reportingManager, 'GET', weeklyQueue)).filter((item) => item.timesheetId === draft.id);
    assert.deepEqual(refreshed.map((item) => item.activity.status), ['approved', 'approved']);
    assert.equal(refreshed[0].weekStatus, 'partially_approved');
    await review(reportingManager, [refs.training, refs.event], 'approved', undefined, 409);
    await review(projectManager, [refs.project]);
    const fullyApproved = (await request(reportingManager, 'GET', weeklyQueue)).find((item) => item.timesheetId === draft.id);
    assert.equal(fullyApproved.weekStatus, 'approved');

    await request(admin, 'POST', reopen, { reason: 'Test selective rejection' });
    await request(worker, 'POST', '/timesheets/me/submit', { ...mixed, removedEntryIds: [] });
    await review(reportingManager, [refs.training, refs.event, refs.project], 'rejected', 'Needs changes', 403);
    await review(reportingManager, [refs.training, refs.event], 'rejected', '', 400);
    assert.deepEqual((await sheets.findOne({ _id: draft.id })).entries.map(({ status }) => status), ['pending', 'pending', 'pending']);
    await review(projectManager, [refs.project]);
    const rejectable = (await request(reportingManager, 'GET', weeklyQueue))
      .filter((item) => item.timesheetId === draft.id && item.activity.status === 'pending')
      .map((item) => ({ timesheetId: item.timesheetId, entryId: item.activity.entryId }));
    const rejection = await review(reportingManager, rejectable, 'rejected', 'Please add evidence');
    assert.equal(rejection.updated, 2);
    const rejected = await request(worker, 'GET', '/timesheets/' + draft.id);
    assert.deepEqual([...rejected.entries, ...rejected.activities].map(({ status }) => status), ['approved', 'rejected', 'rejected']);
    assert.ok(rejected.activities.every((item) => item.managerComment === 'Please add evidence'));
    const recentNotices = (await request(worker, 'GET', '/notifications')).filter((item) => item.status === 'rejected' && item.comment === 'Please add evidence');
    assert.deepEqual(recentNotices.map((item) => item.projectName).sort(), ['Safety course', 'Team meeting']);
    const afterRejection = await request(worker, 'POST', '/timesheets/me/submit', {
      ...mixed, entries: [{ ...training, description: 'Evidence added' }, { ...event, description: 'Evidence added' }],
    });
    assert.deepEqual(afterRejection.entries.map(({ status }) => status), ['approved', 'pending', 'pending']);
    const afterResubmission = (await request(reportingManager, 'GET', weeklyQueue)).find((item) => item.timesheetId === draft.id);
    assert.equal(afterResubmission.weekStatus, 'partially_approved');



    assert.equal(await db.collection('timesheets').countDocuments({ $nor: [timesheetValidator] }), 0);
    assert.equal(await db.collection('timesheet_events').countDocuments({ $nor: [timesheetEventValidator] }), 0);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (mongoose.connection.db?.databaseName === dbName) await mongoose.connection.db.dropDatabase();
    await disconnectMongo();
  }
});
