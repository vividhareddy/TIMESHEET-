/**
 * Request / response contracts between the React client and the Node.js + Express API.
 * The mock server (dev only) implements exactly these contracts.
 */
import type {
  Allocation,
  ApprovalEvent,
  AppSettings,
  CountryCode,
  Employee,
  EntryStatus,
  EntryType,
  HolidayType,
  ISODate,
  LeaveDuration,
  Project,
  ProjectStatus,
  RequestStatus,
  Role,
  TimesheetEntry,
  TimesheetStatus,
  WorkCalendar,
  WorkStatus,
} from './index';

// ------------------------------------------------------------------- errors

export interface ApiErrorBody {
  message: string;
  /** Field-level validation messages, e.g. { email: 'Already in use' } */
  fieldErrors?: Record<string, string>;
}

// --------------------------------------------------------------------- auth

export interface LoginRequest {
  email: string;
  password: string;
  /** Longer-lived token, kept after the browser closes. */
  rememberMe?: boolean;
}

export interface AuthResponse {
  /** Signed JWT sent as "Authorization: Bearer <token>". */
  token: string;
  /** ISO timestamp when the token expires. */
  expiresAt?: string;
  user: Employee;
}

export interface SetupStatusResponse {
  /** True when the database has no users yet and the first administrator must be created. */
  needsSetup: boolean;
  /** True when "Sign in with Keka account" is configured on the server. */
  kekaSignIn?: boolean;
}

export interface SetupRequest {
  organisationName: string;
  name: string;
  email: string;
  password: string;
}

/** Mock mode only: accounts available for quick sign-in. */
export interface MockAccount {
  id: string;
  name: string;
  designation: string;
  systemRole: Role;
}

// --------------------------------------------------------------- employees

/**
 * Create / update body. password is required when creating an account (temporary password set by the
 * administrator); on update a non-empty value resets the password and an empty / missing one keeps it.
 */
export type EmployeeInput = Omit<Employee, 'id'> & { password?: string };

// ---------------------------------------------------------------- projects

export type ProjectInput = Omit<Project, 'id' | 'createdAt'>;

export interface StatusChangeRequest<S extends string> {
  status: S;
}

export type ProjectStatusRequest = StatusChangeRequest<ProjectStatus>;

// ------------------------------------------------------------- allocations

export type AllocationInput = Omit<Allocation, 'id'>;

export interface AllocationQuery {
  employeeId?: string;
  projectId?: string;
}

// -------------------------------------------------------------- timesheets

export interface TimesheetQuery {
  employeeId?: string;
  weekStart?: ISODate;
}

export interface TimesheetEntryInput {
  projectId: string;
  hours: number[];
  /** Defaults to 7 days of 'regular' when omitted. */
  entryTypes?: EntryType[];
  description: string;
}

export interface SaveTimesheetRequest {
  weekStart: ISODate;
  entries: TimesheetEntryInput[];
}

// --------------------------------------------------------------- approvals

export type ReviewAction = 'approved' | 'rejected' | 'returned';

export interface ApprovalQuery {
  status?: EntryStatus | 'all';
  projectId?: string;
  weekStart?: ISODate;
}

/** One project entry on one weekly timesheet, as seen by its approver. */
export interface ApprovalItem {
  id: string;
  timesheetId: string;
  weekStart: ISODate;
  employee: Pick<Employee, 'id' | 'name' | 'designation' | 'weeklyCapacity' | 'calendarId'>;
  project: Pick<Project, 'id' | 'name' | 'color'>;
  entry: TimesheetEntry;
  total: number;
  allocation: Allocation | null;
  /** All projects on the same weekly timesheet. */
  timesheetTotal: number;
  expectedHours: number;
  weekAllocatedHours: number;
  weekAllocationCount: number;
  history: ApprovalEvent[];
}

export interface ApprovalItemRef {
  timesheetId: string;
  projectId: string;
}

export interface ReviewRequest {
  items: ApprovalItemRef[];
  action: ReviewAction;
  comment?: string;
}

export interface ReviewResponse {
  updated: number;
}

export interface ModifyHoursRequest extends ApprovalItemRef {
  hours: number[];
  reason: string;
}

export interface ReopenRequest {
  reason: string;
}

// --------------------------------------------------------------- calendars

export type CalendarInput = Omit<WorkCalendar, 'id' | 'holidays'>;

export interface HolidayInput {
  date: ISODate;
  name: string;
  type: HolidayType;
}

// ------------------------------------------------------------ lookups admin

export interface DepartmentInput {
  name: string;
}

export interface WorkLocationInput {
  name: string;
  country: CountryCode;
  defaultCalendarId: string | null;
}

// ------------------------------------------------------------------- leave

/** GET /leave-requests/team-availability — teammates' leave in a month (names, dates and duration; never reasons). */
export interface TeamAvailability {
  month: string; // YYYY-MM
  teamSize: number;
  days: { date: ISODate; people: { name: string; duration: LeaveDuration; status: 'pending' | 'approved' }[] }[];
}

/** GET /lms/courses — the LMS catalogue (published courses open to everyone). */
export interface CatalogCourse {
  id: string;
  title: string;
  category: string;
  description: string;
  difficulty: string;
  durationMinutes: number;
  lessonCount: number;
}
export interface CourseCatalog {
  total: number;
  courses: CatalogCourse[];
}

export interface LeaveApplyRequest {
  date: ISODate;
  duration: LeaveDuration;
  reason: string;
}

export interface RequestReviewBody {
  status: Exclude<RequestStatus, 'pending'>;
  comment?: string;
}

// ---------------------------------------------------------------- overtime

export interface OvertimeCreateRequest {
  projectId: string;
  date: ISODate;
  hours: number;
  reason: string;
}

// ----------------------------------------------------------------- reports

export interface AdminDashboardSummary {
  activeEmployees: number;
  inactiveEmployees: number;
  activeProjects: number;
  totalProjects: number;
  activeAllocations: number;
  allocatedPeople: number;
  pendingApprovals: number;
  weeklyAllocatedHours: number;
}

export interface ManagerDashboardSummary {
  assignedProjects: number;
  teamMembers: number;
  pendingApprovals: number;
  approvedEntries: number;
  returnedEntries: number;
  pendingOvertime: number;
}

export interface AssociateDashboardSummary {
  assignedProjects: number;
  weeklyTarget: number;
  expectedHours: number;
  enteredHours: number;
  remainingHours: number;
  currentStatus: TimesheetStatus;
  entriesAwaitingApproval: number;
}

export interface HoursReportQuery {
  from: ISODate; // week start (Monday)
  to: ISODate; // week start (Monday), inclusive
  projectId?: string;
}

export interface EmployeeHoursRow {
  employeeId: string;
  name: string;
  designation: string;
  projects: number;
  expected: number;
  allocated: number;
  actual: number;
  approved: number;
  pending: number;
}

export interface ProjectHoursRow {
  projectId: string;
  name: string;
  color: string;
  managerName: string;
  team: number;
  allocated: number;
  actual: number;
  approved: number;
  pending: number;
}

export interface AllocationActualRow {
  employeeId: string;
  employeeName: string;
  projectId: string;
  projectName: string;
  color: string;
  allocated: number;
  actual: number;
}

export interface WeeklyHoursPoint {
  weekStart: ISODate;
  actual: number;
  allocated: number;
  counts: Partial<Record<EntryStatus, number>>;
}

export interface OvertimeSummaryRow {
  employeeId: string;
  name: string;
  approved: number;
  pending: number;
  rejected: number;
  payable: number;
}

export interface HoursReport {
  weeks: ISODate[];
  totals: { actual: number; approved: number; pending: number; overtime: number; entries: number };
  statusCounts: Partial<Record<EntryStatus, number>>;
  weekly: WeeklyHoursPoint[];
  employees: EmployeeHoursRow[];
  projects: ProjectHoursRow[];
  allocation: AllocationActualRow[];
  overtime: OvertimeSummaryRow[];
  overtimeMultiplier: number;
}

// --------------------------------------------------------- work progress

/** Filters shared by every Work Progress read endpoint; all optional (server applies defaults). */
export interface WorkProgressQuery {
  from?: ISODate;
  to?: ISODate;
  employeeId?: string;
  projectId?: string;
  status?: WorkStatus;
}

/** One parsed CSV row, as returned by the upload-preview and batch-detail endpoints. */
export interface WorkProgressRow {
  rowNumber: number;
  status: 'valid' | 'invalid';
  employeeId: string;
  employeeName: string;
  projectCode: string;
  workDate: string;
  taskTitle: string;
  workDescription: string;
  hoursSpent: string;
  workStatus: string;
  blockers: string;
  nextDayPlan: string;
  /** Empty when status is 'valid'. */
  errors: string[];
}

/** POST /work-progress/upload response — nothing is imported yet. */
export interface WorkProgressUploadPreview {
  batchId: string;
  fileName: string;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  rows: WorkProgressRow[];
}

/** POST /work-progress/batches/:id/confirm response. */
export interface WorkProgressConfirmResponse {
  batchId: string;
  imported: number;
  failed: number;
  skipped: number;
  status: string;
}

/** GET /work-progress/batches list item. */
export interface WorkProgressBatchListItem {
  id: string;
  fileName: string;
  uploadedBy: string;
  uploadedByName: string;
  uploadedAt: string;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  importedRows: number;
  failedRows: number;
  status: string;
}

/** GET /work-progress/summary — the dashboard's summary-card figures for the current filters/scope. */
export interface WorkProgressSummary {
  teamMembers: number;
  completed: number;
  inProgress: number;
  blocked: number;
  totalHours: number;
}

/** One work-progress record as shown in the employee-wise table (GET /work-progress/team, /employee/:id). */
export interface WorkProgressEmployeeRow {
  id: string;
  employeeId: string;
  employeeName: string;
  projectId: string;
  projectName: string;
  taskTitle: string;
  workDate: ISODate;
  hoursSpent: number;
  workStatus: WorkStatus;
  blockers: string | null;
  nextDayPlan: string | null;
}

/** Project-wise aggregate (GET /work-progress/project/:id, or computed client-side from team rows). */
export interface WorkProgressProjectRow {
  projectId: string;
  projectName: string;
  employees: number;
  completed: number;
  inProgress: number;
  blocked: number;
  hoursSpent: number;
}

export type SettingsBody = AppSettings;
