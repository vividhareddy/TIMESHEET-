/**
 * Leave balance bookkeeping: entitlement resolution, lazy per-year balance creation, and the one
 * function (`applyLeaveBalanceChange`) every balance-affecting action goes through, so every change
 * is atomic (inside the caller's transaction) and always leaves a LeaveBalanceTransaction audit row.
 * `available` itself is never stored — see data.ts's `toLeaveBalance` — so it can never drift.
 */
import type { ClientSession } from 'mongoose';
import { LeaveBalance, LeaveBalanceTransaction, LeavePolicy, LeaveType, type LEAVE_TRANSACTION_TYPES } from '../models/leave.js';
import { EmployeeModel } from '../models/employee.js';
import type { LeaveTypeLean } from '../data.js';

export type LeaveTransactionType = (typeof LEAVE_TRANSACTION_TYPES)[number];

interface PolicyLean {
  _id: string;
  leaveTypeId: string;
  country: string;
  entitlement: number;
  allowCarryForward: boolean;
  maxCarryForward: number;
  effectiveDate: string;
  isActive: boolean;
}

/** The entitlement that applies to an employee of `country`: the latest active, already-effective policy for their country, else the leave type's own default. */
export function resolveEntitlement(leaveType: Pick<LeaveTypeLean, 'annualEntitlement'>, policies: PolicyLean[], country: string, asOf: string): { entitlement: number; allowCarryForward: boolean; maxCarryForward: number } {
  const applicable = policies
    .filter((p) => p.isActive && p.country === country && p.effectiveDate <= asOf)
    .sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate))[0];
  if (applicable) return { entitlement: applicable.entitlement, allowCarryForward: applicable.allowCarryForward, maxCarryForward: applicable.maxCarryForward };
  return { entitlement: leaveType.annualEntitlement, allowCarryForward: false, maxCarryForward: 0 };
}

interface BalanceLean {
  _id: string;
  entitlement: number;
  carriedForward: number;
  used: number;
  pending: number;
  adjusted: number;
}

export const computeAvailable = (b: Pick<BalanceLean, 'entitlement' | 'carriedForward' | 'used' | 'pending' | 'adjusted'>) =>
  Math.round((b.entitlement + b.carriedForward - b.used - b.pending + b.adjusted) * 100) / 100;

/** Gets this employee/type/year's balance, creating it (with resolved entitlement and any carry-forward) the first time it's needed. */
export async function ensureLeaveBalance(organisationId: string, employeeId: string, leaveTypeId: string, year: number, session: ClientSession): Promise<BalanceLean> {
  const existing = await LeaveBalance.findOne({ organisationId, employeeId, leaveTypeId, year }).session(session).lean<BalanceLean>();
  if (existing) return existing;

  const [leaveType, policies, employee] = await Promise.all([
    LeaveType.findOne({ organisationId, _id: leaveTypeId }).session(session).lean<LeaveTypeLean>(),
    LeavePolicy.find({ organisationId, leaveTypeId }).session(session).lean<PolicyLean[]>(),
    EmployeeModel.findById(employeeId).select('country').session(session).lean<{ country?: string }>(),
  ]);
  if (!leaveType) throw new Error(`Leave type ${leaveTypeId} not found while creating a balance.`);
  const asOf = `${year}-12-31`;
  const resolved = resolveEntitlement(leaveType, policies, employee?.country ?? 'US', asOf);

  let carriedForward = 0;
  if (resolved.allowCarryForward) {
    const prior = await LeaveBalance.findOne({ organisationId, employeeId, leaveTypeId, year: year - 1 }).session(session).lean<BalanceLean>();
    if (prior) carriedForward = Math.max(0, Math.min(computeAvailable(prior), resolved.maxCarryForward));
  }

  try {
    const docs = await LeaveBalance.create([{ organisationId, employeeId, leaveTypeId, year, entitlement: resolved.entitlement, carriedForward, used: 0, pending: 0, adjusted: 0 }], { session });
    if (!docs[0]) throw new Error('Could not create the leave balance.');
    return docs[0].toObject() as unknown as BalanceLean;
  } catch {
    // Lost a create race to a concurrent request for the same (employee, type, year) — read what won.
    const created = await LeaveBalance.findOne({ organisationId, employeeId, leaveTypeId, year }).session(session).lean<BalanceLean>();
    if (!created) throw new Error('Could not create or find the leave balance.');
    return created;
  }
}

interface ApplyChangeParams {
  organisationId: string;
  employeeId: string;
  leaveTypeId: string;
  year: number;
  field: 'used' | 'pending' | 'adjusted';
  /** Signed number of days. Increasing `used`/`pending` reduces availability; increasing `adjusted` increases it. */
  delta: number;
  type: LeaveTransactionType;
  reason: string;
  performedBy: string | null;
  leaveRequestGroupId?: string | undefined;
  session: ClientSession;
}

/** Applies one signed change to a balance field and writes the matching audit row, inside the caller's transaction. */
export async function applyLeaveBalanceChange(params: ApplyChangeParams): Promise<{ previousBalance: number; newBalance: number }> {
  const { organisationId, employeeId, leaveTypeId, year, field, delta, type, reason, performedBy, leaveRequestGroupId, session } = params;
  const before = await ensureLeaveBalance(organisationId, employeeId, leaveTypeId, year, session);
  const previousBalance = computeAvailable(before);
  await LeaveBalance.updateOne({ _id: before._id }, { $inc: { [field]: delta } }).session(session);
  const newBalance = field === 'adjusted' ? previousBalance + delta : previousBalance - delta;

  await LeaveBalanceTransaction.create(
    [{ organisationId, employeeId, leaveTypeId, year, type, amount: delta, previousBalance, newBalance, reason, performedBy, leaveRequestGroupId: leaveRequestGroupId ?? null }],
    { session },
  );
  return { previousBalance, newBalance };
}
