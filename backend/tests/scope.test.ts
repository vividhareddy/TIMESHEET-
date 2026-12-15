import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '../src/auth.js';

const mocks = vi.hoisted(() => ({
  projectDistinct: vi.fn(),
  employeeDistinct: vi.fn(),
  allocationDistinct: vi.fn(),
}));

vi.mock('../src/models/employee.js', () => ({
  EmployeeModel: { distinct: mocks.employeeDistinct },
}));

vi.mock('../src/models/project.js', () => ({
  Project: { distinct: mocks.projectDistinct },
  AllocationModel: { distinct: mocks.allocationDistinct },
}));

const { managedProjectIds, directReportIds, teamEmployeeIds, visibleEmployeeIds, canSee, leaveTeammateIds } =
  await import('../src/scope.js');

function chainable(result: unknown) {
  return { session: vi.fn(() => Promise.resolve(result)) };
}

function user(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: 'emp-1', organisationId: 'org-1', employeeCode: 'EMP0001', name: 'Jordan Rivers', email: 'jordan@example.com',
    phone: '', department: '', designation: '', workLocation: '', country: 'US', calendarId: 'cal-1',
    managerId: null, systemRole: 'associate', status: 'active', weeklyCapacity: 40, joinDate: '2026-01-01',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.resetAllMocks();
});

describe('managedProjectIds', () => {
  it('returns the distinct project ids managed by the user, scoped to their organisation', async () => {
    mocks.projectDistinct.mockReturnValue(chainable(['proj-1', 'proj-2']));
    const result = await managedProjectIds(user({ id: 'manager-1', organisationId: 'org-1' }));
    expect(mocks.projectDistinct).toHaveBeenCalledWith('_id', { organisationId: 'org-1', managerId: 'manager-1' });
    expect(result).toEqual(new Set(['proj-1', 'proj-2']));
  });

  it('returns an empty set when the user manages no projects', async () => {
    mocks.projectDistinct.mockReturnValue(chainable([]));
    expect(await managedProjectIds(user())).toEqual(new Set());
  });

  it('runs inside the given transaction session', async () => {
    const query = chainable([]);
    mocks.projectDistinct.mockReturnValue(query);
    const session = {} as never;
    await managedProjectIds(user(), session);
    expect(query.session).toHaveBeenCalledWith(session);
  });
});

describe('directReportIds', () => {
  it('returns the distinct employee ids reporting to the user', async () => {
    mocks.employeeDistinct.mockReturnValue(chainable(['report-1']));
    const result = await directReportIds(user({ id: 'manager-1', organisationId: 'org-1' }));
    expect(mocks.employeeDistinct).toHaveBeenCalledWith('_id', { organisationId: 'org-1', managerId: 'manager-1' });
    expect(result).toEqual(new Set(['report-1']));
  });
});

describe('teamEmployeeIds', () => {
  it('combines allocated employees on managed projects with direct reports, excluding the user', async () => {
    mocks.projectDistinct.mockReturnValue(chainable(['proj-1']));
    mocks.employeeDistinct.mockReturnValue(chainable(['report-1']));
    mocks.allocationDistinct.mockReturnValue(chainable(['alloc-1', 'manager-1']));
    const result = await teamEmployeeIds(user({ id: 'manager-1', organisationId: 'org-1' }));
    expect(mocks.allocationDistinct).toHaveBeenCalledWith('employeeId', expect.objectContaining({
      organisationId: 'org-1', projectId: { $in: ['proj-1'] },
    }));
    // manager-1 is the user's own id and must never appear in their own team.
    expect(result).toEqual(new Set(['alloc-1', 'report-1']));
  });

  it('skips the allocation query entirely when the user manages no projects', async () => {
    mocks.projectDistinct.mockReturnValue(chainable([]));
    mocks.employeeDistinct.mockReturnValue(chainable(['report-1']));
    const result = await teamEmployeeIds(user({ id: 'manager-1' }));
    expect(mocks.allocationDistinct).not.toHaveBeenCalled();
    expect(result).toEqual(new Set(['report-1']));
  });
});

describe('visibleEmployeeIds', () => {
  it('returns "all" for an admin', async () => {
    expect(await visibleEmployeeIds(user({ systemRole: 'admin' }))).toBe('all');
    expect(mocks.employeeDistinct).not.toHaveBeenCalled();
  });

  it('returns the user plus their team for a manager', async () => {
    mocks.projectDistinct.mockReturnValue(chainable([]));
    mocks.employeeDistinct.mockReturnValue(chainable(['report-1']));
    const result = await visibleEmployeeIds(user({ id: 'manager-1', systemRole: 'manager' }));
    expect(result).toEqual(new Set(['manager-1', 'report-1']));
  });

  it('returns only the user for an associate', async () => {
    const result = await visibleEmployeeIds(user({ id: 'assoc-1', systemRole: 'associate' }));
    expect(result).toEqual(new Set(['assoc-1']));
    expect(mocks.employeeDistinct).not.toHaveBeenCalled();
  });
});

describe('canSee', () => {
  it('is true for any id when the scope is "all"', () => {
    expect(canSee('all', 'anyone')).toBe(true);
  });

  it('is true only for ids within the scope set', () => {
    const scope = new Set(['emp-1', 'emp-2']);
    expect(canSee(scope, 'emp-1')).toBe(true);
    expect(canSee(scope, 'emp-3')).toBe(false);
  });
});

describe('leaveTeammateIds', () => {
  it('combines project peers and manager/report relations, excluding the user and inactive employees', async () => {
    mocks.allocationDistinct
      .mockReturnValueOnce(chainable(['proj-1'])) // myProjects
      .mockReturnValueOnce(chainable(['peer-1', 'emp-1'])); // projectPeers
    mocks.employeeDistinct
      .mockReturnValueOnce(chainable(['report-1'])) // related (managerId: user.id, or manager/peer-manager)
      .mockReturnValueOnce(chainable(['peer-1', 'report-1'])); // active filter

    const result = await leaveTeammateIds(user({ id: 'emp-1', organisationId: 'org-1', managerId: 'boss-1' }), '2026-01-01', '2026-01-07');

    expect(mocks.allocationDistinct).toHaveBeenNthCalledWith(1, 'projectId', expect.objectContaining({
      organisationId: 'org-1', employeeId: 'emp-1',
    }));
    expect(mocks.employeeDistinct).toHaveBeenNthCalledWith(1, '_id', expect.objectContaining({
      organisationId: 'org-1',
      $or: [{ managerId: 'emp-1' }, { managerId: 'boss-1' }, { _id: 'boss-1' }],
    }));
    expect(result).toEqual(new Set(['peer-1', 'report-1']));
  });

  it('omits the manager/own-manager clauses when the user has no manager', async () => {
    mocks.allocationDistinct.mockReturnValue(chainable([]));
    mocks.employeeDistinct.mockReturnValueOnce(chainable([])).mockReturnValueOnce(chainable([]));
    await leaveTeammateIds(user({ id: 'emp-1', managerId: null }), '2026-01-01', '2026-01-07');
    expect(mocks.employeeDistinct).toHaveBeenNthCalledWith(1, '_id', expect.objectContaining({
      $or: [{ managerId: 'emp-1' }],
    }));
  });

  it('returns an empty set without an active-employee lookup when there are no candidates', async () => {
    mocks.allocationDistinct.mockReturnValue(chainable([]));
    mocks.employeeDistinct.mockReturnValue(chainable([]));
    const result = await leaveTeammateIds(user({ id: 'emp-1' }), '2026-01-01', '2026-01-07');
    expect(result).toEqual(new Set());
    expect(mocks.employeeDistinct).toHaveBeenCalledTimes(1);
  });

  it('never includes the user even if they appear among the candidates', async () => {
    mocks.allocationDistinct.mockReturnValueOnce(chainable([])).mockReturnValueOnce(chainable(['emp-1']));
    mocks.employeeDistinct.mockReturnValueOnce(chainable(['emp-1'])).mockReturnValueOnce(chainable(['emp-1']));
    const result = await leaveTeammateIds(user({ id: 'emp-1' }), '2026-01-01', '2026-01-07');
    expect(result).toEqual(new Set());
  });

  it('filters the final candidate list down to active employees only', async () => {
    mocks.allocationDistinct.mockReturnValueOnce(chainable([])).mockReturnValueOnce(chainable([]));
    mocks.employeeDistinct
      .mockReturnValueOnce(chainable(['report-1', 'report-2']))
      .mockReturnValueOnce(chainable(['report-1']));
    const result = await leaveTeammateIds(user({ id: 'emp-1' }), '2026-01-01', '2026-01-07');
    expect(mocks.employeeDistinct).toHaveBeenNthCalledWith(2, '_id', expect.objectContaining({ status: 'active' }));
    expect(result).toEqual(new Set(['report-1']));
  });
});
