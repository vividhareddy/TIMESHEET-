/** A nudge an admin/manager sent an employee to submit a still-outstanding weekly timesheet. */
import { Schema, model, type InferSchemaType } from 'mongoose';
import { js, jsonSchema, mondayDate, uuidId } from './common.js';

const timesheetReminderSchema = new Schema(
  {
    _id: uuidId,
    organisationId: { type: String, required: true, ref: 'Organisation' },
    employeeId: { type: String, required: true, ref: 'Employee' },
    weekStart: mondayDate,
    sentBy: { type: String, required: true, ref: 'Employee' },
    sentAt: { type: Date, required: true, default: () => new Date() },
  },
  { collection: 'timesheet_reminders' },
);
timesheetReminderSchema.index({ organisationId: 1, employeeId: 1, weekStart: 1, sentAt: -1 }, { name: 'timesheet_reminders_employee_week_idx' });

export type TimesheetReminderDoc = InferSchemaType<typeof timesheetReminderSchema>;
export const TimesheetReminderModel = model('TimesheetReminder', timesheetReminderSchema);
export const timesheetReminderValidator = jsonSchema(['organisationId', 'employeeId', 'weekStart', 'sentBy', 'sentAt'], {
  organisationId: js.string,
  employeeId: js.string,
  weekStart: js.isoDate,
  sentBy: js.string,
  sentAt: js.date,
});
