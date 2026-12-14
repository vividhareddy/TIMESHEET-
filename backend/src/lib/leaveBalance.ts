/**
 * Leave balance bookkeeping: entitlement resolution, lazy per-year balance creation, and the one
 * function (`applyLeaveBalanceChange`) every balance-affecting action goes through, so every change
 * is atomic (inside the caller's transaction) and always leaves a LeaveBalanceTransaction audit row.
 * `available` itself is never stored — see data.ts's `toLeaveBalance` — so it can never drift.
 */
import type { ClientSession } from 'mongoose';
import { LeaveBalance, LeaveBalanceTransaction, LeaveType, type LEAVE_TRANSACTION_TYPES } from '../models/leave.js';
import type { LeaveTypeLean } from '../data.js';

export type LeaveTransactionType = (typeof LEAVE_TRANSACTION_TYPES)[number];

interface BalanceLean {
  _id: string;
  entitlement: number;
  carriedForward: number;
  used: number;
  pending: number;
  adjusted: number;
}

/**
 * Splits leave rows (one per calendar date) into days per calendar year, in ascending year order.
 * A request spanning New Year (e.g. Dec 29 – Jan 3) must hold, debit and release each year's own
 * balance — never charge the whole request to the year of its first day.
 */
export function daysByYear(rows: Array<{ date: string; days?: number | null }>): Array<[year: number, days: number]> {
  const totals = new Map<number, number>();
  for (const r of rows) {
    const year = Number(r.date.slice(0, 4));
    totals.set(year, Math.round(((totals.get(year) ?? 0) + (r.days ?? 1)) * 100) / 100);
  }
  return [...totals.entries()].sort(([a], [b]) => a - b);
}

export const computeAvailable =(b: Pick<BalanceLean, 'entitlement' | 'carriedForward' | 'used' | 'pending' | 'adjusted'>) =>
  Math.round((b.entitlement + b.carriedForward - b.used - b.pending + b.adjusted) * 100) / 100;

/** Gets this employee/type/year's balance, creating it (with the type's entitlement and any carry-forward) the first time it's needed. */
export async function ensureLeaveBalance(organisationId: string, employeeId: string, leaveTypeId: string, year: number, session: ClientSession): Promise<BalanceLean> {
  const scope = { organisationId, employeeId, leaveTypeId, year };
  const existing = await LeaveBalance.findOne(scope).session(session).lean<BalanceLean>();
  if (existing) return existing;

  const leaveType = await LeaveType.findOne({ organisationId, _id: leaveTypeId }).session(session).lean<LeaveTypeLean>();
  if (!leaveType) throw new Error(`Leave type ${leaveTypeId} not found while creating a balance.`);

  let carriedForward = 0;
  if (leaveType.allowCarryForward) {
    const prior = await LeaveBalance.findOne({ organisationId, employeeId, leaveTypeId, year: year - 1 }).session(session).lean<BalanceLean>();
    if (prior) carriedForward = Math.max(0, Math.min(computeAvailable(prior), leaveType.maxCarryForward));
  }

  let insertFailure: unknown;
  try {
    const [created] = await LeaveBalance.create(
      [{ ...scope, entitlement: leaveType.annualEntitlement, carriedForward, used: 0, pending: 0, adjusted: 0 }],
      { session },
    );
    if (created) return created.toObject() as unknown as BalanceLean;
  } catch (error) {
    if ((error as { code?: number } | null)?.code !== 11000) throw error;
    insertFailure = error;
  }

  // A duplicate key or an empty insert result warrants checking for the scoped balance again.
  const created = await LeaveBalance.findOne(scope).session(session).lean<BalanceLean>();
  if (!created) throw new Error('Could not create or find the leave balance.', { cause: insertFailure });
  return created;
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
  const { matchedCount } = await LeaveBalance.updateOne({ _id: before._id }, { $inc: { [field]: delta } }).session(session);
  if (matchedCount !== 1) throw new Error('No leave balance matched the update.');
  const newBalance = computeAvailable({ ...before, [field]: before[field] + delta });

  await LeaveBalanceTransaction.create(
    [{ organisationId, employeeId, leaveTypeId, year, type, amount: delta, previousBalance, newBalance, reason, performedBy, leaveRequestGroupId: leaveRequestGroupId ?? null }],
    { session },
  );
  return { previousBalance, newBalance };
}
