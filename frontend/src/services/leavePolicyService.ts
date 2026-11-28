import type { LeavePolicy } from '@/types';
import type { LeavePolicyInput } from '@/types/api';
import { apiClient, unwrap } from './api';

export const leavePolicyService = {
  /** GET /leave-policies — the organisation's country/entitlement overrides for each leave type. */
  list: () => unwrap(apiClient.get<LeavePolicy[]>('/leave-policies')),
  /** POST /leave-policies */
  create: (body: LeavePolicyInput) => unwrap(apiClient.post<LeavePolicy>('/leave-policies', body)),
  /** PUT /leave-policies/:id */
  update: (id: string, body: LeavePolicyInput) => unwrap(apiClient.put<LeavePolicy>(`/leave-policies/${id}`, body)),
};
