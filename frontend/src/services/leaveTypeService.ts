import type { LeaveType } from '@/types';
import type { LeaveTypeInput } from '@/types/api';
import { apiClient, unwrap } from './api';

export const leaveTypeService = {
  /** GET /leave-types — the organisation's full leave-type catalogue (active and inactive). */
  list: () => unwrap(apiClient.get<LeaveType[]>('/leave-types')),
  /** POST /leave-types */
  create: (body: LeaveTypeInput) => unwrap(apiClient.post<LeaveType>('/leave-types', body)),
  /** PUT /leave-types/:id */
  update: (id: string, body: LeaveTypeInput) => unwrap(apiClient.put<LeaveType>(`/leave-types/${id}`, body)),
};
