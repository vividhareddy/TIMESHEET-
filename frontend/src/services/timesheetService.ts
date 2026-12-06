import type { ManualActivityEntry, Timesheet, TimesheetEntry } from '@/types';
import type { RemindSubmissionRequest, SaveTimesheetRequest, SubmissionReminder, TimesheetQuery } from '@/types/api';
import { apiClient, unwrap } from './api';

export type { ManualActivityEntry, ManualActivityKind, TrainingSource } from '@/types';
export type ActivityTimesheet = Omit<Timesheet, 'entries'> & {
  entries: ((TimesheetEntry & { activityKind: 'project'; entryId: string }) | ManualActivityEntry)[];
};
export type ActivityTimesheetRequest = Omit<SaveTimesheetRequest, 'entries'> & {
  activities: true;
  entries: (TimesheetEntry | ManualActivityEntry)[];
  removedEntryIds: string[];
};

export const timesheetService = {
  activityAccess: () => unwrap(apiClient.get<{ enabled: boolean }>('/timesheets/me/activity-access')),
  activityList: (weekStart: string) => unwrap(apiClient.get<ActivityTimesheet[]>('/timesheets', { params: { weekStart, activities: '1' } })),
  saveActivities: ({ entries, ...body }: ActivityTimesheetRequest, submit: boolean) => {
    const payload = {
      ...body,
      entries: entries.map((entry) => {
        const { hours, entryTypes } = entry;
        if (entry.projectId !== undefined) return { projectId: entry.projectId, hours, entryTypes, tasks: entry.tasks };
        const { activityKind, entryId, name, description, trainingSource } = entry;
        return { activityKind, entryId, name, description, trainingSource, hours, entryTypes };
      }),
    };
    return submit
      ? unwrap(apiClient.post<ActivityTimesheet>('/timesheets/me/submit', payload))
      : unwrap(apiClient.put<ActivityTimesheet>('/timesheets/me/draft', payload));
  },
  /** GET /timesheets — own timesheets for associates; scoped by role for managers/admins. */
  list: (params?: TimesheetQuery) => unwrap(apiClient.get<Timesheet[]>('/timesheets', { params })),
  /** GET /timesheets/:id */
  get: (id: string) => unwrap(apiClient.get<Timesheet>(`/timesheets/${id}`)),
  /** PUT /timesheets/me/draft — save the signed-in employee's week as a draft. */
  saveDraft: (body: SaveTimesheetRequest) => unwrap(apiClient.put<Timesheet>('/timesheets/me/draft', body)),
  /** POST /timesheets/me/submit — submit (or resubmit) the week; editable entries become pending. */
  submit: (body: SaveTimesheetRequest) => unwrap(apiClient.post<Timesheet>('/timesheets/me/submit', body)),
  /** GET /timesheets/reminders?weekStart= — latest reminder sent per employee for that week (admin/manager). */
  reminders: (weekStart: string) => unwrap(apiClient.get<SubmissionReminder[]>('/timesheets/reminders', { params: { weekStart } })),
  /** POST /timesheets/remind — nudge an employee who has not yet submitted a given week (admin/manager). */
  remind: (body: RemindSubmissionRequest) => unwrap(apiClient.post<SubmissionReminder>('/timesheets/remind', body)),
};
