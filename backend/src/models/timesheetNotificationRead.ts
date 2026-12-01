import { Schema, model } from 'mongoose';
import { js, jsonSchema } from './common.js';

// The review event ID is also the receipt ID. Each event has exactly one recipient.
const schema = new Schema({
  _id: { type: String, required: true },
  organisationId: { type: String, required: true },
  employeeId: { type: String, required: true },
  read: { type: Boolean, required: true },
}, { collection: 'timesheet_notification_reads' });
schema.index({ organisationId: 1, employeeId: 1 });

export const TimesheetNotificationRead = model('TimesheetNotificationRead', schema);
export const timesheetNotificationReadValidator = jsonSchema(['organisationId', 'employeeId', 'read'], {
  organisationId: js.string,
  employeeId: js.string,
  read: js.bool,
});
