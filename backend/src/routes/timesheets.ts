/**
 * Weekly timesheets and project-level approvals (rules mirror frontend/src/mocks/handlers/workflow.ts).
 *
 *  - One timesheet per employee per week (unique index); one entry per project, hours Mon..Sun.
 *  - Employees record time only on projects they are allocated to that week, inside the allocation dates.
 *  - Submitted (pending) and approved entries are locked until returned / rejected or reopened by an admin.
 *  - Each entry is approved by the manager of its project (admins may review any project).
 *  - Overtime is flagged into overtime_requests, separate from the ordinary hours.
 *
 * Inside a transaction every query carries the session and runs one after another (a session cannot
 * run operations in parallel).
 */
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { ClientSession } from 'mongoose';
import { uniqueViolation, withTransaction } from '../mongo.js';
import { currentUser, requireAuth, requireRole, type AuthUser } from '../auth.js';
import { HttpError, assertId, isISODate, isUuid, str } from '../http.js';
import {
  fetchTimesheets, isEntryLocked, loadAllocations, loadApprovedLeaves, loadCalendars, loadEmployees, lockDoc,
  isProjectWorkEntry, type EntryLean, type Timesheet, type TimesheetEntry,
  type TimesheetTask, type Tx, type WorkActivityTimesheet, type WorkActivityTimesheetLean, type WorkActivityEntryLean,
} from '../data.js';
import { EmployeeModel } from '../models/employee.js';
import { Project } from '../models/project.js';
import { OvertimeRequestModel } from '../models/requests.js';
import { TimesheetEvent, TimesheetModel, type EVENT_ACTIONS } from '../models/timesheet.js';
import { TimesheetReminderModel } from '../models/timesheetReminder.js';
import { canSee, directReportIds, managedProjectIds, visibleEmployeeIds } from '../scope.js';
import { readPolicy, readSettings, type OvertimePolicy } from './organisation.js';
import { addDays, currentWeekStart, startOfWeek, sum, weekDates } from '../lib/dates.js';
import { allocationsForWeek, computeOvertime, dailyTotals, entryTotal, expectedWeekHours, halfDayHours, leaveHours, type CalendarLike } from '../lib/workCalc.js';
import {
  dailyRuleViolation, entryRuleViolation, hoursForEntryTypes, overtimeRuleViolation, preApprovedByProject,
  type EntryRuleContext, type RuleEntry,
} from '../lib/timesheetRules.js';
import { ENTRY_TYPES, TASK_STATUSES, TRAINING_SOURCES, type TrainingSource } from '../models/timesheet.js';
import { config } from '../config.js';
import { activitiesEnabled } from '../lib/activityRollout.js';
import type { EntryType } from '../data.js';

const MAX_DESCRIPTION = 2000;
const MAX_TASK_TITLE = 200;
const MAX_TASK_TEXT = 2000;

function validateHours(hours: unknown, increment: number): number[] {
  if (!Array.isArray(hours) || hours.length !== 7) throw new HttpError(400, 'Each entry needs 7 daily values (Monday–Sunday).');
  return hours.map((h) => {
    const v = Number(h);
    if (!Number.isFinite(v) || v < 0 || v > 24) throw new HttpError(400, 'Daily hours must be between 0 and 24.');
    if (Math.abs(v / increment - Math.round(v / increment)) > 1e-9) throw new HttpError(400, `Hours must be in ${increment}-hour increments.`);
    return v;
  });
}

/** Defaults to 7 days of 'regular' when omitted, so older clients keep working unchanged. */
function validateEntryTypes(entryTypes: unknown): EntryType[] {
  if (entryTypes === undefined) return Array(7).fill('regular') as EntryType[];
  if (!Array.isArray(entryTypes) || entryTypes.length !== 7) throw new HttpError(400, 'Each entry needs 7 daily entry types (Monday–Sunday).');
  return entryTypes.map((t) => {
    if (!(ENTRY_TYPES as readonly string[]).includes(String(t))) throw new HttpError(400, `Unknown entry type "${t}".`);
    return t as EntryType;
  });
}

/** Validates one project's tasks for a single save; assigns a fresh id to any task missing one. Each
 * task's hours reuse the same bounds the standalone Work Progress feature used to enforce. */
function validateTasks(raw: unknown, requireDescription: boolean): TimesheetTask[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, 'Tasks must be a list.');
  const minHours = Math.max(config.workProgress.minHours, 0.01);
  return raw.map((item) => {
    const r = (item ?? {}) as Record<string, unknown>;
    const day = Number(r.day);
    if (!Number.isInteger(day) || day < 0 || day > 6) throw new HttpError(400, 'Each task needs a valid day (Monday–Sunday).');
    const title = str(r.title);
    if (!title) throw new HttpError(400, 'Each task needs a title.');
    if (title.length > MAX_TASK_TITLE) throw new HttpError(400, `Task titles can be at most ${MAX_TASK_TITLE} characters.`);
    const description = str(r.description);
    if (description.length > MAX_TASK_TEXT) throw new HttpError(400, `Task descriptions can be at most ${MAX_TASK_TEXT} characters.`);
    if (requireDescription && !description) throw new HttpError(400, `Add a description for the task "${title}".`);
    const hoursSpent = Number(r.hoursSpent);
    if (!Number.isFinite(hoursSpent) || hoursSpent < minHours || hoursSpent > config.workProgress.maxHours) {
      throw new HttpError(400, `A task's hours must be between ${minHours} and ${config.workProgress.maxHours}.`);
    }
    const status = (TASK_STATUSES as readonly string[]).includes(String(r.status)) ? (r.status as TimesheetTask['status']) : 'not_started';
    const blockers = str(r.blockers);
    if (blockers.length > MAX_TASK_TEXT) throw new HttpError(400, 'Blocker details can be at most 2000 characters.');
    return { id: str(r.id) || randomUUID(), day, title, description, hoursSpent, status, blockers };
  });
}

/** The employee's choice of which project should get a day's overtime (day-index -> projectId). A
 * choice is only honored when that project is actually one of this save's entries with hours > 0 on
 * that day — anything else (a stale pick after editing hours, a bad key) is silently dropped rather
 * than rejected, so it can never block a save; `computeOvertime` just falls back to its own default. */
function parseOvertimeChoice(raw: unknown, entries: TimesheetEntry[]): Record<number, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const result: Record<number, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const day = Number(key);
    if (!Number.isInteger(day) || day < 0 || day > 6) continue;
    const projectId = str(value);
    const entry = projectId ? entries.find((e) => e.projectId === projectId) : undefined;
    if (!entry || (entry.hours[day] ?? 0) <= 0) continue;
    result[day] = projectId;
  }
  return Object.keys(result).length ? result : undefined;
}

async function projectNames(org: string, tx?: Tx): Promise<Map<string, string>> {
  const docs = await Project.find({ organisationId: org }).select('name').session(tx ?? null).lean<Array<{ _id: string; name: string }>>();
  return new Map(docs.map((p) => [p._id, p.name]));
}

/** Whether each project currently accepts overtime — checked again on every save, so a project that
 * stops accepting overtime after an 'overtime' entry was saved is caught before it can be submitted. */
async function projectOvertimeAcceptance(org: string, tx?: Tx): Promise<Map<string, boolean>> {
  const docs = await Project.find({ organisationId: org }).select('overtimeAccepted').session(tx ?? null).lean<Array<{ _id: string; overtimeAccepted: boolean }>>();
  return new Map(docs.map((p) => [p._id, p.overtimeAccepted]));
}

interface NewEvent {
  timesheetId: string;
  actorId: string;
  action: (typeof EVENT_ACTIONS)[number];
  projectId: string | null;
  entryId?: string;
  activityKind?: 'training' | 'event';
  activityName?: string;
  comment: string | null;
}

async function addEvents(session: ClientSession, events: NewEvent[]): Promise<void> {
  if (events.length) await TimesheetEvent.insertMany(events, { session });
}

async function loadOne(org: string, id: string, tx?: Tx, includeActivities = false): Promise<Timesheet> {
  const ts = (await fetchTimesheets(org, { ids: [id], includeActivities }, tx))[0];
  if (!ts) throw new HttpError(404, 'Timesheet not found.');
  return ts;
}

/** Project ids (within `projectIds`) that currently accept overtime — a project outside this set can
 * never receive an auto-flagged OvertimeRequest, regardless of any employee choice. */
async function loadAcceptingProjectIds(org: string, projectIds: string[], tx?: Tx): Promise<Set<string>> {
  if (!projectIds.length) return new Set();
  const docs = await Project.find({ organisationId: org, _id: { $in: projectIds }, overtimeAccepted: true })
    .select('_id')
    .session(tx ?? null)
    .lean<{ _id: string }[]>();
  return new Set(docs.map((d) => d._id));
}

/** Overtime weekly maximum and (when required) pre-approval for the week's submitted project entries.
 * Shared by the employee's submit and the approver's correction so neither can bypass the policy. */
async function assertOvertimePolicy(
  session: ClientSession, org: string, employeeId: string, weekStart: string, submitted: RuleEntry[],
  calendar: CalendarLike | undefined, policy: OvertimePolicy, names: Map<string, string>, overrides?: Record<number, string>,
): Promise<void> {
  if (!policy.enabled) return;
  const accepting = await loadAcceptingProjectIds(org, submitted.map((e) => e.projectId), session);
  const rows = policy.requirePreApproval
    ? await OvertimeRequestModel.find({ organisationId: org, employeeId, weekStart, source: 'pre_approval', status: 'approved' })
      .select('projectId hours').session(session).lean<Array<{ projectId: string; hours: number }>>()
    : [];
  const violation = overtimeRuleViolation(submitted, weekStart, calendar, policy, accepting, preApprovedByProject(rows), names, overrides);
  if (violation) throw new HttpError(400, violation);
}

/** Keeps auto-flagged overtime records in step with the submitted hours (pending records only).
 * `overrides` (day-index -> projectId) lets the employee's own choice of which project a day's
 * overtime belongs to win over the default "most hours that day" attribution — only ever passed in
 * from the employee's own submit; other callers (e.g. a manager's hour correction) omit it. */
async function syncOvertime(session: ClientSession, org: string, ts: Timesheet, policy: OvertimePolicy, overrides?: Record<number, string>): Promise<void> {
  if (!policy.enabled || !policy.autoFlag) return;
  const employees = await loadEmployees(org, session);
  const emp = employees.get(ts.employeeId);
  const calendars = await loadCalendars(org, session);
  const submitted = ts.entries.filter((e) => e.status !== 'draft');
  const acceptingProjectIds = await loadAcceptingProjectIds(org, submitted.map((e) => e.projectId), session);
  const breakdown = computeOvertime(submitted, ts.weekStart, calendars.get(emp?.calendarId ?? ''), policy, overrides, acceptingProjectIds);
  for (const [projectId, hours] of Object.entries(breakdown.byProject)) {
    const existing = await OvertimeRequestModel.findOne({ timesheetId: ts.id, projectId, source: 'timesheet' }).select('status').session(session).lean<{ _id: string; status: string }>();
    if (!existing) {
      await OvertimeRequestModel.create(
        [{
          organisationId: org, employeeId: ts.employeeId, projectId, weekStart: ts.weekStart, hours,
          reason: 'Additional hours flagged automatically from the submitted timesheet.', source: 'timesheet', timesheetId: ts.id,
        }],
        { session },
      );
    } else if (existing.status === 'pending') {
      await OvertimeRequestModel.updateOne({ _id: existing._id }, { $set: { hours } }).session(session);
    }
  }
  await OvertimeRequestModel.deleteMany({ timesheetId: ts.id, source: 'timesheet', status: 'pending', projectId: { $nin: Object.keys(breakdown.byProject) } }).session(session);
}

/** Drops undefined keys so optional fields are simply absent in the stored document. */
const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

// ------------------------------------------------------------ save / submit

type ManualEntry = Exclude<WorkActivityEntryLean, EntryLean>;

function saveManualEntries(
  stored: ManualEntry[], inputs: Record<string, unknown>[], removed: unknown,
  increment: number, halfDay: number, allowWeekendEntry: boolean, submit: boolean,
): ManualEntry[] {
  if (removed !== undefined && (!Array.isArray(removed) || removed.some((id) => !isUuid(id)))) {
    throw new HttpError(400, 'Removed activity IDs must be a list of valid IDs.');
  }
  const entries = new Map(stored.map((entry) => [entry.entryId, entry]));
  const removals = new Set<string>((removed ?? []) as string[]);
  for (const id of removals) {
    const previous = entries.get(id);
    if (!previous) throw new HttpError(409, 'This activity no longer exists. Reload the timesheet.');
    if (previous.status !== 'draft') throw new HttpError(409, 'Only draft activities can be removed.');
    entries.delete(id);
  }
  const seen = new Set<string>();
  for (const input of inputs) {
    const { entryId, activityKind, trainingSource } = input;
    if (!isUuid(entryId) || entryId !== entryId.toLowerCase() || seen.has(entryId) || removals.has(entryId)) {
      throw new HttpError(400, 'Each activity must have a unique, stable ID.');
    }
    seen.add(entryId);
    if (input.projectId !== undefined || input.lmsCourseId !== undefined) throw new HttpError(400, 'Manual activities cannot specify a project or LMS course ID.');
    const previous = entries.get(entryId);
    if (previous && previous.activityKind !== activityKind) throw new HttpError(400, 'An activity cannot change category.');
    if (previous && isEntryLocked(previous.status)) continue;
    const name = str(input.name).trim();
    const description = str(input.description).trim();
    if (!name || name.length > MAX_TASK_TITLE || !description || description.length > MAX_DESCRIPTION) {
      throw new HttpError(400, 'Enter an activity name (up to 200 characters) and description (up to 2000 characters).');
    }
    const entryTypes = validateEntryTypes(input.entryTypes);
    if (entryTypes.includes('overtime')) throw new HttpError(400, 'Overtime cannot be assigned to Training or Events.');
    const hours = validateHours(input.hours, increment).map((h, i) =>
      entryTypes[i] === 'half_day' ? halfDay : entryTypes[i] === 'regular' ? h : 0,
    );
    if (!allowWeekendEntry && (hours[5]! > 0 || hours[6]! > 0)) throw new HttpError(400, 'Weekend entries are not allowed by your organisation.');
    const { managerComment, originalHours, reviewedBy, reviewedAt } = previous ?? {};
    const fields = {
      entryId, name, description, hours, entryTypes, tasks: [], status: previous?.status ?? 'draft' as const,
      ...(managerComment === undefined ? {} : { managerComment }),
      ...(originalHours === undefined ? {} : { originalHours }),
      ...(reviewedBy === undefined ? {} : { reviewedBy }),
      ...(reviewedAt === undefined ? {} : { reviewedAt }),
      updatedAt: new Date(),
    };
    if (activityKind === 'training' && TRAINING_SOURCES.includes(trainingSource as TrainingSource)) {
      const lmsCourseId = previous?.activityKind === 'training' && trainingSource === 'company_lms' ? previous.lmsCourseId : undefined;
      entries.set(entryId, { ...fields, activityKind, trainingSource: trainingSource as TrainingSource, ...(lmsCourseId ? { lmsCourseId } : {}) });
    } else if (activityKind === 'event' && trainingSource === undefined) {
      entries.set(entryId, { ...fields, activityKind });
    } else throw new HttpError(400, 'Choose a valid activity category and training source where applicable.');
  }
  return [...entries.values()].map((entry) =>
    submit && seen.has(entry.entryId) && !isEntryLocked(entry.status) && entryTotal(entry) > 0 ? { ...entry, status: 'pending' } : entry,
  );
}

async function saveOwnTimesheet(user: AuthUser, body: unknown, submit: boolean): Promise<Timesheet | WorkActivityTimesheet> {
  const b = (body ?? {}) as Record<string, unknown>;
  if (!isISODate(b.weekStart)) throw new HttpError(400, 'Week is required.', { weekStart: 'Week is required.' });
  if (b.entries !== undefined && !Array.isArray(b.entries)) throw new HttpError(400, 'Entries must be a list.');
  const weekStart = startOfWeek(b.weekStart);
  const minWeek = addDays(currentWeekStart(), -14);
  if (weekStart < minWeek || weekStart > currentWeekStart()) {
    throw new HttpError(400, 'Timesheets can only be saved for the current week or the two weeks before it.');
  }
  const weekEnd = addDays(weekStart, 6);
  const dates = weekDates(weekStart);
  const org = user.organisationId;
  const inputs = (b.entries ?? []) as Array<Record<string, unknown>>;
  if (inputs.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
    throw new HttpError(400, 'Each timesheet entry must be an object.');
  }
  const mixedActivities = activitiesEnabled() && b.activities === true;
  const projectInputs = inputs.filter((entry) => entry.activityKind === undefined || entry.activityKind === 'project');
  const manualInputs = inputs.filter((entry) => entry.activityKind === 'training' || entry.activityKind === 'event');
  if ((!mixedActivities && (b.activities === true || b.removedEntryIds !== undefined || manualInputs.length > 0))
    || inputs.length !== projectInputs.length + manualInputs.length) {
    throw new HttpError(400, 'Only project entries can currently be saved or submitted.');
  }

  const [settings, policy] = await Promise.all([readSettings(org), readPolicy(org)]);

  const run = () =>
    withTransaction(async (session) => {
      // Locking (or creating) the week's document serialises concurrent saves; the unique index on
      // (employeeId, weekStart) makes duplicate weekly timesheets impossible.
      let stored = await lockDoc<WorkActivityTimesheetLean>(TimesheetModel, { employeeId: user.id, weekStart }, session);
      if (!stored) {
        const [created] = await TimesheetModel.create([{ organisationId: org, employeeId: user.id, weekStart, entries: [] }], { session });
        stored = created!.toObject() as unknown as WorkActivityTimesheetLean;
      }
      // The project-only save replaces the entries array. Protect any activity rows until mixed saves are enabled.
      if (!mixedActivities && !stored.entries.every(isProjectWorkEntry)) {
        throw new HttpError(409, 'Timesheets with non-project activities cannot currently be edited.');
      }
      const submitted = stored.entries.filter((entry) => entry.status !== 'draft');
      const hasActivityChanges = manualInputs.length > 0
        || (b.removedEntryIds !== undefined && (!Array.isArray(b.removedEntryIds) || b.removedEntryIds.length > 0));
      if (mixedActivities && hasActivityChanges && submitted.length > 0 && submitted.every((entry) => entry.status === 'approved')) {
        throw new HttpError(409, 'This timesheet is fully approved. Training and Events are locked until an administrator reopens the week.');
      }
      const tsId = stored._id;
      const storedByProject = new Map<string, EntryLean>(stored.entries.filter(isProjectWorkEntry).map((e) => [e.projectId, e]));
      const existing = await loadOne(org, tsId, session);

      const allocations = allocationsForWeek(await loadAllocations(org, { from: weekStart, to: weekEnd, employeeIds: [user.id] }, session), user.id, weekStart);
      const allowed = new Set([...allocations.map((a) => a.projectId), ...existing.entries.map((e) => e.projectId)]);
      const names = await projectNames(org, session);
      const overtimeAcceptance = await projectOvertimeAcceptance(org, session);
      const calendars = await loadCalendars(org, session);
      const calendar = calendars.get(user.calendarId);
      const leaves = (await loadApprovedLeaves(org, weekStart, weekEnd, session)).filter((l) => l.employeeId === user.id);
      // Authoritative half-day value — the client's auto-calculated figure is a preview only; the
      // server recomputes it from the employee's own schedule so the two can never drift apart.
      const halfDay = halfDayHours(user, calendar);
      const ruleContext: EntryRuleContext = { dates, allocations, projectNames: names, overtimeAccepted: overtimeAcceptance, allowWeekendEntry: settings.allowWeekendEntry };

      const seen = new Set<string>();
      const entries: TimesheetEntry[] = projectInputs.map((input) => {
        const projectId = str(input.projectId);
        if (seen.has(projectId)) throw new HttpError(400, 'Each project can appear only once on a timesheet.');
        seen.add(projectId);
        if (!allowed.has(projectId)) throw new HttpError(403, 'You can only record time on projects you are allocated to for this week.');
        const prev = existing.entries.find((e) => e.projectId === projectId);
        if (prev && isEntryLocked(prev.status)) return prev; // locked entries are never changed by the employee
        const entryTypes = validateEntryTypes(input.entryTypes);
        // Tasks describe the work done (and still drive progress reporting) but no longer determine the
        // hours — the employee enters hours directly again. A task on a day that isn't regular/overtime
        // (e.g. the day was switched to leave after the task was added) is dropped, never rejected.
        const tasks = validateTasks(input.tasks, submit && settings.requireDescription).filter(
          (t) => entryTypes[t.day] === 'regular' || entryTypes[t.day] === 'overtime',
        );
        // Half Day hours are server-computed (never the client's value); Leave / Holiday days hold no project hours.
        const hours = hoursForEntryTypes(validateHours(input.hours, settings.hourIncrement), entryTypes, halfDay);
        // Overtime acceptance, weekend policy and allocation dates — the same rules an approver's correction must pass.
        const violation = entryRuleViolation({ projectId, hours, entryTypes }, ruleContext);
        if (violation) throw new HttpError(400, violation);
        // Deprecated: no longer written from the client. Old stored text is carried over untouched.
        const { managerComment, originalHours, reviewedBy, reviewedAt, description } = prev ?? {};
        return { projectId, hours, entryTypes, description: description ?? '', tasks, status: prev?.status ?? 'draft', managerComment, originalHours, reviewedBy, reviewedAt } as TimesheetEntry;
      });
      // Locked entries omitted from the payload are preserved.
      for (const prev of existing.entries) if (isEntryLocked(prev.status) && !seen.has(prev.projectId)) entries.push(prev);

      const storedManual = stored.entries.filter((entry): entry is ManualEntry => !isProjectWorkEntry(entry));
      const manual = mixedActivities ? saveManualEntries(storedManual, manualInputs, b.removedEntryIds, settings.hourIncrement, halfDay, settings.allowWeekendEntry, submit) : [];
      if (manual.some((entry) => seen.has(entry.entryId) || stored.entries.some((project) => isProjectWorkEntry(project) && (project.projectId === entry.entryId || project.entryId === entry.entryId)))) {
        throw new HttpError(400, 'Activity IDs cannot match project entry IDs.');
      }
      const daily = dailyTotals([...entries, ...manual]);
      const dailyViolation = dailyRuleViolation(daily, dates, leaves, leaveHours(user, calendar, 'half'));
      if (dailyViolation) throw new HttpError(400, dailyViolation);

      const wasSubmitted = [...existing.entries, ...storedManual].some((e) => e.status !== 'draft');
      const overtimeChoice = parseOvertimeChoice(b.overtimeProjectChoice, entries);
      if (submit) {
        const editable = entries.filter((e) => !isEntryLocked(e.status));
        const originallyLocked = new Set(storedManual.filter((entry) => isEntryLocked(entry.status)).map((entry) => entry.entryId));
        const editableManual = manual.filter((entry) => entry.status === 'pending' && !originallyLocked.has(entry.entryId));
        if (!editable.length && !editableManual.length) throw new HttpError(409, 'All entries for this week are already submitted.');
        if (sum([...editable, ...editableManual].map(entryTotal)) <= 0) throw new HttpError(400, mixedActivities ? 'Enter your working hours before submitting.' : 'Enter your project hours before submitting.');
        // The employee's adjusted weekly target (daily target × working days, minus approved leave/holiday
        // hours) must be met before submitting — re-checked here, not just previewed by the frontend.
        const weeklyExpected = expectedWeekHours(user, calendar, leaves, weekStart);
        const submittedManual = manual.filter((entry) => isEntryLocked(entry.status));
        const weeklyEntered = mixedActivities ? sum([...entries, ...submittedManual].map(entryTotal)) : sum(daily);
        if (weeklyEntered < weeklyExpected) {
          throw new HttpError(400, `You have logged ${weeklyEntered}h this week, below your expected ${weeklyExpected}h (adjusted for approved leave and holidays). Enter at least ${weeklyExpected}h before submitting.`);
        }
        if (settings.requireDescription) {
          const missing = editable.find((e) => entryTotal(e) > 0 && e.tasks.length === 0);
          if (missing) {
            throw new HttpError(400, `Add at least one task for ${names.get(missing.projectId) ?? 'a project'} before submitting.`, { [missing.projectId]: 'At least one task is required.' });
          }
        }
        for (const e of editable) e.status = 'pending';

        // Overtime policy: weekly maximum and (optionally) mandatory pre-approval.
        await assertOvertimePolicy(session, org, user.id, weekStart, entries.filter((e) => e.status !== 'draft'), calendar, policy, names, overtimeChoice);
      }

      // Persist the entries in display order. Hours, description and status come from this save;
      // review details (comment, original hours, reviewer) are carried over from the stored entry.
      const now = new Date();
      const toStore = entries.map((e) => {
        const prev = storedByProject.get(e.projectId);
        return defined({
          projectId: e.projectId,
          activityKind: prev?.activityKind,
          entryId: prev?.entryId,
          hours: e.hours,
          entryTypes: e.entryTypes,
          originalHours: prev?.originalHours?.length ? prev.originalHours : undefined,
          description: e.description,
          tasks: e.tasks,
          status: e.status,
          managerComment: prev?.managerComment ?? null,
          reviewedBy: prev?.reviewedBy ?? null,
          reviewedAt: prev?.reviewedAt ?? null,
          updatedAt: now,
        });
      });
      await TimesheetModel.updateOne({ _id: tsId }, { $set: { entries: [...toStore, ...manual], ...(submit ? { submittedAt: now } : {}) } }, { session, runValidators: true });

      if (submit) {
        await addEvents(session, [{
          timesheetId: tsId, actorId: user.id, action: wasSubmitted ? 'resubmitted' : 'submitted', projectId: null,
          comment: wasSubmitted ? 'Corrections made and timesheet resubmitted.' : 'Weekly timesheet submitted.',
        }]);
      } else {
        // Only the latest draft save is kept in the history.
        await TimesheetEvent.deleteMany({ timesheetId: tsId, action: 'saved' }).session(session);
        await addEvents(session, [{ timesheetId: tsId, actorId: user.id, action: 'saved', projectId: null, comment: 'Draft saved.' }]);
      }

      const saved = await loadOne(org, tsId, session);
      if (submit) await syncOvertime(session, org, saved, policy, overtimeChoice);
      return mixedActivities ? (await fetchTimesheets(org, { ids: [tsId] }, session, true))[0]! : saved;
    });

  try {
    return await run();
  } catch (err) {
    // Two first saves for the same week raced and the other one created the document: run again, now locking it.
    if (uniqueViolation(err) === 'timesheets_employee_week_key') return run();
    throw err;
  }
}

// ---------------------------------------------------------------- approvals

interface ReviewRef { timesheetId?: unknown; projectId?: unknown; entryId?: unknown }
interface ReviewTarget {
  timesheet: WorkActivityTimesheetLean;
  entry: WorkActivityEntryLean;
}

function entrySelector(entry: WorkActivityEntryLean) {
  return isProjectWorkEntry(entry) ? { 'entries.projectId': entry.projectId } : { 'entries.entryId': entry.entryId };
}

/** Resolve and authorize every target in the same transaction as the review. */
async function lockEntriesForReview(session: ClientSession, user: AuthUser, items: ReviewRef[]): Promise<ReviewTarget[]> {
  const seen = new Set<string>();
  const pairs = items.map((item) => {
    if (!item || !isUuid(item.timesheetId) || (item.projectId !== undefined ? !isUuid(item.projectId) || item.entryId !== undefined : !isUuid(item.entryId))) {
      throw new HttpError(404, 'Timesheet entry not found.');
    }
    if (item.entryId !== undefined && !activitiesEnabled()) throw new HttpError(403, 'Activity review is unavailable.');
    const key = `${item.timesheetId}|${item.projectId ?? item.entryId}`;
    if (seen.has(key)) throw new HttpError(400, 'Select each entry only once.');
    seen.add(key);
    return { timesheetId: item.timesheetId, projectId: item.projectId, entryId: item.entryId };
  });
  const organisationId = user.organisationId;
  const filter = { organisationId, _id: { $in: [...new Set(pairs.map((p) => p.timesheetId))] } };
  await TimesheetModel.updateMany(filter, { $inc: { __v: 1 } }, { session, timestamps: false });
  const sheets = new Map((await TimesheetModel.find(filter).session(session).lean<WorkActivityTimesheetLean[]>()).map((t) => [t._id, t]));
  const projectIds = pairs.flatMap((pair) => typeof pair.projectId === 'string' ? [pair.projectId] : []);
  const managers = new Map(
    (await Project.find({ organisationId, _id: { $in: projectIds } }).select('managerId').session(session).lean<Array<{ _id: string; managerId: string }>>()).map((p) => [p._id, p.managerId]),
  );
  const directReports = user.systemRole === 'manager' && pairs.some((p) => p.entryId !== undefined)
    ? await directReportIds(user, session) : new Set<string>();
  return pairs.map(({ timesheetId, projectId, entryId }) => {
    const timesheet = sheets.get(timesheetId);
    const entry = timesheet?.entries.find((e) => isProjectWorkEntry(e) ? e.projectId === projectId : e.entryId === entryId);
    if (!timesheet || !entry || (isProjectWorkEntry(entry) && !managers.has(entry.projectId))) throw new HttpError(404, 'Timesheet entry not found.');
    if (timesheet.employeeId === user.id) throw new HttpError(403, 'You cannot review your own timesheet entries.');
    if (user.systemRole !== 'admin') {
      const authorized = isProjectWorkEntry(entry) ? managers.get(entry.projectId) === user.id : directReports.has(timesheet.employeeId);
      if (!authorized) throw new HttpError(403, 'Only the assigned reviewer can review these hours.');
    }
    return { timesheet, entry };
  });
}

/**
 * Runs the employee-entry domain rules against an approver's corrected hours, inside the review
 * transaction. Explicit approver exceptions (everything else is enforced exactly as on submit):
 *  - the weekly minimum ("expected hours") is NOT enforced — a correction may legitimately lower an
 *    over-claimed week; to ask for more hours the approver returns the entry instead;
 *  - the employee's day types are fixed: Half Day hours cannot change and Leave / Holiday days stay at 0.
 */
async function assertApproverEditAllowed(
  session: ClientSession, org: string, timesheet: WorkActivityTimesheetLean, entry: EntryLean, hours: number[],
  settings: Awaited<ReturnType<typeof readSettings>>, policy: OvertimePolicy,
): Promise<void> {
  const weekStart = timesheet.weekStart;
  const weekEnd = addDays(weekStart, 6);
  const dates = weekDates(weekStart);
  const employee = (await loadEmployees(org, session)).get(timesheet.employeeId);
  if (!employee) throw new HttpError(404, 'Timesheet entry not found.');
  const calendar = (await loadCalendars(org, session)).get(employee.calendarId);
  const entryTypes = (entry.entryTypes?.length === 7 ? entry.entryTypes : Array(7).fill('regular')) as EntryType[];

  const fixedDay = entryTypes.findIndex((t, i) => (t === 'leave' || t === 'holiday') ? hours[i] !== 0 : t === 'half_day' && hours[i] !== entry.hours[i]);
  if (fixedDay >= 0) {
    throw new HttpError(400, `${dates[fixedDay]} is marked as ${entryTypes[fixedDay]!.replace('_', ' ')} by the employee, so its hours cannot be changed. Return the entry if the day type is wrong.`);
  }

  const allocations = allocationsForWeek(await loadAllocations(org, { from: weekStart, to: weekEnd, employeeIds: [employee.id] }, session), employee.id, weekStart);
  const names = await projectNames(org, session);
  const ruleContext: EntryRuleContext = {
    dates, allocations, projectNames: names, overtimeAccepted: await projectOvertimeAcceptance(org, session), allowWeekendEntry: settings.allowWeekendEntry,
  };
  const corrected: RuleEntry = { projectId: entry.projectId, hours, entryTypes };
  const violation = entryRuleViolation(corrected, ruleContext);
  if (violation) throw new HttpError(400, violation);

  const others = timesheet.entries.filter((e) => !(isProjectWorkEntry(e) && e.projectId === entry.projectId));
  const leaves = (await loadApprovedLeaves(org, weekStart, weekEnd, session)).filter((l) => l.employeeId === employee.id);
  const dailyViolation = dailyRuleViolation(dailyTotals([...others, corrected]), dates, leaves, leaveHours(employee, calendar, 'half'));
  if (dailyViolation) throw new HttpError(400, dailyViolation);

  const submittedProjects: RuleEntry[] = [
    ...others.filter((e): e is EntryLean => isProjectWorkEntry(e) && e.status !== 'draft')
      .map((e) => ({ projectId: e.projectId, hours: e.hours, entryTypes: (e.entryTypes?.length === 7 ? e.entryTypes : Array(7).fill('regular')) as EntryType[] })),
    corrected,
  ];
  await assertOvertimePolicy(session, org, employee.id, weekStart, submittedProjects, calendar, policy, names);
}

export const timesheetsRouter = Router();
timesheetsRouter.use(requireAuth);

timesheetsRouter.get('/me/activity-access', requireRole('associate'), (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ enabled: activitiesEnabled() });
});

/** GET /api/timesheets?employeeId=&weekStart= — scoped to what the user may see. */
timesheetsRouter.get('/', async (req, res) => {
  const user = currentUser(res);
  if (req.query.activities === '1') {
    if (!activitiesEnabled() || user.systemRole !== 'associate') throw new HttpError(403, 'Work activity access is unavailable.');
    const weekStart = req.query.weekStart;
    if (!isISODate(weekStart)) throw new HttpError(400, 'weekStart must be a date (YYYY-MM-DD).');
    res.json(await fetchTimesheets(user.organisationId, { employeeIds: [user.id], weekStart }, undefined, true));
    return;
  }
  const scope = await visibleEmployeeIds(user);
  const employeeId = str(req.query.employeeId);
  const weekStart = str(req.query.weekStart);
  if (employeeId && !canSee(scope, employeeId)) throw new HttpError(403, 'You do not have permission to view these timesheets.');
  if (weekStart && !isISODate(weekStart)) throw new HttpError(400, 'weekStart must be a date (YYYY-MM-DD).');
  const includeActivities = activitiesEnabled();
  const list = await fetchTimesheets(user.organisationId, {
    ...(employeeId ? { employeeIds: [employeeId] } : scope === 'all' ? {} : { employeeIds: [...scope] }),
    ...(weekStart ? { weekStart } : {}),
    includeActivities,
    ...(includeActivities && user.systemRole === 'manager' ? { activityEmployeeIds: await directReportIds(user) } : {}),
  });
  res.json(list);
});

// Only associates have a personal timesheet — admins and managers manage/monitor projects and review
// others' hours, but are never themselves assigned project work to log.
timesheetsRouter.put('/me/draft', requireRole('associate'), async (req, res) => {
  res.json(await saveOwnTimesheet(currentUser(res), req.body, false));
});

timesheetsRouter.post('/me/submit', requireRole('associate'), async (req, res) => {
  res.json(await saveOwnTimesheet(currentUser(res), req.body, true));
});

/** GET /api/timesheets/reminders?weekStart= — latest reminder per employee for that week, scoped to what the caller may see. */
timesheetsRouter.get('/reminders', async (req, res) => {
  const user = currentUser(res);
  const weekStartInput = str(req.query.weekStart);
  if (!isISODate(weekStartInput)) throw new HttpError(400, 'weekStart must be a date (YYYY-MM-DD).');
  const weekStart = startOfWeek(weekStartInput);
  const scope = await visibleEmployeeIds(user);
  const filter: Record<string, unknown> = { organisationId: user.organisationId, weekStart };
  if (scope !== 'all') filter.employeeId = { $in: [...scope] };
  const rows = await TimesheetReminderModel.find(filter)
    .sort({ sentAt: -1 })
    .lean<Array<{ employeeId: string; weekStart: string; sentAt: Date; sentBy: string }>>();
  const latest = new Map<string, { employeeId: string; weekStart: string; sentAt: string; sentBy: string }>();
  for (const r of rows) if (!latest.has(r.employeeId)) latest.set(r.employeeId, { employeeId: r.employeeId, weekStart: r.weekStart, sentAt: r.sentAt.toISOString(), sentBy: r.sentBy });
  res.json([...latest.values()]);
});

/** POST /api/timesheets/remind — admin/manager nudges an employee who has not yet submitted a given week. */
timesheetsRouter.post('/remind', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const employeeId = str(req.body?.employeeId);
  const weekStartInput = str(req.body?.weekStart);
  if (!isUuid(employeeId)) throw new HttpError(400, 'Select an employee.');
  if (!isISODate(weekStartInput)) throw new HttpError(400, 'Provide a valid week.');
  const weekStart = startOfWeek(weekStartInput);

  if (!canSee(await visibleEmployeeIds(user), employeeId)) throw new HttpError(403, 'You do not have permission to remind this employee.');
  const employee = await EmployeeModel.findOne({ organisationId: user.organisationId, _id: employeeId }).select('systemRole status').lean<{ systemRole: string; status: string }>();
  if (!employee) throw new HttpError(404, 'Employee not found.');
  if (employee.systemRole !== 'associate') throw new HttpError(400, 'Only associates submit personal timesheets.');
  if (employee.status !== 'active') throw new HttpError(400, 'This employee is inactive.');

  const existing = await TimesheetModel.findOne({ organisationId: user.organisationId, employeeId, weekStart })
    .select('entries')
    .lean<{ entries: Array<{ status: string }> }>();
  if (existing?.entries.some((e) => e.status !== 'draft')) throw new HttpError(409, 'This employee has already submitted this week’s timesheet.');

  const last = await TimesheetReminderModel.findOne({ organisationId: user.organisationId, employeeId, weekStart }).sort({ sentAt: -1 }).lean<{ sentAt: Date }>();
  if (last && Date.now() - last.sentAt.getTime() < 24 * 60 * 60 * 1000) {
    throw new HttpError(409, 'A reminder was already sent to this employee today.');
  }

  const doc = await TimesheetReminderModel.create({ organisationId: user.organisationId, employeeId, weekStart, sentBy: user.id });
  res.status(201).json({ employeeId: doc.employeeId, weekStart: doc.weekStart, sentAt: doc.sentAt.toISOString(), sentBy: doc.sentBy });
});

/** GET /api/timesheets/:id */
timesheetsRouter.get('/:id', async (req, res) => {
  const user = currentUser(res);
  const ts = await loadOne(user.organisationId, assertId(req.params.id, 'Timesheet'), undefined, activitiesEnabled() && user.systemRole !== 'manager');
  if (!canSee(await visibleEmployeeIds(user), ts.employeeId)) throw new HttpError(403, 'You do not have permission to view this timesheet.');
  res.json(ts);
});

/** POST /api/timesheets/:id/reopen — administrators return every entry for correction. */
timesheetsRouter.post('/:id/reopen', requireRole('admin'), async (req, res) => {
  const user = currentUser(res);
  const id = assertId(req.params.id, 'Timesheet');
  const reason = str(req.body?.reason);
  if (!reason) throw new HttpError(400, 'Reason is required.', { reason: 'Reason is required.' });
  if (reason.length > MAX_DESCRIPTION) throw new HttpError(400, 'The reason is too long.', { reason: `Use at most ${MAX_DESCRIPTION} characters.` });
  const ts = await withTransaction(async (session) => {
    const before = await lockDoc<WorkActivityTimesheetLean>(TimesheetModel, { organisationId: user.organisationId, _id: id }, session);
    if (!before) throw new HttpError(404, 'Timesheet not found.');
    if (!activitiesEnabled() && before.entries.some((entry) => !isProjectWorkEntry(entry))) throw new HttpError(403, 'Activity review is unavailable.');
    if (before.entries.every((e) => e.status === 'draft')) throw new HttpError(409, 'This timesheet has not been submitted.');
    const mixed = before.entries.some((entry) => !isProjectWorkEntry(entry));
    const row = mixed ? 'entries.$[submitted]' : 'entries.$[]';
    await TimesheetModel.updateOne(
      { _id: id },
      { $set: { [`${row}.status`]: 'returned', [`${row}.managerComment`]: reason, [`${row}.updatedAt`]: new Date() } },
      { session, ...(mixed ? { arrayFilters: [{ 'submitted.status': { $ne: 'draft' } }] } : {}) },
    );
    await addEvents(session, [{ timesheetId: id, actorId: user.id, action: 'reopened', projectId: null, comment: reason }]);
    return loadOne(user.organisationId, id, session, activitiesEnabled());
  });
  res.json(ts);
});

export const approvalsRouter = Router();
approvalsRouter.use(requireAuth, requireRole('admin', 'manager'));

/** GET /api/approvals?status=&projectId=&weekStart= — entries on projects the user approves. */
approvalsRouter.get('/', async (req, res) => {
  const user = currentUser(res);
  const org = user.organisationId;
  const status = str(req.query.status) || 'pending';
  const projectId = str(req.query.projectId);
  const weekStart = str(req.query.weekStart);
  if (!['all', 'pending', 'approved', 'rejected', 'returned'].includes(status)) throw new HttpError(400, 'Unknown status filter.');
  if (weekStart && !isISODate(weekStart)) throw new HttpError(400, 'weekStart must be a date (YYYY-MM-DD).');
  if (projectId && !isUuid(projectId)) return void res.json([]);
  const scope = user.systemRole === 'admin' ? null : [...(await managedProjectIds(user))];
  const reportingEmployees = activitiesEnabled() && scope && !projectId ? await directReportIds(user) : new Set<string>();

  // Timesheets holding at least one matching entry; the entries themselves are filtered below.
  const entryMatch: Record<string, unknown> = { status: status === 'all' ? { $ne: 'draft' } : status };
  if (scope || projectId) entryMatch.projectId = { ...(scope ? { $in: scope } : {}), ...(projectId ? { $eq: projectId } : {}) };
  const includeActivities = activitiesEnabled();
  const assignments: Record<string, unknown>[] = [{ entries: { $elemMatch: entryMatch } }];
  if (includeActivities && !projectId) {
    assignments.push({
      ...(scope ? { employeeId: { $in: [...reportingEmployees] } } : {}),
      entries: { $elemMatch: { activityKind: { $in: ['training', 'event'] }, status: entryMatch.status } },
    });
  }
  const ids = (await TimesheetModel.distinct('_id', { organisationId: org, ...(weekStart ? { weekStart } : {}), $or: assignments })) as string[];
  const timesheets = ids.length ? await fetchTimesheets(org, { ids, includeActivities }) : [];
  if (!timesheets.length) return void res.json([]);

  const weeks = timesheets.map((t) => t.weekStart).sort();
  const from = weeks[0]!;
  const to = addDays(weeks[weeks.length - 1]!, 6);
  const [employees, calendars, allocations, leaves, projects] = await Promise.all([
    loadEmployees(org),
    loadCalendars(org),
    loadAllocations(org, { from, to }),
    loadApprovedLeaves(org, from, to),
    Project.find({ organisationId: org }).select('name color').lean<Array<{ _id: string; name: string; color: string }>>(),
  ]);
  const projectById = new Map(projects.map((p) => [p._id, { id: p._id, name: p.name, color: p.color }]));
  const allowed = scope ? new Set(scope) : null;

  const items = [];
  for (const ts of timesheets) {
    const emp = employees.get(ts.employeeId);
    if (!emp || emp.id === user.id) continue;
    const allocs = allocationsForWeek(allocations, emp.id, ts.weekStart);
    const projectHours = sum(ts.entries.filter((entry) => entry.status !== 'draft').map(entryTotal));
    const submittedActivities = (ts.activities ?? []).filter((entry) => entry.status !== 'draft');
    const categoryHours = {
      project: projectHours,
      training: sum(submittedActivities.filter((entry) => entry.activityKind === 'training').map(entryTotal)),
      event: sum(submittedActivities.filter((entry) => entry.activityKind === 'event').map(entryTotal)),
    };
    const allSubmitted = [...ts.entries.filter((entry) => entry.status !== 'draft'), ...submittedActivities];
    const statusList = allSubmitted.map((entry) => entry.status);
    const weekStatus = statusList.includes('returned') ? 'returned' : statusList.includes('rejected') ? 'rejected'
      : statusList.every((value) => value === 'approved') ? 'approved' : statusList.includes('approved') ? 'partially_approved' : 'submitted';
    const timesheetTotal = includeActivities ? sum(Object.values(categoryHours)) : sum(ts.entries.map(entryTotal));
    const expectedHours = expectedWeekHours(emp, calendars.get(emp.calendarId), leaves, ts.weekStart);
    const employee = { id: emp.id, name: emp.name, designation: emp.designation, weeklyCapacity: emp.weeklyCapacity, calendarId: emp.calendarId };
    const common = { timesheetId: ts.id, weekStart: ts.weekStart, employee, categoryHours, weekStatus, timesheetTotal, expectedHours, weekAllocatedHours: sum(allocs.map((a) => a.weeklyHours)), weekAllocationCount: allocs.length };
    for (const entry of ts.entries) {
      if (entry.status === 'draft') continue;
      if (allowed && !allowed.has(entry.projectId)) continue;
      if (projectId && entry.projectId !== projectId) continue;
      if (status !== 'all' && entry.status !== status) continue;
      const project = projectById.get(entry.projectId);
      if (!project) continue;
      items.push({
        id: `${ts.id}|${entry.projectId}`,
        ...common, project, entry,
        total: entryTotal(entry),
        allocation: allocs.find((a) => a.projectId === entry.projectId) ?? null,
        history: ts.history.filter((h) => !h.entryId && (!h.projectId || h.projectId === entry.projectId)),
      });
    }
    if (!projectId && emp.id !== user.id && (user.systemRole === 'admin' || reportingEmployees.has(emp.id))) {
      for (const entry of submittedActivities) {
        if (status !== 'all' && entry.status !== status) continue;
        items.push({
          ...common, id: `${ts.id}|${entry.entryId}`, activity: entry,
          total: entryTotal(entry),
          history: ts.history.filter((h) => h.entryId === entry.entryId || (!h.entryId && !h.projectId)),
        });
      }
    }
  }
  items.sort((a, b) => b.weekStart.localeCompare(a.weekStart) || a.employee.name.localeCompare(b.employee.name));
  res.json(items);
});

/** POST /api/approvals/review — approve / reject / return entries (all-or-nothing). */
approvalsRouter.post('/review', async (req, res) => {
  const user = currentUser(res);
  const action = str(req.body?.action);
  const items = req.body?.items as ReviewRef[] | undefined;
  const comment = str(req.body?.comment) || null;
  if (!['approved', 'rejected', 'returned'].includes(action)) throw new HttpError(400, 'Unknown review action.');
  if (!Array.isArray(items) || !items.length) throw new HttpError(400, 'Select at least one entry.');
  if (items.length > 500) throw new HttpError(400, 'Review at most 500 entries at a time.');
  if (action !== 'approved' && !comment) throw new HttpError(400, 'A comment is required.', { comment: 'A comment is required.' });
  if (comment && comment.length > MAX_DESCRIPTION) throw new HttpError(400, 'The comment is too long.', { comment: `Use at most ${MAX_DESCRIPTION} characters.` });

  const updated = await withTransaction(async (session) => {
    // Validate everything first so the batch is all-or-nothing.
    const targets = await lockEntriesForReview(session, user, items);
    if (targets.some((t) => t.entry.status !== 'pending')) throw new HttpError(409, 'One or more entries are no longer pending. Refresh and try again.');

    const now = new Date();
    await TimesheetModel.bulkWrite(
      targets.map(({ timesheet, entry }) => ({
        updateOne: {
          filter: { _id: timesheet._id, ...entrySelector(entry) },
          update: {
            $set: {
              'entries.$.status': action,
              'entries.$.reviewedBy': user.id,
              'entries.$.reviewedAt': now,
              'entries.$.updatedAt': now,
              ...(comment ? { 'entries.$.managerComment': comment } : {}),
            },
          },
        },
      })),
      { session, ordered: true },
    );
    await addEvents(session, targets.map(({ timesheet, entry }) => ({
      timesheetId: timesheet._id, actorId: user.id, action: action as 'approved' | 'rejected' | 'returned', comment,
      ...(isProjectWorkEntry(entry) ? { projectId: entry.projectId } : { projectId: null, entryId: entry.entryId, activityKind: entry.activityKind, activityName: entry.name }),
    })));
    const rejectedProjects = targets.flatMap(({ timesheet, entry }) => isProjectWorkEntry(entry) ? [{ timesheetId: timesheet._id, projectId: entry.projectId }] : []);
    if (action === 'rejected' && rejectedProjects.length) {
      await OvertimeRequestModel.updateMany(
        { status: 'pending', $or: rejectedProjects },
        { $set: { status: 'rejected', reviewerId: user.id, reviewerComment: 'Underlying timesheet hours were rejected.', reviewedAt: now } },
        { session },
      );
    }
    return items.length;
  });
  res.json({ updated });
});

/** POST /api/approvals/modify — the approver corrects pending hours, with a mandatory reason. */
approvalsRouter.post('/modify', async (req, res) => {
  const user = currentUser(res);
  const org = user.organisationId;
  const reason = str(req.body?.reason);
  if (!reason) throw new HttpError(400, 'A reason is required to modify hours.', { reason: 'A reason is required to modify hours.' });
  // Stored as the entry's manager comment, so it gets the same limit as a review comment.
  if (reason.length > MAX_DESCRIPTION) throw new HttpError(400, 'The reason is too long.', { reason: `Use at most ${MAX_DESCRIPTION} characters.` });
  const [settings, policy] = await Promise.all([readSettings(org), readPolicy(org)]);
  const hours = validateHours(req.body?.hours, settings.hourIncrement);
  const ts = await withTransaction(async (session) => {
    const [target] = await lockEntriesForReview(session, user, [{ timesheetId: req.body?.timesheetId, projectId: req.body?.projectId }]);
    const { timesheet, entry } = target!;
    if (!isProjectWorkEntry(entry)) throw new HttpError(400, 'Only project hours can be modified by a reviewer.');
    if (entry.status !== 'pending') throw new HttpError(409, 'Only pending entries can be modified.');
    const mixed = timesheet.entries.filter((e) => !isProjectWorkEntry(e));
    if (mixed.length && !activitiesEnabled()) throw new HttpError(403, 'Activity review is unavailable.');
    await assertApproverEditAllowed(session, org, timesheet, entry, hours, settings, policy);
    await TimesheetModel.updateOne(
      { _id: timesheet._id, 'entries.projectId': entry.projectId },
      {
        $set: {
          // The employee's own hours are kept the first time an approver changes them.
          'entries.$.originalHours': entry.originalHours?.length ? entry.originalHours : entry.hours,
          'entries.$.hours': hours,
          'entries.$.managerComment': reason,
          'entries.$.updatedAt': new Date(),
        },
      },
      { session },
    );
    await addEvents(session, [{ timesheetId: timesheet._id, actorId: user.id, action: 'modified', projectId: entry.projectId, comment: reason }]);
    const saved = await loadOne(org, timesheet._id, session, activitiesEnabled());
    await syncOvertime(session, org, saved, policy);
    return saved;
  });
  res.json(ts);
});
