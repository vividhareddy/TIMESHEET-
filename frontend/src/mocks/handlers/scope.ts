/** Row-level visibility rules — the backend must enforce the same rules. */
import type { Employee, LeaveBalance, LeaveRequest, LeaveType } from '@/types';
import { todayISO } from '@/utils/date';
import { newId, notFound } from '../http';
import { mockDb } from '../db';

export const db = () => mockDb.get();

export function managedProjectIds(user: Employee): Set<string> {
  return new Set(db().projects.filter((p) => p.managerId === user.id).map((p) => p.id));
}

/** Team = people allocated (now or in future) to the manager's projects, plus direct reports. */
export function teamEmployeeIds(user: Employee): Set<string> {
  const projects = managedProjectIds(user);
  const today = todayISO();
  const ids = new Set(db().allocations.filter((a) => projects.has(a.projectId) && a.endDate >= today).map((a) => a.employeeId));
  db().employees.filter((e) => e.managerId === user.id).forEach((e) => ids.add(e.id));
  ids.delete(user.id);
  return ids;
}

/** Employees whose operational records (timesheets, allocations, leave) the user may read. */
export function visibleEmployeeIds(user: Employee): Set<string> | 'all' {
  if (user.systemRole === 'admin') return 'all';
  if (user.systemRole === 'manager') return new Set([user.id, ...teamEmployeeIds(user)]);
  return new Set([user.id]);
}

export const canSee = (scope: Set<string> | 'all', employeeId: string) => scope === 'all' || scope.has(employeeId);

export function calendarOf(employee: Employee) {
  return db().calendars.find((c) => c.id === employee.calendarId);
}

/**
 * Colleagues whose leave can clash with the user's in [from, to]: people on the same projects in that period, people
 * with the same reporting manager, the user's manager and direct reports. Active employees only; never the user.
 */
export function leaveTeammateIds(user: Employee, from: string, to: string): Set<string> {
  const overlaps = (a: { startDate: string; endDate: string }) => a.startDate <= to && a.endDate >= from;
  const myProjects = new Set(db().allocations.filter((a) => a.employeeId === user.id && overlaps(a)).map((a) => a.projectId));
  const ids = new Set(db().allocations.filter((a) => myProjects.has(a.projectId) && overlaps(a)).map((a) => a.employeeId));
  for (const e of db().employees) {
    if (e.managerId === user.id || (user.managerId && (e.managerId === user.managerId || e.id === user.managerId))) ids.add(e.id);
  }
  ids.delete(user.id);
  return new Set([...ids].filter((id) => db().employees.find((e) => e.id === id)?.status === 'active'));
}

// ------------------------------------------------------------ leave balances

export const mockAvailable = (b: Pick<LeaveBalance, 'entitlement' | 'carriedForward' | 'used' | 'pending' | 'adjusted'>) =>
  Math.round((b.entitlement + b.carriedForward - b.used - b.pending + b.adjusted) * 100) / 100;

function resolveMockEntitlement(type: LeaveType, country: string, asOf: string): { entitlement: number; allowCarryForward: boolean; maxCarryForward: number } {
  const applicable = db()
    .leavePolicies.filter((p) => p.isActive && p.leaveTypeId === type.id && p.country === country && p.effectiveDate <= asOf)
    .sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate))[0];
  if (applicable) return { entitlement: applicable.entitlement, allowCarryForward: applicable.allowCarryForward, maxCarryForward: applicable.maxCarryForward };
  return { entitlement: type.annualEntitlement, allowCarryForward: false, maxCarryForward: 0 };
}

/** Gets (or lazily creates, with any carry-forward resolved) an employee/type/year balance. */
export function ensureMockBalance(employeeId: string, leaveTypeId: string, year: number): LeaveBalance {
  const existing = db().leaveBalances.find((b) => b.employeeId === employeeId && b.leaveTypeId === leaveTypeId && b.year === year);
  if (existing) return existing;
  const type = db().leaveTypes.find((t) => t.id === leaveTypeId);
  if (!type) throw notFound('Leave type');
  const emp = db().employees.find((e) => e.id === employeeId);
  if (!emp) throw notFound('Employee');
  const resolved = resolveMockEntitlement(type, emp.country, `${year}-12-31`);
  let carriedForward = 0;
  if (resolved.allowCarryForward) {
    const prior = db().leaveBalances.find((b) => b.employeeId === employeeId && b.leaveTypeId === leaveTypeId && b.year === year - 1);
    if (prior) carriedForward = Math.max(0, Math.min(mockAvailable(prior), resolved.maxCarryForward));
  }
  const bal: LeaveBalance = { id: newId('bal'), employeeId, leaveTypeId, year, entitlement: resolved.entitlement, carriedForward, used: 0, pending: 0, adjusted: 0, available: 0 };
  bal.available = mockAvailable(bal);
  db().leaveBalances.push(bal);
  return bal;
}

/** Applies one signed change to a balance field and writes the matching audit row (mirrors backend lib/leaveBalance.ts). */
export function applyMockBalanceChange(
  employeeId: string,
  leaveTypeId: string,
  year: number,
  field: 'used' | 'pending' | 'adjusted',
  delta: number,
  type: string,
  reason: string,
  performedBy: string | null,
  groupId?: string,
): void {
  const bal = ensureMockBalance(employeeId, leaveTypeId, year);
  const previousBalance = mockAvailable(bal);
  (bal[field] as number) += delta;
  bal.available = mockAvailable(bal);
  const newBalance = field === 'adjusted' ? previousBalance + delta : previousBalance - delta;
  db().leaveBalanceTransactions.push({
    id: newId('lbt'), employeeId, leaveTypeId, year, type: type as never, amount: delta, previousBalance, newBalance, reason,
    performedBy: performedBy ?? undefined, leaveRequestGroupId: groupId, createdAt: new Date().toISOString(),
  });
}

/** Every row sharing `leadId`'s groupId (or just the one row, for a group-less legacy request). */
export function leaveGroup(leadId: string): LeaveRequest[] {
  const lead = db().leaves.find((l) => l.id === leadId);
  if (!lead) throw notFound('Leave request');
  return lead.groupId ? db().leaves.filter((l) => l.groupId === lead.groupId) : [lead];
}
