import type { LeaveRequest } from '@/types';
import type { LeaveApplyRequest, RequestReviewBody, TeamAvailability } from '@/types/api';
import { apiClient, unwrap } from './api';

export const leaveService = {
  /** GET /leave-requests — own requests, direct reports' for managers, all for admins. */
  list: () => unwrap(apiClient.get<LeaveRequest[]>('/leave-requests')),
  /** GET /leave-requests/team-availability?month=YYYY-MM — when teammates are on leave, for clash-free planning. */
  teamAvailability: (month: string) => unwrap(apiClient.get<TeamAvailability>('/leave-requests/team-availability', { params: { month } })),
  /** POST /leave-requests — one row per working day in the range; hours/days are calculated by the server. */
  apply: (body: LeaveApplyRequest) => unwrap(apiClient.post<LeaveRequest[]>('/leave-requests', body)),
  /** POST /leave-requests/:id/review — applies to every day of the same multi-day request. */
  review: (id: string, body: RequestReviewBody) => unwrap(apiClient.post<LeaveRequest[]>(`/leave-requests/${id}/review`, body)),
  /** DELETE /leave-requests/:id — withdraw a pending request (shown afterwards with a Cancelled status, not removed). */
  cancel: (id: string) => unwrap(apiClient.delete<void>(`/leave-requests/${id}`)),
  /** POST /leave-requests/:id/cancel — manager/admin reverses an already-approved request; restores its balance. */
  cancelApproved: (id: string, comment: string) => unwrap(apiClient.post<LeaveRequest[]>(`/leave-requests/${id}/cancel`, { comment })),
};
