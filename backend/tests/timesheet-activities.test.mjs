import assert from 'node:assert/strict';
import test from 'node:test';
import { TimesheetModel, TimesheetEvent } from '../dist/models/timesheet.js';
import { toEntry, toWorkActivityEntry } from '../dist/data.js';

const hours = [8, 0, 0, 0, 0, 0, 0];
const projectId = 'd449db7b-ad12-45cd-8664-581c145da723';
const trainingId = 'd449db7b-ad12-45cd-8664-581c145da724';
const eventId = 'd449db7b-ad12-45cd-8664-581c145da725';
const project = { projectId, hours, status: 'approved', originalHours: [7, 0, 0, 0, 0, 0, 0] };
const training = { activityKind: 'training', entryId: trainingId, name: 'Safety', description: 'Workshop', hours, status: 'draft', trainingSource: 'company_lms', lmsCourseId: 'safety-101' };
const event = { activityKind: 'event', entryId: eventId, name: 'All hands', description: 'Quarterly session', hours, status: 'draft' };
const timesheet = (entries) => new TimesheetModel({ organisationId: 'org-a', employeeId: 'employee-a', weekStart: '2026-11-30', entries });

test('legacy project rows still validate and retain the existing response shape', async () => {
  await timesheet([project]).validate();
  const response = toEntry(project);
  assert.equal(response.projectId, projectId);
  assert.equal(response.status, 'approved');
  assert.deepEqual(response.originalHours, project.originalHours);
  assert.equal(Object.hasOwn(response, 'entryId'), false);
  assert.deepEqual(toWorkActivityEntry(project), { ...response, activityKind: 'project', entryId: projectId });
});

test('multiple manual activities can share a name and have distinct stable IDs', async () => {
  const secondTraining = { ...training, entryId: 'd449db7b-ad12-45cd-8664-581c145da726', trainingSource: 'other_required' };
  delete secondTraining.lmsCourseId;
  const secondEvent = { ...event, entryId: 'd449db7b-ad12-45cd-8664-581c145da727' };
  await timesheet([project, training, secondTraining, event, secondEvent]).validate();
  for (const activity of [training, secondTraining, event, secondEvent]) {
    const response = toWorkActivityEntry(activity);
    assert.equal(response.entryId, activity.entryId);
    assert.equal(response.name, activity.name);
    assert.deepEqual(response.hours, hours);
    assert.equal(Object.hasOwn(response, 'projectId'), false);
  }
});

test('category-specific fields and weekly identities are validated', async () => {
  const invalid = [
    [{ ...project, projectId: undefined }],
    [{ ...project, activityKind: 'project' }],
    [{ ...project, activityKind: 'project', entryId: projectId, name: 'Manual name' }],
    [project, { ...project, activityKind: 'project', entryId: trainingId }],
    [project, { ...training, entryId: projectId }],
    [training, { ...event, entryId: trainingId }],
    [{ ...event, entryId: undefined }],
    [{ ...training, entryId: 'invalid' }],
    [{ ...event, projectId }],
    [{ ...training, name: '   ' }],
    [{ ...event, description: '' }],
    [{ ...event, description: 'a'.repeat(2001) }],
    [{ ...training, trainingSource: undefined }],
    [{ ...training, trainingSource: 'other_required' }],
    [{ ...event, trainingSource: 'company_lms' }],
    [{ ...event, hours: [8] }],
  ];
  for (const entries of invalid) {
    await assert.rejects(timesheet(entries).validate(), { name: 'ValidationError' }, JSON.stringify(entries));
  }
});

test('existing audit events and future activity-specific events can be validated', async () => {
  const decision = { timesheetId: 'sheet-a', actorId: 'manager-a', action: 'approved', at: new Date('2026-12-02T00:00:00Z') };
  await new TimesheetEvent({ ...decision, projectId }).validate();
  await new TimesheetEvent({ ...decision, projectId: null, activityKind: 'training', activityName: 'Safety', entryId: trainingId }).validate();
  await new TimesheetEvent({ ...decision, action: 'submitted' }).validate();
});
