import type { LeaveBalance, LeaveBalanceTransaction } from '@/types';
import type { LeaveBalanceAdjustInput } from '@/types/api';
import { apiClient, unwrap } from './api';

export const leaveBalanceService = {
  /** GET /leave-balances?year= — own; direct reports too for a manager; everyone for an admin. */
  list: (year: number) => unwrap(apiClient.get<LeaveBalance[]>('/leave-balances', { params: { year } })),
  /** GET /leave-balances/transactions?employeeId= — the audit trail for one employee (admin, or the employee themselves). */
  transactions: (employeeId: string) => unwrap(apiClient.get<LeaveBalanceTransaction[]>('/leave-balances/transactions', { params: { employeeId } })),
  /** POST /leave-balances/adjust — admin only; always reasoned and logged. */
  adjust: (body: LeaveBalanceAdjustInput) => unwrap(apiClient.post<LeaveBalance>('/leave-balances/adjust', body)),
};
