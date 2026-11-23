import type {
  WorkProgressBatchListItem,
  WorkProgressConfirmResponse,
  WorkProgressEmployeeRow,
  WorkProgressQuery,
  WorkProgressSummary,
  WorkProgressUploadPreview,
} from '@/types/api';
import { apiClient, unwrap } from './api';
import { IS_MOCK_MODE } from './config';
import { downloadBlob } from '@/utils/format';

/** There is no mock-API handler for Work Progress (it needs a real file upload and CSV pipeline) — reads resolve
 * to empty/zeroed data so the dashboard and chatbot degrade gracefully, and writes fail with a clear message,
 * the same way "My LMS" is unavailable in mock mode. */
const MOCK_MODE_MESSAGE = 'Work Progress needs the real API. Switch out of mock mode to use it.';
const mockBlocked = <T>(): Promise<T> => Promise.reject(new Error(MOCK_MODE_MESSAGE));

/** Work Progress: manager-uploaded CSV task updates — stored and reviewed separately from Timesheet hours. */
export const workProgressService = {
  /** GET /work-progress/template — downloads the CSV template. */
  downloadTemplate: async (): Promise<void> => {
    if (IS_MOCK_MODE) return mockBlocked();
    const res = await apiClient.get('/work-progress/template', { responseType: 'blob' });
    downloadBlob('work-progress-template.csv', res.data as Blob);
  },
  /** POST /work-progress/upload — parses and validates a CSV; nothing is imported until confirmBatch(). */
  upload: (file: File) => {
    if (IS_MOCK_MODE) return mockBlocked<WorkProgressUploadPreview>();
    const form = new FormData();
    form.append('file', file);
    // Must clear the client's default JSON Content-Type, or axios will JSON.stringify the FormData
    // instead of sending multipart (see axios's transformRequest: hasJSONContentType + isFormData).
    return unwrap(apiClient.post<WorkProgressUploadPreview>('/work-progress/upload', form, { headers: { 'Content-Type': undefined } }));
  },
  /** POST /work-progress/batches/:id/confirm — imports the valid rows from a previously-uploaded batch. */
  confirmBatch: (batchId: string) =>
    IS_MOCK_MODE ? mockBlocked<WorkProgressConfirmResponse>() : unwrap(apiClient.post<WorkProgressConfirmResponse>(`/work-progress/batches/${batchId}/confirm`)),
  /** GET /work-progress/batches — upload history (own uploads for a manager, every upload for an admin). */
  listBatches: () => (IS_MOCK_MODE ? Promise.resolve([]) : unwrap(apiClient.get<WorkProgressBatchListItem[]>('/work-progress/batches'))),
  /** GET /work-progress/batches/:id — one batch's parsed rows and validation errors. */
  getBatch: (batchId: string) => (IS_MOCK_MODE ? mockBlocked<WorkProgressUploadPreview>() : unwrap(apiClient.get<WorkProgressUploadPreview>(`/work-progress/batches/${batchId}`))),
  /** GET /work-progress/batches/:id/errors.csv — downloads the invalid rows as CSV. */
  downloadErrors: async (batchId: string): Promise<void> => {
    if (IS_MOCK_MODE) return mockBlocked();
    const res = await apiClient.get(`/work-progress/batches/${batchId}/errors.csv`, { responseType: 'blob' });
    downloadBlob(`work-progress-errors-${batchId}.csv`, res.data as Blob);
  },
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
  /** GET /work-progress/export — downloads the filtered team progress as CSV. */
  exportCsv: async (params: WorkProgressQuery = {}): Promise<void> => {
    if (IS_MOCK_MODE) return mockBlocked();
    const res = await apiClient.get('/work-progress/export', { params, responseType: 'blob' });
    downloadBlob(`work-progress-export-${new Date().toISOString().slice(0, 10)}.csv`, res.data as Blob);
  },
};
