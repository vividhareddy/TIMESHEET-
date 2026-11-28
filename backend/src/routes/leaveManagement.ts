/**
 * Leave type catalogue, country policies, and employee leave balances (the configuration/bookkeeping
 * layer around the day-level leave requests in routes/leave.ts). Reads: any signed-in user, scoped to
 * what they may see (same visibleEmployeeIds rule used by leave requests and timesheets). Writes to
 * types/policies: administrators only. Manual balance adjustments: administrators only.
 */
import { Router } from 'express';
import { withTransaction } from '../mongo.js';
import { currentUser, requireAuth, requireRole } from '../auth.js';
import { HttpError, assertId, assertValid, isISODate, str, uniqueViolation } from '../http.js';
import { loadLeaveTypes, toLeaveType, loadLeavePolicies, toLeavePolicy, loadLeaveBalances, loadLeaveBalanceTransactions } from '../data.js';
import { LeaveType, LeavePolicy, CREDIT_FREQUENCIES } from '../models/leave.js';
import { EmployeeModel } from '../models/employee.js';
import { COUNTRIES, type Country } from '../models/common.js';
import { directReportIds } from '../scope.js';
import { applyLeaveBalanceChange, ensureLeaveBalance } from '../lib/leaveBalance.js';
import { todayISO } from '../lib/dates.js';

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

// ------------------------------------------------------------ leave policies

export const leavePoliciesRouter = Router();
leavePoliciesRouter.use(requireAuth);

function validateLeavePolicy(body: unknown) {
  const b = (body ?? {}) as Record<string, unknown>;
  const errors: Record<string, string> = {};
  const leaveTypeId = str(b.leaveTypeId);
  const country = str(b.country);
  const entitlement = Number(b.entitlement);
  const creditFrequency = str(b.creditFrequency) || 'annual';
  const maxBalanceRaw = b.maxBalance;
  const maxBalance = maxBalanceRaw === null || maxBalanceRaw === undefined || maxBalanceRaw === '' ? null : Number(maxBalanceRaw);
  const allowCarryForward = b.allowCarryForward === true;
  const maxCarryForward = Number(b.maxCarryForward ?? 0);
  const effectiveDate = str(b.effectiveDate) || todayISO();
  const isActive = b.isActive !== false;
  if (!leaveTypeId) errors.leaveTypeId = 'Select a leave type.';
  if (!(COUNTRIES as readonly string[]).includes(country)) errors.country = 'Select a country.';
  if (!(entitlement >= 0 && entitlement <= 365)) errors.entitlement = 'Enter a number of days between 0 and 365.';
  if (!(CREDIT_FREQUENCIES as readonly string[]).includes(creditFrequency)) errors.creditFrequency = 'Select monthly or annual.';
  if (maxBalance !== null && !(maxBalance >= 0 && maxBalance <= 365)) errors.maxBalance = 'Enter a number of days between 0 and 365, or leave blank.';
  if (!(maxCarryForward >= 0 && maxCarryForward <= 365)) errors.maxCarryForward = 'Enter a number of days between 0 and 365.';
  if (!isISODate(effectiveDate)) errors.effectiveDate = 'Enter a valid date.';
  assertValid(errors);
  return { leaveTypeId, country: country as Country, entitlement, creditFrequency: creditFrequency as 'monthly' | 'annual', maxBalance, allowCarryForward, maxCarryForward, effectiveDate, isActive };
}

leavePoliciesRouter.get('/', async (_req, res) => {
  res.json(await loadLeavePolicies(currentUser(res).organisationId));
});

leavePoliciesRouter.post('/', requireRole('admin'), async (req, res) => {
  const user = currentUser(res);
  const p = validateLeavePolicy(req.body);
  const leaveType = await LeaveType.findOne({ organisationId: user.organisationId, _id: p.leaveTypeId }).lean();
  if (!leaveType) throw new HttpError(400, 'Unknown leave type.', { leaveTypeId: 'Unknown leave type.' });
  const doc = await LeavePolicy.create({ organisationId: user.organisationId, ...p, createdBy: user.id, updatedBy: user.id });
  res.status(201).json(toLeavePolicy(doc.toObject() as Parameters<typeof toLeavePolicy>[0]));
});

leavePoliciesRouter.put('/:id', requireRole('admin'), async (req, res) => {
  const user = currentUser(res);
  const id = assertId(req.params.id, 'Leave policy');
  const p = validateLeavePolicy(req.body);
  const doc = await LeavePolicy.findOneAndUpdate(
    { organisationId: user.organisationId, _id: id },
    { $set: { ...p, updatedBy: user.id } },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  if (!doc) throw new HttpError(404, 'Leave policy not found.');
  res.json(toLeavePolicy(doc as Parameters<typeof toLeavePolicy>[0]));
});

// ----------------------------------------------------------- leave balances

export const leaveBalancesRouter = Router();
leaveBalancesRouter.use(requireAuth);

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
  const year = Number(req.query.year) || new Date().getFullYear();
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
  const year = Number(b.year) || new Date().getFullYear();
  const amount = Number(b.amount);
  const reason = str(b.reason);

  const errors: Record<string, string> = {};
  if (!employeeId) errors.employeeId = 'Select an employee.';
  if (!leaveTypeId) errors.leaveTypeId = 'Select a leave type.';
  if (!Number.isFinite(amount) || amount === 0) errors.amount = 'Enter a non-zero number of days (positive to credit, negative to deduct).';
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
