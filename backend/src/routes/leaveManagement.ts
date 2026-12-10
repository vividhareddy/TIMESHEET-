/**
 * Leave type catalogue and employee leave balances (the configuration/bookkeeping layer around the
 * day-level leave requests in routes/leave.ts). Reads: any signed-in user, scoped to what they may see
 * (same visibleEmployeeIds rule used by leave requests and timesheets). Writes to types and manual
 * balance adjustments: administrators only.
 */
import { Router } from 'express';
import { withTransaction } from '../mongo.js';
import { currentUser, requireAuth, requireRole } from '../auth.js';
import { HttpError, assertId, assertValid, str, uniqueViolation } from '../http.js';
import { loadLeaveTypes, toLeaveType, loadLeaveBalances, loadLeaveBalanceTransactions } from '../data.js';
import { LeaveType } from '../models/leave.js';
import { EmployeeModel } from '../models/employee.js';
import { directReportIds } from '../scope.js';
import { applyLeaveBalanceChange, ensureLeaveBalance } from '../lib/leaveBalance.js';

export const leaveTypesRouter = Router();
leaveTypesRouter.use(requireAuth);

function validateLeaveType(body: unknown) {
  const b = (body ?? {}) as Record<string, unknown>;
  const errors: Record<string, string> = {};
  const name = str(b.name);
  const code = str(b.code).toUpperCase();
  const description = str(b.description ?? '');
  const annualEntitlement = Number(b.annualEntitlement);
  const allowHalfDay = b.allowHalfDay !== false;
  const requireDocument = b.requireDocument === true;
  const allowNegativeBalance = b.allowNegativeBalance === true;
  const allowCarryForward = b.allowCarryForward === true;
  const maxCarryForward = Number(b.maxCarryForward ?? 0);
  const isActive = b.isActive !== false;
  if (!name) errors.name = 'Leave type name is required.';
  else if (name.length > 100) errors.name = 'Use at most 100 characters.';
  if (!code) errors.code = 'A short code is required (e.g. CL).';
  else if (code.length > 10) errors.code = 'Use at most 10 characters.';
  if (!(annualEntitlement >= 0 && annualEntitlement <= 365)) errors.annualEntitlement = 'Enter a number of days between 0 and 365.';
  if (!(maxCarryForward >= 0 && maxCarryForward <= 365)) errors.maxCarryForward = 'Enter a number of days between 0 and 365.';
  if (description.length > 500) errors.description = 'Use at most 500 characters.';
  assertValid(errors);
  return { name, code, description, annualEntitlement, allowHalfDay, requireDocument, allowNegativeBalance, allowCarryForward, maxCarryForward, isActive };
}

const duplicateLeaveType = (err: unknown) => (uniqueViolation(err) !== null ? new HttpError(409, 'Duplicate leave type.', { code: 'A leave type with this code already exists.' }) : err);

leaveTypesRouter.get('/', async (_req, res) => {
  res.json(await loadLeaveTypes(currentUser(res).organisationId));
});

leaveTypesRouter.post('/', requireRole('admin'), async (req, res) => {
  const user = currentUser(res);
  const t = validateLeaveType(req.body);
  let id: string;
  try {
    id = (await LeaveType.create({ organisationId: user.organisationId, ...t, createdBy: user.id, updatedBy: user.id }))._id;
  } catch (err) {
    throw duplicateLeaveType(err);
  }
  const doc = await LeaveType.findById(id).lean();
  res.status(201).json(toLeaveType(doc as Parameters<typeof toLeaveType>[0]));
});

leaveTypesRouter.put('/:id', requireRole('admin'), async (req, res) => {
  const user = currentUser(res);
  const id = assertId(req.params.id, 'Leave type');
  const t = validateLeaveType(req.body);
  const doc = await LeaveType.findOneAndUpdate(
    { organisationId: user.organisationId, _id: id },
    { $set: { ...t, updatedBy: user.id } },
    { returnDocument: 'after', runValidators: true },
  )
    .lean()
    .catch((err) => Promise.reject(duplicateLeaveType(err)));
  if (!doc) throw new HttpError(404, 'Leave type not found.');
  res.json(toLeaveType(doc as Parameters<typeof toLeaveType>[0]));
});

// ----------------------------------------------------------- leave balances

export const leaveBalancesRouter = Router();
leaveBalancesRouter.use(requireAuth);

const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
/** Largest single manual adjustment, in days (the same ceiling as a type's annual entitlement). */
const MAX_ADJUSTMENT_DAYS = 365;

/**
 * The balance year: the current year when none is given, otherwise a whole year in a sane range.
 * Balances are created lazily for whatever year is asked for, so an unchecked value (e.g. 99999999
 * or 2026.5) would otherwise create junk balance documents that no request can ever use.
 */
function balanceYear(value: unknown): number {
  if (value === undefined || value === null || value === '') return new Date().getFullYear();
  const year = Number(value);
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) {
    throw new HttpError(400, 'Please correct the highlighted fields.', { year: `Enter a year between ${MIN_YEAR} and ${MAX_YEAR}.` });
  }
  return year;
}

/** Employees whose balances this user may read right now: self, plus direct reports for a manager, plus everyone for an admin. */
async function balanceScopeEmployeeIds(user: ReturnType<typeof currentUser>): Promise<string[]> {
  if (user.systemRole === 'admin') {
    const ids = await EmployeeModel.distinct('_id', { organisationId: user.organisationId });
    return ids as string[];
  }
  if (user.systemRole === 'manager') {
    const reports = await directReportIds(user);
    return [user.id, ...reports];
  }
  return [user.id];
}

leaveBalancesRouter.get('/', async (req, res) => {
  const user = currentUser(res);
  const year = balanceYear(req.query.year);
  const employeeIds = await balanceScopeEmployeeIds(user);
  const activeTypes = (await loadLeaveTypes(user.organisationId)).filter((t) => t.isActive);

  await withTransaction(async (session) => {
    for (const employeeId of employeeIds) {
      for (const type of activeTypes) {
        await ensureLeaveBalance(user.organisationId, employeeId, type.id, year, session);
      }
    }
  });

  res.json(await loadLeaveBalances(user.organisationId, year, employeeIds));
});

leaveBalancesRouter.get('/transactions', async (req, res) => {
  const user = currentUser(res);
  const employeeId = str(req.query.employeeId) || user.id;
  if (user.systemRole !== 'admin' && employeeId !== user.id) throw new HttpError(403, 'You can only view your own leave balance history.');
  res.json(await loadLeaveBalanceTransactions(user.organisationId, employeeId));
});

leaveBalancesRouter.post('/adjust', requireRole('admin'), async (req, res) => {
  const user = currentUser(res);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const employeeId = str(b.employeeId);
  const leaveTypeId = str(b.leaveTypeId);
  const year = balanceYear(b.year);
  const amount = Number(b.amount);
  const reason = str(b.reason);

  const errors: Record<string, string> = {};
  if (!employeeId) errors.employeeId = 'Select an employee.';
  if (!leaveTypeId) errors.leaveTypeId = 'Select a leave type.';
  if (!Number.isFinite(amount) || amount === 0) errors.amount = 'Enter a non-zero number of days (positive to credit, negative to deduct).';
  else if (Math.abs(amount) > MAX_ADJUSTMENT_DAYS) errors.amount = `Adjust by at most ${MAX_ADJUSTMENT_DAYS} days at a time.`;
  if (!reason) errors.reason = 'A reason is required for every balance adjustment.';
  else if (reason.length > 500) errors.reason = 'Use at most 500 characters.';
  assertValid(errors);

  const [employee, leaveType] = await Promise.all([
    EmployeeModel.exists({ organisationId: user.organisationId, _id: employeeId }),
    LeaveType.exists({ organisationId: user.organisationId, _id: leaveTypeId }),
  ]);
  if (!employee) throw new HttpError(404, 'Employee not found.');
  if (!leaveType) throw new HttpError(404, 'Leave type not found.');

  await withTransaction(async (session) => {
    await applyLeaveBalanceChange({
      organisationId: user.organisationId, employeeId, leaveTypeId, year, field: 'adjusted', delta: amount, type: 'adjustment', reason, performedBy: user.id, session,
    });
  });

  res.status(200).json((await loadLeaveBalances(user.organisationId, year, [employeeId])).find((bal) => bal.leaveTypeId === leaveTypeId));
});
