import type { WorkProgressEmployeeRow, WorkProgressQuery, WorkProgressSummary } from '@/types/api';
import { apiClient, unwrap } from './api';
import { IS_MOCK_MODE } from './config';

/** There is no mock-API handler for Work Progress — reads resolve to empty/zeroed data so the dashboard
 * and chatbot degrade gracefully, the same way "My LMS" is unavailable in mock mode. Tasks are created and
 * edited through the timesheet save endpoints (see timesheetService), not here. */

/** Work Progress: read-only views over employees' per-day tasks, which live inside their timesheet entries. */
export const workProgressService = {
  /** GET /work-progress/team — filtered team-wide progress (manager: managed projects/team; admin: everyone). */
  team: (params: WorkProgressQuery) => (IS_MOCK_MODE ? Promise.resolve([]) : unwrap(apiClient.get<WorkProgressEmployeeRow[]>('/work-progress/team', { params }))),
  /** GET /work-progress/employee/:employeeId — one employee's progress (self for an associate). */
  employeeProgress: (employeeId: string, params: WorkProgressQuery = {}) =>
    IS_MOCK_MODE ? Promise.resolve([]) : unwrap(apiClient.get<WorkProgressEmployeeRow[]>(`/work-progress/employee/${employeeId}`, { params })),
  /** GET /work-progress/project/:projectId — one project's progress. */
  projectProgress: (projectId: string, params: WorkProgressQuery = {}) =>
    IS_MOCK_MODE ? Promise.resolve([]) : unwrap(apiClient.get<WorkProgressEmployeeRow[]>(`/work-progress/project/${projectId}`, { params })),
  /** GET /work-progress/summary — summary-card counts and totals for the current scope/filters. */
  summary: (params: WorkProgressQuery = {}): Promise<WorkProgressSummary> =>
    IS_MOCK_MODE ? Promise.resolve({ teamMembers: 0, completed: 0, inProgress: 0, blocked: 0, totalHours: 0 }) : unwrap(apiClient.get<WorkProgressSummary>('/work-progress/summary', { params })),
};
