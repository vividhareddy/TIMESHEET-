import type {
  Allocation,
  AppSettings,
  Department,
  Employee,
  LeaveBalance,
  LeaveBalanceTransaction,
  LeaveRequest,
  LeaveType,
  OvertimePolicy,
  OvertimeRequest,
  Project,
  Timesheet,
  WorkCalendar,
  WorkLocation,
} from '@/types';
import type { SubmissionReminder } from '@/types/api';

/** A sent reminder, as stored by the mock (the real API keys this by its own document id internally). */
export interface MockReminder extends SubmissionReminder {
  id: string;
}

/** Shape of the mock database (mirrors the PostgreSQL tables the backend will own). */
export interface MockDatabase {
  version: 2;
  /** employeeId → password (mock only; the real API stores salted hashes). */
  credentials: Record<string, string>;
  employees: Employee[];
  projects: Project[];
  allocations: Allocation[];
  calendars: WorkCalendar[];
  timesheets: Timesheet[];
  timesheetReminders: MockReminder[];
  reviewNotificationReads?: Record<string, boolean>;
  leaves: LeaveRequest[];
  leaveTypes: LeaveType[];
  leaveBalances: LeaveBalance[];
  leaveBalanceTransactions: LeaveBalanceTransaction[];
  overtime: OvertimeRequest[];
  departments: Department[];
  workLocations: WorkLocation[];
  settings: AppSettings;
  policy: OvertimePolicy;
}
