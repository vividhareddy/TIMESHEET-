/**
 * Work Progress: read-only views over employees' day-to-day task updates, which live inside their
 * timesheet entries (see models/timesheet.ts's `tasks`). There is no separate write path any more —
 * tasks are created, edited and deleted through the timesheet save endpoints (routes/timesheets.ts);
 * these routes only flatten and scope that same task data for the manager/admin dashboard and the
 * chatbot's progress queries, so there is exactly one progress data source. Reads are scoped the same
 * way as the rest of the app (see scope.ts): associates see only their own records, managers see their
 * projects' records plus their team, admins see all.
 */
import { Router } from 'express';
import { currentUser, requireAuth, requireRole, type AuthUser } from '../auth.js';
import { HttpError, assertId, isISODate, str } from '../http.js';
import { fetchTimesheets, loadEmployees } from '../data.js';
import { Project } from '../models/project.js';
import { WORK_STATUSES, type WorkStatus } from '../models/workProgress.js';
import { addDays } from '../lib/dates.js';
import { managedProjectIds, teamEmployeeIds, visibleEmployeeIds, canSee } from '../scope.js';

export const workProgressRouter = Router();
workProgressRouter.use(requireAuth);

// ------------------------------------------------------------------ shapes

interface WorkProgressRow {
  id: string;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  projectId: string;
  projectCode: string;
  projectName: string;
  workDate: string;
  taskTitle: string;
  workDescription: string;
  hoursSpent: number;
  workStatus: WorkStatus;
  blockers: string;
  createdAt: string;
}

interface Filters {
  from?: string;
  to?: string;
  employeeId?: string;
  projectId?: string;
  status?: string;
}

function parseFilters(req: { query: Record<string, unknown> }): Filters {
  const from = str(req.query.from);
  const to = str(req.query.to);
  if (from && !isISODate(from)) throw new HttpError(400, 'from must be a date (YYYY-MM-DD).');
  if (to && !isISODate(to)) throw new HttpError(400, 'to must be a date (YYYY-MM-DD).');
  // A reversed range or an unknown status would otherwise just return nothing, which reads as "no work done".
  if (from && to && from > to) throw new HttpError(400, 'from must be on or before to.');
  const employeeId = str(req.query.employeeId);
  const projectId = str(req.query.projectId);
  const status = str(req.query.status);
  if (status && !(WORK_STATUSES as readonly string[]).includes(status)) {
    throw new HttpError(400, `status must be one of: ${WORK_STATUSES.join(', ')}.`);
  }
  return {
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(employeeId ? { employeeId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(status ? { status } : {}),
  };
}

/** Flattens every matching timesheet's `entries[].tasks[]` into Work Progress rows for one organisation. */
async function loadRows(org: string, f: Filters): Promise<WorkProgressRow[]> {
  // Timesheets are filtered by weekStart, so a week whose start precedes `from` is still fetched when
  // one of its days could fall on/after `from`; the exact per-task date filter below does the rest.
  const weekFrom = f.from ? addDays(f.from, -6) : undefined;
  const timesheets = await fetchTimesheets(org, {
    ...(f.employeeId ? { employeeIds: [f.employeeId] } : {}),
    ...(weekFrom ? { from: weekFrom } : {}),
    ...(f.to ? { to: f.to } : {}),
  });
  if (!timesheets.length) return [];

  const [employees, projects] = await Promise.all([
    loadEmployees(org),
    Project.find({ organisationId: org }).select('code name').lean<Array<{ _id: string; code: string; name: string }>>(),
  ]);
  const projectById = new Map(projects.map((p) => [p._id, p]));

  const rows: WorkProgressRow[] = [];
  for (const ts of timesheets) {
    const emp = employees.get(ts.employeeId);
    if (!emp) continue;
    for (const entry of ts.entries) {
      if (f.projectId && entry.projectId !== f.projectId) continue;
      const project = projectById.get(entry.projectId);
      if (!project) continue;
      for (const task of entry.tasks) {
        if (f.status && task.status !== f.status) continue;
        const workDate = addDays(ts.weekStart, task.day);
        if (f.from && workDate < f.from) continue;
        if (f.to && workDate > f.to) continue;
        rows.push({
          id: task.id,
          employeeId: emp.id,
          employeeCode: emp.employeeCode,
          employeeName: emp.name,
          projectId: project._id,
          projectCode: project.code,
          projectName: project.name,
          workDate,
          taskTitle: task.title,
          workDescription: task.description,
          hoursSpent: task.hoursSpent,
          workStatus: task.status as WorkStatus,
          blockers: task.blockers,
          createdAt: ts.updatedAt,
        });
      }
    }
  }
  rows.sort((a, b) => b.workDate.localeCompare(a.workDate));
  return rows;
}

/** Filter applied to a list of flattened rows for the signed-in user's role. */
async function applyScope(user: AuthUser, rows: WorkProgressRow[]): Promise<WorkProgressRow[]> {
  if (user.systemRole === 'admin') return rows;
  if (user.systemRole === 'manager') {
    const [projects, team] = await Promise.all([managedProjectIds(user), teamEmployeeIds(user)]);
    return rows.filter((r) => projects.has(r.projectId) || team.has(r.employeeId) || r.employeeId === user.id);
  }
  return rows.filter((r) => r.employeeId === user.id);
}

// -------------------------------------------------------------- reading

/** GET /api/work-progress/team?from=&to=&employeeId=&projectId=&status= */
workProgressRouter.get('/team', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const rows = await loadRows(user.organisationId, parseFilters(req));
  res.json(await applyScope(user, rows));
});

/** GET /api/work-progress/employee/:employeeId — the employee's own records, or a visible teammate's. */
workProgressRouter.get('/employee/:employeeId', async (req, res) => {
  const user = currentUser(res);
  const employeeId = assertId(req.params.employeeId, 'Employee');
  const scope = await visibleEmployeeIds(user);
  if (!canSee(scope, employeeId)) throw new HttpError(403, 'You cannot view this employee\'s work progress.');
  const rows = await loadRows(user.organisationId, { ...parseFilters(req), employeeId });
  res.json(rows);
});

/** GET /api/work-progress/project/:projectId — admins, or the project's own manager. */
workProgressRouter.get('/project/:projectId', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const projectId = assertId(req.params.projectId, 'Project');
  if (user.systemRole !== 'admin') {
    const project = await Project.findOne({ organisationId: user.organisationId, _id: projectId }).select('managerId').lean<{ managerId: string }>();
    if (!project || project.managerId !== user.id) throw new HttpError(403, 'You can only view progress for projects you manage.');
  }
  const rows = await loadRows(user.organisationId, { ...parseFilters(req), projectId });
  res.json(rows);
});

/** GET /api/work-progress/summary?from=&to= — summary-card counts for the current filters/scope. */
workProgressRouter.get('/summary', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const rows = await loadRows(user.organisationId, parseFilters(req));
  const scoped = await applyScope(user, rows);

  const byStatus: Record<WorkStatus, number> = { not_started: 0, in_progress: 0, completed: 0, blocked: 0 };
  let totalHours = 0;
  const employeeIds = new Set<string>();
  for (const d of scoped) {
    byStatus[d.workStatus]++;
    totalHours += d.hoursSpent;
    employeeIds.add(d.employeeId);
  }

  res.json({
    teamMembers: employeeIds.size,
    completed: byStatus.completed,
    inProgress: byStatus.in_progress,
    blocked: byStatus.blocked,
    notStarted: byStatus.not_started,
    totalHours: Math.round(totalHours * 100) / 100,
  });
});
