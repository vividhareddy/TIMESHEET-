/** Weekly timesheets with embedded work activities, and their audit trail. */
import { Schema, model, type InferSchemaType } from 'mongoose';
import { js, jsonSchema, mondayDate, uuidId } from './common.js';

export const ENTRY_STATUSES = ['draft', 'pending', 'approved', 'rejected', 'returned'] as const;
export const EVENT_ACTIONS = ['saved', 'submitted', 'resubmitted', 'approved', 'rejected', 'returned', 'modified', 'reopened'] as const;
export const ACTIVITY_KINDS = ['project', 'training', 'event'] as const;
export const TRAINING_SOURCES = ['company_lms', 'other_required'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
export type TrainingSource = (typeof TRAINING_SOURCES)[number];

const ENTRY_ID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const ENTRY_ID = new RegExp(ENTRY_ID_PATTERN);
const NAME_MAX = 200;
const DESCRIPTION_MAX = 2000;

/** Legacy project rows use their existing project ID as the stable identity within the week. */
export function timesheetEntryId(entry: { entryId?: string | null; projectId?: string | null }): string | undefined {
  return entry.entryId ?? entry.projectId ?? undefined;
}

/** Per-day label on a timesheet entry — independent of the approval `status` above. */
export const ENTRY_TYPES = ['regular', 'half_day', 'overtime', 'leave', 'holiday'] as const;

/** Status of one task within an entry — the sole source of project/day progress reporting. */
export const TASK_STATUSES = ['not_started', 'in_progress', 'completed', 'blocked'] as const;

const sevenDays = (allowNull: boolean) => ({
  validator: (hours: number[] | null | undefined) =>
    hours == null || hours.length === 0 ? allowNull : hours.length === 7 && hours.every((h) => typeof h === 'number' && h >= 0 && h <= 24),
  message: '{PATH} must hold 7 daily values between 0 and 24 (Monday–Sunday).',
});

const sevenEntryTypes = {
  validator: (types: string[] | null | undefined) => types == null || types.length === 0 || (types.length === 7 && types.every((t) => (ENTRY_TYPES as readonly string[]).includes(t))),
  message: '{PATH} must hold 7 daily entry types (Monday–Sunday).',
};

/**
 * One task/activity an employee logs against a project on one specific day (0 = Monday .. 6 = Sunday).
 * A project/day's hours are the sum of that day's tasks — the sole source of progress reporting,
 * replacing a standalone "Work Progress" feature (see routes/workProgress.ts).
 */
const taskSchema = new Schema(
  {
    id: { type: String, required: true },
    day: { type: Number, required: true, min: 0, max: 6 },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    description: { type: String, default: '', trim: true, maxlength: 2000 },
    hoursSpent: { type: Number, required: true, min: 0.01, max: 24 },
    status: { type: String, required: true, enum: TASK_STATUSES, default: 'not_started' },
    blockers: { type: String, default: '', maxlength: 2000 },
  },
  { _id: false },
);

/**
 * One row per activity on a weekly timesheet; hours[0..6] = Monday..Sunday.
 * A project may occur once per week. Manual activities each have their own stable ID.
 */
const entrySchema = new Schema(
  {
    activityKind: { type: String, enum: ACTIVITY_KINDS },
    entryId: { type: String, match: ENTRY_ID },
    projectId: { type: String, ref: 'Project' },
    name: { type: String, trim: true, maxlength: NAME_MAX },
    trainingSource: { type: String, enum: TRAINING_SOURCES },
    lmsCourseId: { type: String, trim: true, maxlength: NAME_MAX },
    hours: { type: [Number], required: true, validate: sevenDays(false) },
    /** Per-day label (regular/half_day/overtime/leave); defaults to 'regular' for every day. */
    entryTypes: { type: [String], default: () => Array(7).fill('regular'), validate: sevenEntryTypes },
    /** The employee's hours before an approver modified them; unset when never modified. */
    originalHours: { type: [Number], default: undefined, validate: sevenDays(true) },
    /** Manual activity description, or historical text on a project entry. */
    description: { type: String, default: '' },
    tasks: { type: [taskSchema], default: () => [] },
    status: { type: String, required: true, enum: ENTRY_STATUSES, default: 'draft' },
    managerComment: { type: String, default: null },
    reviewedBy: { type: String, default: null, ref: 'Employee' },
    reviewedAt: { type: Date, default: null },
    updatedAt: { type: Date, required: true, default: () => new Date() },
  },
  { _id: false },
);

function validActivities(entries: Array<InferSchemaType<typeof entrySchema>>): boolean {
  const ids = new Set<string>();
  const projects = new Set<string>();
  for (const entry of entries) {
    const id = timesheetEntryId(entry);
    if (!id || ids.has(id)) return false;
    ids.add(id);
    if (entry.activityKind === undefined || entry.activityKind === 'project') {
      if (!entry.projectId || projects.has(entry.projectId)) return false;
      if (entry.activityKind === 'project' && !entry.entryId) return false;
      if (entry.name !== undefined || entry.trainingSource !== undefined || entry.lmsCourseId !== undefined) return false;
      projects.add(entry.projectId);
      continue;
    }
    if (entry.projectId !== undefined || !entry.entryId || !entry.name?.trim() || !entry.description?.trim() ||
        entry.description.length > DESCRIPTION_MAX || !Array.isArray(entry.tasks) || entry.tasks.length > 0) return false;
    if (entry.activityKind === 'event') {
      if (entry.trainingSource !== undefined || entry.lmsCourseId !== undefined) return false;
    } else if (entry.activityKind === 'training') {
      if (!entry.trainingSource || (entry.lmsCourseId !== undefined &&
          (entry.trainingSource !== 'company_lms' || !entry.lmsCourseId?.trim()))) return false;
    } else {
      return false;
    }
  }
  return true;
}

/** One weekly timesheet per employee per week (weeks start on Monday). */
const timesheetSchema = new Schema(
  {
    _id: uuidId,
    organisationId: { type: String, required: true, ref: 'Organisation' },
    employeeId: { type: String, required: true, ref: 'Employee' },
    weekStart: mondayDate,
    submittedAt: { type: Date, default: null },
    entries: {
      type: [entrySchema],
      default: () => [],
      validate: {
        validator: validActivities,
        message: 'Activities must match their category and have unique entry IDs and project IDs within the week.',
      },
    },
  },
  { collection: 'timesheets', timestamps: true },
);
timesheetSchema.index({ employeeId: 1, weekStart: 1 }, { name: 'timesheets_employee_week_key', unique: true });
timesheetSchema.index({ organisationId: 1, weekStart: -1 }, { name: 'timesheets_week_idx' });
timesheetSchema.index({ 'entries.projectId': 1, 'entries.status': 1 }, { name: 'timesheet_entries_project_idx' });
timesheetSchema.index({ organisationId: 1, 'entries.status': 1 }, { name: 'timesheet_entries_status_idx' });

export type TimesheetEntryDoc = InferSchemaType<typeof entrySchema>;
export type TimesheetDoc = InferSchemaType<typeof timesheetSchema>;
export const TimesheetModel = model('Timesheet', timesheetSchema);

const hoursArray = { bsonType: 'array', minItems: 7, maxItems: 7, items: { bsonType: 'number', minimum: 0, maximum: 24 } };
const manualProperties = {
  name: { ...js.string, maxLength: NAME_MAX, pattern: '\\S' },
  description: { ...js.string, maxLength: DESCRIPTION_MAX, pattern: '\\S' },
  tasks: { bsonType: 'array', maxItems: 0 },
};
const projectMetadataAbsent = { not: { anyOf: ['name', 'trainingSource', 'lmsCourseId'].map((key) => ({ required: [key] })) } };
export const timesheetValidator = jsonSchema(['organisationId', 'employeeId', 'weekStart', 'entries'], {
  organisationId: js.string,
  employeeId: js.string,
  weekStart: js.isoDate,
  submittedAt: js.nullableDate,
  entries: {
    bsonType: 'array',
    items: {
      bsonType: 'object',
      required: ['hours', 'status'],
      properties: {
        activityKind: js.enum(ACTIVITY_KINDS),
        entryId: { ...js.string, pattern: ENTRY_ID_PATTERN },
        projectId: js.string,
        name: js.string,
        trainingSource: js.enum(TRAINING_SOURCES),
        lmsCourseId: { ...js.string, maxLength: NAME_MAX, pattern: '\\S' },
        hours: hoursArray,
        entryTypes: { bsonType: 'array', minItems: 7, maxItems: 7, items: js.enum(ENTRY_TYPES) },
        originalHours: hoursArray,
        description: js.string,
        tasks: {
          bsonType: 'array',
          items: {
            bsonType: 'object',
            required: ['id', 'day', 'title', 'hoursSpent', 'status'],
            properties: {
              id: js.string,
              day: js.number(0, 6),
              title: { bsonType: 'string', minLength: 1, maxLength: 200 },
              description: { bsonType: 'string', maxLength: 2000 },
              hoursSpent: js.number(0.01, 24),
              status: js.enum(TASK_STATUSES),
              blockers: { bsonType: 'string', maxLength: 2000 },
            },
          },
        },
        status: js.enum(ENTRY_STATUSES),
        managerComment: js.nullableString,
        reviewedBy: js.nullableString,
        reviewedAt: js.nullableDate,
        updatedAt: js.date,
      },
      oneOf: [
        { required: ['projectId'], allOf: [{ not: { required: ['activityKind'] } }, projectMetadataAbsent] },
        { required: ['activityKind', 'entryId', 'projectId'], properties: { activityKind: js.enum(['project']) }, ...projectMetadataAbsent },
        {
          required: ['activityKind', 'entryId', 'name', 'description', 'trainingSource'],
          properties: { ...manualProperties, activityKind: js.enum(['training']) },
          not: { required: ['projectId'] },
          anyOf: [
            { properties: { trainingSource: js.enum(['company_lms']) } },
            { not: { required: ['lmsCourseId'] } },
          ],
        },
        {
          required: ['activityKind', 'entryId', 'name', 'description'],
          properties: { ...manualProperties, activityKind: js.enum(['event']) },
          not: { anyOf: ['projectId', 'trainingSource', 'lmsCourseId'].map((key) => ({ required: [key] })) },
        },
      ],
    },
  },
});

/** Audit trail: saves, submissions, approvals, rejections, returns, modifications and reopenings. */
const timesheetEventSchema = new Schema(
  {
    _id: uuidId,
    timesheetId: { type: String, required: true, ref: 'Timesheet' },
    at: { type: Date, required: true, default: () => new Date() },
    actorId: { type: String, required: true, ref: 'Employee' },
    action: { type: String, required: true, enum: EVENT_ACTIONS },
    /** Set for per-project actions (approve / reject / return / modify); null for whole-timesheet actions. */
    projectId: { type: String, default: null, ref: 'Project' },
    entryId: { type: String, match: ENTRY_ID },
    activityKind: { type: String, enum: ACTIVITY_KINDS },
    activityName: { type: String, trim: true, maxlength: NAME_MAX },
    comment: { type: String, default: null },
  },
  { collection: 'timesheet_events' },
);
timesheetEventSchema.index({ timesheetId: 1, at: 1 }, { name: 'timesheet_events_timesheet_idx' });

export type TimesheetEventDoc = InferSchemaType<typeof timesheetEventSchema>;
export const TimesheetEvent = model('TimesheetEvent', timesheetEventSchema);
export const timesheetEventValidator = jsonSchema(['timesheetId', 'at', 'actorId', 'action'], {
  timesheetId: js.string,
  at: js.date,
  actorId: js.string,
  action: js.enum(EVENT_ACTIONS),
  projectId: js.nullableString,
  entryId: { ...js.string, pattern: ENTRY_ID_PATTERN },
  activityKind: js.enum(ACTIVITY_KINDS),
  activityName: { ...js.string, maxLength: NAME_MAX },
  comment: js.nullableString,
});
