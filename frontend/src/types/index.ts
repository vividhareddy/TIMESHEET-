// ---------------------------------------------------------------------------
// Domain types for the Project Timesheet & Resource Management System.
// These mirror the shape the future Node.js/Express/PostgreSQL API will return.
// ---------------------------------------------------------------------------

export type Role = 'admin' | 'manager' | 'associate';

export type ISODate = string; // yyyy-mm-dd

export type CountryCode = 'US' | 'IN';

export type EmployeeStatus = 'active' | 'inactive';

export interface Employee {
  id: string;
  employeeCode: string;
  name: string;
  email: string;
  phone: string;
  department: string;
  designation: string;
  workLocation: string;
  country: CountryCode;
  calendarId: string;
  managerId: string | null;
  systemRole: Role;
  status: EmployeeStatus;
  /** Weekly working-hour target for this employee. */
  weeklyCapacity: number;
  joinDate: ISODate;
}

export type ProjectStatus = 'active' | 'on_hold' | 'completed' | 'inactive';

export interface Project {
  id: string;
  code: string;
  name: string;
  client: string;
  description: string;
  managerId: string;
  startDate: ISODate;
  endDate: ISODate;
  status: ProjectStatus;
  billable: boolean;
  /** Whether this project accepts overtime at all — independent of the organisation's overtime policy. */
  overtimeAccepted: boolean;
  color: string;
  /** When the project was created (set by the server). */
  createdAt?: string;
}

export interface Allocation {
  id: string;
  employeeId: string;
  projectId: string;
  projectRole: string;
  weeklyHours: number;
  startDate: ISODate;
  endDate: ISODate;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------- Timesheets

export type EntryStatus = 'draft' | 'pending' | 'approved' | 'rejected' | 'returned';

/** Per-day label (Monday..Sunday), independent of the approval `status` below. */
export type EntryType = 'regular' | 'half_day' | 'overtime' | 'leave' | 'holiday';

export type TimesheetStatus =
  | 'not_started'
  | 'draft'
  | 'submitted'
  | 'partially_approved'
  | 'approved'
  | 'returned'
  | 'rejected';

/** One task/activity logged against a project on one specific day (0 = Monday .. 6 = Sunday). Tasks are
 * the sole source of a day's hours and of progress reporting — there is no separate description field. */
export interface TimesheetTask {
  id: string;
  day: number;
  title: string;
  description: string;
  hoursSpent: number;
  status: WorkStatus;
  blockers: string;
}

export interface TimesheetEntry {
  projectId: string;
  /** Hours for Monday..Sunday (index 0 = Monday); derived as the sum of that day's tasks. */
  hours: number[];
  /** Per-day label (regular/half_day/overtime/leave), Monday..Sunday. */
  entryTypes: EntryType[];
  /** Deprecated: superseded by `tasks`. */
  description: string;
  tasks: TimesheetTask[];
  status: EntryStatus;
  managerComment?: string;
  /** Hours as submitted by the employee, kept when a manager modifies them. */
  originalHours?: number[];
  reviewedBy?: string;
  reviewedAt?: string;
}

export type HistoryAction =
  | 'saved'
  | 'submitted'
  | 'resubmitted'
  | 'approved'
  | 'rejected'
  | 'returned'
  | 'modified'
  | 'reopened';

export type ManualActivityKind = 'training' | 'event';
export type TrainingSource = 'company_lms' | 'other_required';
export type ManualActivityEntry = Omit<TimesheetEntry, 'projectId'> & { entryId: string; name: string; projectId?: never } & (
  | { activityKind: 'training'; trainingSource: TrainingSource }
  | { activityKind: 'event'; trainingSource?: never }
);

export interface ApprovalEvent {
  id: string;
  at: string; // ISO datetime
  actorId: string;
  action: HistoryAction;
  projectId?: string;
  entryId?: string;
  activityKind?: ManualActivityKind;
  activityName?: string;
  comment?: string;
}

export interface Timesheet {
  id: string;
  employeeId: string;
  weekStart: ISODate; // Monday
  entries: TimesheetEntry[];
  activities?: ManualActivityEntry[];
  submittedAt?: string;
  updatedAt: string;
  history: ApprovalEvent[];
}

// ------------------------------------------------------------------ Calendars

export type HolidayType = 'public' | 'state' | 'company';

export interface Holiday {
  id: string;
  date: ISODate;
  name: string;
  type: HolidayType;
  /** When true, employees may choose whether to take this holiday (e.g. a floater). */
  isOptional: boolean;
  /** Soft-deactivated holidays are kept for history but no longer apply to anyone's hours. */
  isActive: boolean;
  description: string;
  createdBy: string | null;
  updatedBy: string | null;
}

export interface WorkCalendar {
  id: string;
  name: string;
  country: CountryCode;
  timezone: string;
  /** 0 = Sunday ... 6 = Saturday */
  workingDays: number[];
  hoursPerDay: number;
  holidays: Holiday[];
}

// ---------------------------------------------------------------------- Leave

export type LeaveDuration = 'full' | 'half';
export type HalfSession = 'morning' | 'afternoon';
export type RequestStatus = 'pending' | 'approved' | 'rejected';
/** Leave-specific: a request can also be cancelled (withdrawn by the employee, or reversed after approval). */
export type LeaveStatus = RequestStatus | 'cancelled';

export interface LeaveRequest {
  id: string;
  employeeId: string;
  /** Absent for a request made before leave types existed. */
  leaveTypeId?: string;
  /** Shared by every day of one Apply Leave submission (including single-day ones). */
  groupId?: string;
  date: ISODate;
  duration: LeaveDuration;
  halfSession?: HalfSession;
  /** Calculated from the employee's calendar — never entered manually. Drives timesheet expected hours. */
  hours: number;
  /** 1 (full day) or 0.5 (half day). Drives the leave balance, independent of `hours`. */
  days: number;
  reason: string;
  status: LeaveStatus;
  appliedOn: string;
  reviewerId?: string;
  reviewerComment?: string;
}

// ------------------------------------------------------- Leave management

export interface LeaveType {
  id: string;
  name: string;
  code: string;
  description: string;
  annualEntitlement: number;
  allowHalfDay: boolean;
  requireDocument: boolean;
  allowNegativeBalance: boolean;
  allowCarryForward: boolean;
  maxCarryForward: number;
  isActive: boolean;
  createdBy?: string;
  updatedBy?: string;
}

export interface LeaveBalance {
  id: string;
  employeeId: string;
  leaveTypeId: string;
  year: number;
  entitlement: number;
  carriedForward: number;
  used: number;
  pending: number;
  adjusted: number;
  /** entitlement + carriedForward + adjusted - used - pending. Always derived server-side, never stored. */
  available: number;
}

export type LeaveBalanceTransactionType = 'credit' | 'debit' | 'pending_hold' | 'pending_release' | 'adjustment' | 'carry_forward' | 'reversal';

export interface LeaveBalanceTransaction {
  id: string;
  employeeId: string;
  leaveTypeId: string;
  year: number;
  type: LeaveBalanceTransactionType;
  amount: number;
  previousBalance: number;
  newBalance: number;
  reason: string;
  performedBy?: string;
  leaveRequestGroupId?: string;
  createdAt: string;
}

// ------------------------------------------------------------------- Overtime

export type OvertimeSource = 'timesheet' | 'pre_approval';

export interface OvertimeRequest {
  id: string;
  employeeId: string;
  projectId: string;
  weekStart: ISODate;
  date?: ISODate;
  hours: number;
  reason: string;
  source: OvertimeSource;
  status: RequestStatus;
  createdAt: string;
  reviewerId?: string;
  reviewerComment?: string;
  /** Linked timesheet when source = timesheet */
  timesheetId?: string;
}

export type OvertimeApprover = 'project_manager' | 'reporting_manager' | 'admin';

export interface OvertimePolicy {
  enabled: boolean;
  dailyThreshold: number;
  weeklyThreshold: number;
  weekendApplicable: boolean;
  holidayApplicable: boolean;
  weekdayMultiplier: number;
  weekendMultiplier: number;
  maxWeeklyOvertime: number;
  requirePreApproval: boolean;
  approver: OvertimeApprover;
  autoFlag: boolean;
}

export interface AppSettings {
  organisationName: string;
  defaultWeeklyTarget: number;
  defaultHoursPerDay: number;
  hourIncrement: number;
  requireDescription: boolean;
  allowWeekendEntry: boolean;
  submissionDeadline: string; // e.g. "Monday 10:00"
  reminderEnabled: boolean;
}

// ------------------------------------------------------------ Reference data

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
}

export interface Department {
  id: string;
  name: string;
}

export interface WorkLocation {
  id: string;
  name: string;
  country: CountryCode;
  /** Holiday calendar assigned by default to employees at this location. */
  defaultCalendarId: string | null;
}

/** Option lists served by GET /lookups — the single source for every business dropdown. */
export interface ReferenceData {
  departments: Department[];
  workLocations: WorkLocation[];
  countries: SelectOption<CountryCode>[];
  roles: SelectOption<Role>[];
  employeeStatuses: SelectOption<EmployeeStatus>[];
  projectStatuses: SelectOption<ProjectStatus>[];
  entryStatuses: SelectOption<EntryStatus>[];
  timesheetStatuses: SelectOption<TimesheetStatus>[];
  requestStatuses: SelectOption<RequestStatus | 'cancelled'>[];
  leaveDurations: SelectOption<LeaveDuration>[];
  holidayTypes: SelectOption<HolidayType>[];
  overtimeApprovers: SelectOption<OvertimeApprover>[];
}

// ------------------------------------------------------------ Work Progress

/** Status of one reported task update. Separate from TimesheetStatus — never feeds into timesheet totals. */
export type WorkStatus = 'not_started' | 'in_progress' | 'completed' | 'blocked';

/** One employee's reported task update for one project on one date, entered by the employee themself. */
export interface WorkProgressRecord {
  id: string;
  employeeId: string;
  employeeName: string;
  projectId: string;
  projectName: string;
  workDate: ISODate;
  taskTitle: string;
  workDescription: string;
  hoursSpent: number;
  workStatus: WorkStatus;
  blockers: string | null;
  createdAt: string;
}

// ----------------------------------------------------------- UI helper types

export interface Notification {
  id: string;
  title: string;
  description: string;
  to: string;
  tone: 'info' | 'warning' | 'success' | 'danger';
  review?: TimesheetReviewNotification;
}

export interface TimesheetReviewNotification {
  id: string;
  projectName: string;
  weekStart: ISODate;
  /** 'reminder' = a manager/admin nudge to submit a still-outstanding week (not a review decision). */
  status: 'approved' | 'rejected' | 'reminder';
  at: string;
  comment: string | null;
  read: boolean;
}
