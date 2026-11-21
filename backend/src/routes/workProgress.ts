/**
 * Team Work Progress: managers upload a consolidated CSV of per-employee/per-project daily task
 * updates, review a validation preview, then confirm the import. Entirely separate from Timesheet —
 * these records are informational task/activity updates and never feed into timesheet hours or
 * approvals. Reads are scoped the same way as the rest of the app (see scope.ts): associates see
 * only their own records, managers see their projects' records plus their team, admins see all.
 */
import { createHash, randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { withTransaction } from '../mongo.js';
import { currentUser, requireAuth, requireRole, type AuthUser } from '../auth.js';
import { HttpError, assertId, str } from '../http.js';
import { lockDoc } from '../data.js';
import { buildCsv } from '../lib/csv.js';
import { todayISO } from '../lib/dates.js';
import {
  REQUIRED_COLUMNS, missingColumns, naturalKey, parseCsv, validateRows,
  type ValidationContext, type EmployeeLookup, type ProjectLookup, type AllocationRange,
} from '../lib/workProgressValidation.js';
import { EmployeeModel, type EmployeeLean } from '../models/employee.js';
import { AllocationModel, Project } from '../models/project.js';
import {
  WorkProgressModel, UploadBatchModel, UploadRowModel,
  type UploadBatchStatus, type WorkStatus,
} from '../models/workProgress.js';
import { config } from '../config.js';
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
  nextDayPlan: string;
  uploadedBy: string;
  uploadBatchId: string;
  createdAt: string;
}

interface WorkProgressLean {
  _id: string;
  employeeId: string;
  employeeCodeSnapshot: string;
  employeeNameSnapshot: string;
  projectId: string;
  projectCodeSnapshot: string;
  workDate: string;
  taskTitle: string;
  workDescription: string;
  hoursSpent: number;
  workStatus: WorkStatus;
  blockers?: string;
  nextDayPlan?: string;
  uploadedBy: string;
  uploadBatchId: string;
  createdAt: Date;
}

const toRow = (d: WorkProgressLean, projectNameById: Map<string, string>): WorkProgressRow => ({
  id: d._id,
  employeeId: d.employeeId,
  employeeCode: d.employeeCodeSnapshot,
  employeeName: d.employeeNameSnapshot,
  projectId: d.projectId,
  projectCode: d.projectCodeSnapshot,
  projectName: projectNameById.get(d.projectId) ?? d.projectCodeSnapshot,
  workDate: d.workDate,
  taskTitle: d.taskTitle,
  workDescription: d.workDescription,
  hoursSpent: d.hoursSpent,
  workStatus: d.workStatus,
  blockers: d.blockers ?? '',
  nextDayPlan: d.nextDayPlan ?? '',
  uploadedBy: d.uploadedBy,
  uploadBatchId: d.uploadBatchId,
  createdAt: d.createdAt.toISOString(),
});

interface BatchLean {
  _id: string;
  fileName: string;
  uploadedBy: string;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  importedRows: number;
  failedRows: number;
  status: UploadBatchStatus;
  createdAt: Date;
  updatedAt: Date;
}

const toBatch = (d: BatchLean) => ({
  id: d._id,
  fileName: d.fileName,
  uploadedBy: d.uploadedBy,
  totalRows: d.totalRows,
  validRows: d.validRows,
  invalidRows: d.invalidRows,
  importedRows: d.importedRows,
  failedRows: d.failedRows,
  status: d.status,
  uploadedAt: d.createdAt.toISOString(),
  updatedAt: d.updatedAt.toISOString(),
});

interface RowLean {
  _id: string;
  rowNumber: number;
  status: string;
  data: unknown;
  errors: string[];
}

interface FlatRowData {
  employeeCode: string;
  employeeName: string;
  projectCode: string;
  workDate: string;
  taskTitle: string;
  workDescription: string;
  hoursSpent: number | null;
  workStatus: string | null;
  blockers: string;
  nextDayPlan: string;
}

/** Flattens a persisted preview row to the shape the frontend's upload/batch-detail views consume. */
function flattenRow(r: { rowNumber: number; status: string; data: unknown; errors: string[] }) {
  const d = r.data as FlatRowData;
  return {
    rowNumber: r.rowNumber,
    status: r.status,
    employeeId: d.employeeCode,
    employeeName: d.employeeName,
    projectCode: d.projectCode,
    workDate: d.workDate,
    taskTitle: d.taskTitle,
    workDescription: d.workDescription,
    hoursSpent: d.hoursSpent === null || d.hoursSpent === undefined ? '' : String(d.hoursSpent),
    workStatus: d.workStatus ?? '',
    blockers: d.blockers,
    nextDayPlan: d.nextDayPlan,
    errors: r.errors,
  };
}

// -------------------------------------------------------------- scoping

/** Filter applied to a list of work_progress rows for the signed-in user's role. */
async function applyScope<T extends { employeeId: string; projectId: string }>(user: AuthUser, rows: T[]): Promise<T[]> {
  if (user.systemRole === 'admin') return rows;
  if (user.systemRole === 'manager') {
    const [projects, team] = await Promise.all([managedProjectIds(user), teamEmployeeIds(user)]);
    return rows.filter((r) => projects.has(r.projectId) || team.has(r.employeeId) || r.employeeId === user.id);
  }
  return rows.filter((r) => r.employeeId === user.id);
}

function queryFilters(req: Request): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  const from = str(req.query.from);
  const to = str(req.query.to);
  const employeeId = str(req.query.employeeId);
  const projectId = str(req.query.projectId);
  const status = str(req.query.status);
  if (from || to) filter.workDate = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  if (employeeId) filter.employeeId = employeeId;
  if (projectId) filter.projectId = projectId;
  if (status) filter.workStatus = status;
  return filter;
}

// -------------------------------------------------------------- template

const TEMPLATE_ROWS: string[][] = [
  [...REQUIRED_COLUMNS],
  ['STX001', 'Rahul', 'STX-LMS-001', '2026-11-20', 'Course Dashboard', 'Completed dashboard API integration', '5', 'Completed', 'None', 'Begin testing'],
  ['STX002', 'Priya', 'STX-TS-001', '2026-11-20', 'Timesheet UI', 'Working on dashboard responsiveness', '4', 'In Progress', 'None', 'Complete responsive layout'],
  ['STX003', 'Kiran', 'STX-AI-001', '2026-11-20', 'AI Integration', 'Integration testing delayed', '3', 'Blocked', 'API credentials pending', 'Resume integration testing'],
];

/** GET /api/work-progress/template */
workProgressRouter.get('/template', requireRole('admin', 'manager'), (_req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="work-progress-template.csv"');
  res.send(buildCsv(TEMPLATE_ROWS));
});

// ---------------------------------------------------------------- upload

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!/\.csv$/i.test(file.originalname) && file.mimetype !== 'text/csv' && file.mimetype !== 'application/vnd.ms-excel') {
      cb(new Error('Please upload a .csv file.'));
      return;
    }
    cb(null, true);
  },
});

/** Runs multer, converting its errors into a plain HttpError(400) instead of a generic 500. */
function uploadSingle(req: Request, res: Response): Promise<Express.Multer.File> {
  return new Promise((resolve, reject) => {
    upload.single('file')(req, res, (err: unknown) => {
      if (err) {
        const message =
          err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE'
            ? 'The file is too large (maximum 2 MB).'
            : err instanceof Error
              ? err.message
              : 'Could not read the uploaded file.';
        reject(new HttpError(400, message));
        return;
      }
      if (!req.file) {
        reject(new HttpError(400, 'Please choose a CSV file to upload.'));
        return;
      }
      resolve(req.file);
    });
  });
}

function sanitizeFileName(name: string): string {
  const base = name.replace(/^.*[\\/]/, '');
  const cleaned = base.replace(/[^A-Za-z0-9 ._-]/g, '_').slice(0, 150).trim();
  return cleaned || 'upload.csv';
}

/** POST /api/work-progress/upload — multipart field "file"; returns a preview, nothing is imported yet. */
workProgressRouter.post('/upload', requireRole('admin', 'manager'), async (req, res, next: NextFunction) => {
  try {
    const user = currentUser(res);
    const file = await uploadSingle(req, res);
    const fileHash = createHash('sha256').update(file.buffer).digest('hex');

    // Idempotency: refuse to re-import a file that was already imported for this organisation.
    const duplicateUpload = await UploadBatchModel.findOne({
      organisationId: user.organisationId,
      fileHash,
      status: { $in: ['imported', 'partially_imported'] },
    })
      .select('fileName createdAt')
      .lean<{ fileName: string; createdAt: Date }>();
    if (duplicateUpload) {
      throw new HttpError(409, `This file was already uploaded and imported as "${duplicateUpload.fileName}" on ${duplicateUpload.createdAt.toISOString().slice(0, 10)}.`);
    }

    const { headers, rows: rawRows } = parseCsv(file.buffer);
    if (rawRows.length === 0) throw new HttpError(400, 'The CSV file has no data rows.');
    const missing = missingColumns(headers);
    if (missing.length) throw new HttpError(400, `Missing required column(s): ${missing.join(', ')}.`);

    const employeeCodes = [...new Set(rawRows.map((r) => (r.employee_id ?? '').trim().toUpperCase()).filter(Boolean))];
    const projectCodes = [...new Set(rawRows.map((r) => (r.project_code ?? '').trim().toUpperCase()).filter(Boolean))];

    const [employeeDocs, projectDocs] = await Promise.all([
      EmployeeModel.find({ organisationId: user.organisationId, employeeCode: { $in: employeeCodes } })
        .select('employeeCode name status')
        .lean<Pick<EmployeeLean, '_id' | 'employeeCode' | 'name' | 'status'>[]>(),
      Project.find({ organisationId: user.organisationId, code: { $in: projectCodes } })
        .select('code managerId status')
        .lean<{ _id: string; code: string; managerId: string; status: string }[]>(),
    ]);
    const employeesByCode = new Map<string, EmployeeLookup>(employeeDocs.map((e) => [e.employeeCode.toUpperCase(), { id: e._id, name: e.name, status: e.status }]));
    const projectsByCode = new Map<string, ProjectLookup>(projectDocs.map((p) => [p.code.toUpperCase(), { id: p._id, managerId: p.managerId, status: p.status }]));

    const employeeIds = [...new Set(employeeDocs.map((e) => e._id))];
    const projectIds = [...new Set(projectDocs.map((p) => p._id))];

    const [allocationDocs, existingDocs, allowedProjectIds] = await Promise.all([
      employeeIds.length && projectIds.length
        ? AllocationModel.find({ organisationId: user.organisationId, employeeId: { $in: employeeIds }, projectId: { $in: projectIds } })
            .select('employeeId projectId startDate endDate')
            .lean<{ employeeId: string; projectId: string; startDate: string; endDate: string }[]>()
        : Promise.resolve([]),
      employeeIds.length && projectIds.length
        ? WorkProgressModel.find({ organisationId: user.organisationId, employeeId: { $in: employeeIds }, projectId: { $in: projectIds } })
            .select('employeeId projectId workDate')
            .lean<{ employeeId: string; projectId: string; workDate: string }[]>()
        : Promise.resolve([]),
      user.systemRole === 'admin' ? Promise.resolve('all' as const) : managedProjectIds(user),
    ]);

    const allocations = new Map<string, AllocationRange[]>();
    for (const a of allocationDocs) {
      const key = `${a.employeeId}|${a.projectId}`;
      const list = allocations.get(key) ?? [];
      list.push({ startDate: a.startDate, endDate: a.endDate });
      allocations.set(key, list);
    }
    const existingKeys = new Set(existingDocs.map((d) => naturalKey(d.employeeId, d.projectId, d.workDate)));

    const ctx: ValidationContext = {
      employeesByCode,
      projectsByCode,
      allocations,
      existingKeys,
      allowedProjectIds,
      minHours: config.workProgress.minHours,
      maxHours: config.workProgress.maxHours,
      today: todayISO(),
    };
    const result = validateRows(rawRows, ctx);

    const batch = await UploadBatchModel.create({
      organisationId: user.organisationId,
      fileName: sanitizeFileName(file.originalname),
      fileHash,
      uploadedBy: user.id,
      totalRows: rawRows.length,
      validRows: result.validCount,
      invalidRows: result.invalidCount,
      importedRows: 0,
      failedRows: 0,
      status: 'pending_review',
    });
    await UploadRowModel.insertMany(
      result.rows.map((r) => ({ _id: randomUUID(), batchId: batch.id as string, rowNumber: r.rowNumber, status: r.status, data: r.data, errors: r.errors })),
    );

    res.status(201).json({
      batchId: batch.id as string,
      fileName: batch.fileName as string,
      totalRows: batch.totalRows as number,
      validRows: batch.validRows as number,
      invalidRows: batch.invalidRows as number,
      rows: result.rows.map(flattenRow),
    });
  } catch (err) {
    next(err);
  }
});

// --------------------------------------------------------------- confirm

/** POST /api/work-progress/batches/:id/confirm — imports the rows the preview marked valid. */
workProgressRouter.post('/batches/:id/confirm', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const id = assertId(req.params.id, 'Upload batch');

  const outcome = await withTransaction(async (session) => {
    const batch = await lockDoc<BatchLean & { organisationId: string }>(UploadBatchModel, { organisationId: user.organisationId, _id: id }, session);
    if (!batch) throw new HttpError(404, 'Upload batch not found.');
    if (user.systemRole !== 'admin' && batch.uploadedBy !== user.id) throw new HttpError(403, 'You can only confirm your own uploads.');
    if (batch.status !== 'pending_review') throw new HttpError(409, 'This batch has already been processed.');

    const rows = await UploadRowModel.find({ batchId: id }).session(session).lean<(RowLean & { data: Record<string, unknown> })[]>();
    let imported = 0;
    let failed = 0;
    const rowUpdates: { _id: string; status: string; errors: string[] }[] = [];
    const docsToInsert: Record<string, unknown>[] = [];

    for (const row of rows) {
      if (row.status !== 'valid') continue;
      const d = row.data as { employeeId: string; projectId: string; workDate: string; employeeCode: string; employeeName: string; projectCode: string; taskTitle: string; workDescription: string; hoursSpent: number; workStatus: WorkStatus; blockers: string; nextDayPlan: string };
      // Re-check under the lock: another confirm could have imported the same natural key since the preview.
      const clash = await WorkProgressModel.exists({ organisationId: user.organisationId, employeeId: d.employeeId, projectId: d.projectId, workDate: d.workDate }).session(session);
      if (clash) {
        failed++;
        rowUpdates.push({ _id: row._id, status: 'failed', errors: ['A work progress record for this employee, project and date was imported by another batch in the meantime.'] });
        continue;
      }
      docsToInsert.push({
        _id: randomUUID(),
        organisationId: user.organisationId,
        employeeId: d.employeeId,
        employeeCodeSnapshot: d.employeeCode,
        employeeNameSnapshot: d.employeeName,
        projectId: d.projectId,
        projectCodeSnapshot: d.projectCode,
        workDate: d.workDate,
        taskTitle: d.taskTitle,
        workDescription: d.workDescription,
        hoursSpent: d.hoursSpent,
        workStatus: d.workStatus,
        blockers: d.blockers,
        nextDayPlan: d.nextDayPlan,
        uploadedBy: user.id,
        uploadBatchId: id,
      });
      imported++;
      rowUpdates.push({ _id: row._id, status: 'imported', errors: [] });
    }

    if (docsToInsert.length) await WorkProgressModel.insertMany(docsToInsert, { session, ordered: true });
    if (rowUpdates.length) {
      await UploadRowModel.bulkWrite(
        rowUpdates.map((u) => ({ updateOne: { filter: { _id: u._id }, update: { $set: { status: u.status, errors: u.errors } } } })),
        { session },
      );
    }

    const finalStatus: UploadBatchStatus = failed > 0 ? (imported > 0 ? 'partially_imported' : 'failed') : 'imported';
    const updated = await UploadBatchModel.findOneAndUpdate(
      { _id: id },
      { $set: { importedRows: imported, failedRows: failed, status: finalStatus } },
      { session, returnDocument: 'after' },
    ).lean<BatchLean>();
    return { batch: updated!, imported, failed, skipped: batch.invalidRows };
  });

  res.json({ batchId: outcome.batch._id, imported: outcome.imported, failed: outcome.failed, skipped: outcome.skipped, status: outcome.batch.status });
});

// ------------------------------------------------------------- history

/** GET /api/work-progress/batches — manager sees own uploads; admin sees all in the organisation. */
workProgressRouter.get('/batches', requireRole('admin', 'manager'), async (_req, res) => {
  const user = currentUser(res);
  const filter: Record<string, unknown> = { organisationId: user.organisationId };
  if (user.systemRole !== 'admin') filter.uploadedBy = user.id;
  const docs = await UploadBatchModel.find(filter).sort({ createdAt: -1 }).lean<BatchLean[]>();
  const uploaderIds = [...new Set(docs.map((d) => d.uploadedBy))];
  const uploaders = uploaderIds.length
    ? await EmployeeModel.find({ _id: { $in: uploaderIds } }).select('name').lean<{ _id: string; name: string }[]>()
    : [];
  const nameById = new Map(uploaders.map((u) => [u._id, u.name]));
  res.json(docs.map((d) => ({ ...toBatch(d), uploadedByName: nameById.get(d.uploadedBy) ?? 'Unknown' })));
});

async function loadBatchOr404(user: AuthUser, id: string): Promise<BatchLean> {
  const batch = await UploadBatchModel.findOne({ organisationId: user.organisationId, _id: id }).lean<BatchLean>();
  if (!batch) throw new HttpError(404, 'Upload batch not found.');
  if (user.systemRole !== 'admin' && batch.uploadedBy !== user.id) throw new HttpError(403, 'You can only view your own uploads.');
  return batch;
}

/** GET /api/work-progress/batches/:id — batch detail + every parsed row. */
workProgressRouter.get('/batches/:id', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const id = assertId(req.params.id, 'Upload batch');
  const batch = await loadBatchOr404(user, id);
  const rows = await UploadRowModel.find({ batchId: id }).sort({ rowNumber: 1 }).lean<RowLean[]>();
  res.json({
    batchId: batch._id,
    fileName: batch.fileName,
    totalRows: batch.totalRows,
    validRows: batch.validRows,
    invalidRows: batch.invalidRows,
    rows: rows.map(flattenRow),
  });
});

/** GET /api/work-progress/batches/:id/errors.csv — invalid rows only, for the manager to fix and re-upload. */
workProgressRouter.get('/batches/:id/errors.csv', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const id = assertId(req.params.id, 'Upload batch');
  await loadBatchOr404(user, id);
  const rows = await UploadRowModel.find({ batchId: id, status: 'invalid' }).sort({ rowNumber: 1 }).lean<(RowLean & { data: Record<string, unknown> })[]>();
  const body = buildCsv([
    ['row_number', 'employee_id', 'project_code', 'work_date', 'errors'],
    ...rows.map((r) => [r.rowNumber, r.data.employeeCode ?? '', r.data.projectCode ?? '', r.data.workDate ?? '', r.errors.join('; ')]),
  ]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="work-progress-errors-${id}.csv"`);
  res.send(body);
});

// -------------------------------------------------------------- reading

/** Builds a projectId -> name map for the projects referenced by the given docs (one batched lookup). */
async function projectNameMap(organisationId: string, docs: { projectId: string }[]): Promise<Map<string, string>> {
  const ids = [...new Set(docs.map((d) => d.projectId))];
  if (!ids.length) return new Map();
  const projects = await Project.find({ organisationId, _id: { $in: ids } }).select('name').lean<{ _id: string; name: string }[]>();
  return new Map(projects.map((p) => [p._id, p.name]));
}

/** GET /api/work-progress/team?from=&to=&employeeId=&projectId=&status= */
workProgressRouter.get('/team', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const filter = { organisationId: user.organisationId, ...queryFilters(req) };
  const docs = await WorkProgressModel.find(filter).sort({ workDate: -1 }).lean<WorkProgressLean[]>();
  const scoped = await applyScope(user, docs.map((d) => ({ ...d, employeeId: d.employeeId, projectId: d.projectId })));
  const names = await projectNameMap(user.organisationId, scoped);
  res.json(scoped.map((d) => toRow(d, names)));
});

/** GET /api/work-progress/employee/:employeeId — the employee's own records, or a visible teammate's. */
workProgressRouter.get('/employee/:employeeId', async (req, res) => {
  const user = currentUser(res);
  const employeeId = assertId(req.params.employeeId, 'Employee');
  const scope = await visibleEmployeeIds(user);
  if (!canSee(scope, employeeId)) throw new HttpError(403, 'You cannot view this employee\'s work progress.');
  const filter = { organisationId: user.organisationId, employeeId, ...queryFilters(req) };
  const docs = await WorkProgressModel.find(filter).sort({ workDate: -1 }).lean<WorkProgressLean[]>();
  const names = await projectNameMap(user.organisationId, docs);
  res.json(docs.map((d) => toRow(d, names)));
});

/** GET /api/work-progress/project/:projectId — admins, or the project's own manager. */
workProgressRouter.get('/project/:projectId', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const projectId = assertId(req.params.projectId, 'Project');
  if (user.systemRole !== 'admin') {
    const project = await Project.findOne({ organisationId: user.organisationId, _id: projectId }).select('managerId').lean<{ managerId: string }>();
    if (!project || project.managerId !== user.id) throw new HttpError(403, 'You can only view progress for projects you manage.');
  }
  const filter = { organisationId: user.organisationId, projectId, ...queryFilters(req) };
  const docs = await WorkProgressModel.find(filter).sort({ workDate: -1 }).lean<WorkProgressLean[]>();
  const names = await projectNameMap(user.organisationId, docs);
  res.json(docs.map((d) => toRow(d, names)));
});

/** GET /api/work-progress/summary?from=&to= — summary-card counts + a per-status and per-day rollup. */
workProgressRouter.get('/summary', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const filter = { organisationId: user.organisationId, ...queryFilters(req) };
  const docs = await WorkProgressModel.find(filter).lean<WorkProgressLean[]>();
  const scoped = await applyScope(user, docs);

  const byStatus: Record<WorkStatus, number> = { not_started: 0, in_progress: 0, completed: 0, blocked: 0 };
  const byDate = new Map<string, { entries: number; hours: number }>();
  let totalHours = 0;
  const employeeIds = new Set<string>();
  for (const d of scoped) {
    byStatus[d.workStatus]++;
    totalHours += d.hoursSpent;
    employeeIds.add(d.employeeId);
    const day = byDate.get(d.workDate) ?? { entries: 0, hours: 0 };
    day.entries++;
    day.hours += d.hoursSpent;
    byDate.set(d.workDate, day);
  }

  res.json({
    teamMembers: employeeIds.size,
    completed: byStatus.completed,
    inProgress: byStatus.in_progress,
    blocked: byStatus.blocked,
    notStarted: byStatus.not_started,
    totalHours: Math.round(totalHours * 100) / 100,
    byDate: [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, v]) => ({ date, entries: v.entries, hours: Math.round(v.hours * 100) / 100 })),
  });
});

/** GET /api/work-progress/export?from=&to=&employeeId=&projectId=&status= */
workProgressRouter.get('/export', requireRole('admin', 'manager'), async (req, res) => {
  const user = currentUser(res);
  const filter = { organisationId: user.organisationId, ...queryFilters(req) };
  const docs = await WorkProgressModel.find(filter).sort({ workDate: -1 }).lean<WorkProgressLean[]>();
  const scoped = await applyScope(user, docs);
  const body = buildCsv([
    ['employee_id', 'employee_name', 'project_code', 'work_date', 'task_title', 'work_description', 'hours_spent', 'work_status', 'blockers', 'next_day_plan'],
    ...scoped.map((d) => [d.employeeCodeSnapshot, d.employeeNameSnapshot, d.projectCodeSnapshot, d.workDate, d.taskTitle, d.workDescription, d.hoursSpent, d.workStatus, d.blockers ?? '', d.nextDayPlan ?? '']),
  ]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="work-progress-export.csv"');
  res.send(body);
});
