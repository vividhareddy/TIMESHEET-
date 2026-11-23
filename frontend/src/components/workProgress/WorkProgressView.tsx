import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, Download, ListTodo, Upload, Users } from 'lucide-react';
import type { WorkStatus } from '@/types';
import type { WorkProgressBatchListItem, WorkProgressEmployeeRow, WorkProgressProjectRow, WorkProgressRow, WorkProgressUploadPreview } from '@/types/api';
import { useAppData } from '@/context/AppDataContext';
import { useToast } from '@/context/ToastContext';
import { useApiQuery, type ApiQuery } from '@/hooks/useApiQuery';
import { useTableState } from '@/hooks/useTableState';
import { workProgressService } from '@/services';
import { addDays, formatDate, formatDateTime, todayISO } from '@/utils/date';
import { formatHours } from '@/utils/format';
import { Card } from '@/components/common/Card';
import { Button } from '@/components/common/Button';
import { Tabs, PersonCell } from '@/components/common/Misc';
import { StatCard } from '@/components/common/StatCard';
import { StatusBadge } from '@/components/common/Badge';
import { FilterSelect, Input } from '@/components/forms/FormControls';
import { DataTable, type Column } from '@/components/tables/DataTable';
import { ErrorState, Spinner } from '@/components/common/StatusScreen';
import { Modal } from '@/components/common/Modal';
import { UploadWorkProgressModal } from './UploadWorkProgressModal';

type Tab = 'employees' | 'projects' | 'history';

const STATUS_OPTIONS: Array<{ value: WorkStatus | 'all'; label: string }> = [
  { value: 'all', label: 'All statuses' },
  { value: 'not_started', label: 'Not Started' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'completed', label: 'Completed' },
  { value: 'blocked', label: 'Blocked' },
];

/** Shared "task row" columns used by both the upload preview and a past batch's detail view. */
function rowCols(): Column<WorkProgressRow>[] {
  return [
    { key: 'row', header: '#', render: (r) => r.rowNumber },
    { key: 'employee', header: 'Employee', render: (r) => `${r.employeeId} — ${r.employeeName}` },
    { key: 'project', header: 'Project', render: (r) => r.projectCode },
    { key: 'date', header: 'Date', render: (r) => r.workDate },
    { key: 'task', header: 'Task', render: (r) => r.taskTitle },
    { key: 'hours', header: 'Hours', align: 'right', render: (r) => r.hoursSpent },
    {
      key: 'status',
      header: 'Row status',
      render: (r) =>
        r.status === 'valid' ? (
          <span className="inline-flex items-center gap-1 text-emerald-700">
            <CheckCircle2 className="h-3.5 w-3.5" /> Valid
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 text-rose-600">
            <AlertTriangle className="h-3.5 w-3.5" /> Invalid
          </span>
        ),
    },
    { key: 'errors', header: 'Errors', render: (r) => (r.errors.length ? <span className="text-rose-600">{r.errors.join('; ')}</span> : '—') },
  ];
}

/**
 * Work Progress dashboard: summary cards, employee-wise / project-wise tables and upload history.
 * `projectIds` scopes a manager to the projects they manage; omitted for the org-wide admin view.
 * Aggregated purely from GET /work-progress endpoints — never touches Timesheet data.
 */
export function WorkProgressView({ projectIds }: { projectIds?: string[] }) {
  const { employees, projects } = useAppData();
  const toast = useToast();
  const [from, setFrom] = useState(() => addDays(todayISO(), -29));
  const [to, setTo] = useState(() => todayISO());
  const [employeeId, setEmployeeId] = useState('all');
  const [projectId, setProjectId] = useState('all');
  const [status, setStatus] = useState<WorkStatus | 'all'>('all');
  const [tab, setTab] = useState<Tab>('employees');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  const scopeProjects = useMemo(() => projects.filter((p) => !projectIds || projectIds.includes(p.id)), [projects, projectIds]);
  const scopeEmployees = useMemo(() => [...employees].sort((a, b) => a.name.localeCompare(b.name)), [employees]);

  const filters = {
    from,
    to,
    employeeId: employeeId === 'all' ? undefined : employeeId,
    projectId: projectId === 'all' ? undefined : projectId,
    status: status === 'all' ? undefined : status,
  };

  const team = useApiQuery(() => workProgressService.team(filters), [from, to, employeeId, projectId, status, refreshKey]);
  const summary = useApiQuery(() => workProgressService.summary({ from, to, projectId: filters.projectId }), [from, to, projectId, refreshKey]);
  const history = useApiQuery(() => workProgressService.listBatches(), [refreshKey]);

  const refresh = () => setRefreshKey((k) => k + 1);

  const handleDownloadTemplate = async () => {
    try {
      await workProgressService.downloadTemplate();
    } catch (err) {
      toast.error('Could not download the template', err instanceof Error ? err.message : undefined);
    }
  };

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
          From
          <Input type="date" aria-label="From date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} className="h-9 w-[150px]" />
        </label>
        <label className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
          To
          <Input type="date" aria-label="To date" value={to} min={from} max={todayISO()} onChange={(e) => setTo(e.target.value)} className="h-9 w-[150px]" />
        </label>
        <FilterSelect
          label="Employee"
          value={employeeId}
          onChange={setEmployeeId}
          options={[{ value: 'all', label: 'All employees' }, ...scopeEmployees.map((e) => ({ value: e.id, label: e.name }))]}
        />
        {scopeProjects.length > 1 && (
          <FilterSelect
            label="Project"
            value={projectId}
            onChange={setProjectId}
            options={[{ value: 'all', label: 'All projects' }, ...scopeProjects.map((p) => ({ value: p.id, label: p.name }))]}
          />
        )}
        <FilterSelect label="Status" value={status} onChange={(v) => setStatus(v as WorkStatus | 'all')} options={STATUS_OPTIONS} />
        <div className="ml-auto flex flex-wrap gap-2">
          <Button variant="secondary" icon={Download} onClick={handleDownloadTemplate}>
            Download Template
          </Button>
          <Button icon={Upload} onClick={() => setUploadOpen(true)}>
            Upload CSV
          </Button>
        </div>
      </div>

      <div className="mb-5 grid grid-cols-2 gap-4 lg:grid-cols-5">
        <StatCard label="Team members" value={summary.data?.teamMembers ?? '—'} icon={Users} loading={!summary.data && !summary.error} />
        <StatCard label="Completed" value={summary.data?.completed ?? '—'} icon={CheckCircle2} tone="green" loading={!summary.data && !summary.error} />
        <StatCard label="In progress" value={summary.data?.inProgress ?? '—'} icon={Clock} tone="blue" loading={!summary.data && !summary.error} />
        <StatCard label="Blocked" value={summary.data?.blocked ?? '—'} icon={AlertTriangle} tone="red" loading={!summary.data && !summary.error} />
        <StatCard label="Reported hours" value={summary.data ? formatHours(summary.data.totalHours) : '—'} icon={ListTodo} tone="violet" loading={!summary.data && !summary.error} />
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        options={[
          { value: 'employees', label: 'Employee-wise' },
          { value: 'projects', label: 'Project-wise' },
          { value: 'history', label: 'Upload History' },
        ]}
      />

      {tab === 'employees' && <EmployeeTab query={team} />}
      {tab === 'projects' && <ProjectTab rows={team.data} loading={team.loading} error={team.error} onRetry={team.reload} />}
      {tab === 'history' && <HistoryTab query={history} />}

      <UploadWorkProgressModal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        onImported={() => {
          setUploadOpen(false);
          refresh();
        }}
      />
    </div>
  );
}

function EmployeeTab({ query }: { query: ApiQuery<WorkProgressEmployeeRow[]> }) {
  const table = useTableState(query.data ?? [], {
    searchText: (r) => `${r.employeeName} ${r.projectName} ${r.taskTitle}`,
    accessors: { employee: (r) => r.employeeName, date: (r) => r.workDate, hours: (r) => r.hoursSpent },
    initialSort: { key: 'date', direction: 'desc' },
  });
  const cols: Column<WorkProgressEmployeeRow>[] = [
    { key: 'employee', header: 'Employee', sortable: true, render: (r) => <PersonCell name={r.employeeName} /> },
    { key: 'project', header: 'Project', render: (r) => r.projectName },
    { key: 'task', header: 'Task', render: (r) => <span className="font-medium text-slate-800">{r.taskTitle}</span> },
    { key: 'date', header: 'Date', sortable: true, render: (r) => formatDate(r.workDate) },
    { key: 'hours', header: 'Hours', align: 'right', sortable: true, render: (r) => formatHours(r.hoursSpent) },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.workStatus} /> },
    { key: 'blockers', header: 'Blockers', render: (r) => r.blockers || '—' },
    { key: 'plan', header: 'Next-day plan', render: (r) => r.nextDayPlan || '—' },
  ];
  if (query.error) {
    return (
      <Card>
        <ErrorState title="Unable to load progress" message={query.error} onRetry={query.reload} />
      </Card>
    );
  }
  if (!query.data) {
    return (
      <Card>
        <div className="flex justify-center py-16">
          <Spinner label="Loading progress…" />
        </div>
      </Card>
    );
  }
  return (
    <Card>
      <DataTable
        columns={cols}
        rows={table.rows}
        rowKey={(r) => r.id}
        sort={table.sort}
        onSort={table.toggleSort}
        emptyTitle="No work progress records"
        emptyDescription="Upload a CSV or adjust the filters above."
      />
    </Card>
  );
}

function ProjectTab({ rows, loading, error, onRetry }: { rows?: WorkProgressEmployeeRow[]; loading: boolean; error: string | null; onRetry: () => void }) {
  const aggregated = useMemo<WorkProgressProjectRow[]>(() => {
    if (!rows) return [];
    const byProject = new Map<string, { projectName: string; employeeIds: Set<string>; completed: number; inProgress: number; blocked: number; hoursSpent: number }>();
    for (const r of rows) {
      const entry = byProject.get(r.projectId) ?? { projectName: r.projectName, employeeIds: new Set<string>(), completed: 0, inProgress: 0, blocked: 0, hoursSpent: 0 };
      entry.employeeIds.add(r.employeeId);
      entry.hoursSpent += r.hoursSpent;
      if (r.workStatus === 'completed') entry.completed += 1;
      else if (r.workStatus === 'in_progress') entry.inProgress += 1;
      else if (r.workStatus === 'blocked') entry.blocked += 1;
      byProject.set(r.projectId, entry);
    }
    return [...byProject.entries()].map(([projectId, v]) => ({
      projectId,
      projectName: v.projectName,
      employees: v.employeeIds.size,
      completed: v.completed,
      inProgress: v.inProgress,
      blocked: v.blocked,
      hoursSpent: v.hoursSpent,
    }));
  }, [rows]);
  const table = useTableState(aggregated, { accessors: { name: (r) => r.projectName, hours: (r) => r.hoursSpent } });
  const cols: Column<WorkProgressProjectRow>[] = [
    { key: 'name', header: 'Project', sortable: true, render: (r) => <span className="font-medium text-slate-800">{r.projectName}</span> },
    { key: 'employees', header: 'Employees', align: 'right', render: (r) => r.employees },
    { key: 'completed', header: 'Completed', align: 'right', render: (r) => r.completed },
    { key: 'inProgress', header: 'In Progress', align: 'right', render: (r) => r.inProgress },
    { key: 'blocked', header: 'Blocked', align: 'right', render: (r) => r.blocked },
    { key: 'hours', header: 'Hours', align: 'right', sortable: true, render: (r) => formatHours(r.hoursSpent) },
  ];
  if (error) {
    return (
      <Card>
        <ErrorState title="Unable to load progress" message={error} onRetry={onRetry} />
      </Card>
    );
  }
  if (!rows && loading) {
    return (
      <Card>
        <div className="flex justify-center py-16">
          <Spinner label="Loading progress…" />
        </div>
      </Card>
    );
  }
  return (
    <Card>
      <DataTable columns={cols} rows={table.rows} rowKey={(r) => r.projectId} sort={table.sort} onSort={table.toggleSort} emptyTitle="No project activity in this period" />
    </Card>
  );
}

function HistoryTab({ query }: { query: ApiQuery<WorkProgressBatchListItem[]> }) {
  const [selected, setSelected] = useState<WorkProgressBatchListItem | null>(null);
  const cols: Column<WorkProgressBatchListItem>[] = [
    { key: 'fileName', header: 'Filename', render: (r) => r.fileName },
    { key: 'uploadedByName', header: 'Uploaded by', render: (r) => r.uploadedByName },
    { key: 'uploadedAt', header: 'Uploaded', render: (r) => formatDateTime(r.uploadedAt) },
    { key: 'totalRows', header: 'Total', align: 'right', render: (r) => r.totalRows },
    { key: 'importedRows', header: 'Imported', align: 'right', render: (r) => r.importedRows },
    { key: 'failedRows', header: 'Failed / Invalid', align: 'right', render: (r) => r.invalidRows + r.failedRows },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
    {
      key: 'actions',
      header: '',
      render: (r) => (
        <Button size="sm" variant="secondary" onClick={() => setSelected(r)}>
          View details
        </Button>
      ),
    },
  ];
  return (
    <>
      <Card>
        {query.error ? (
          <ErrorState title="Unable to load upload history" message={query.error} onRetry={query.reload} />
        ) : !query.data ? (
          <div className="flex justify-center py-16">
            <Spinner label="Loading history…" />
          </div>
        ) : (
          <DataTable columns={cols} rows={query.data} rowKey={(r) => r.id} emptyTitle="No uploads yet" emptyDescription="Uploaded CSV files will appear here." />
        )}
      </Card>
      {selected && <BatchDetailModal batch={selected} onClose={() => setSelected(null)} />}
    </>
  );
}

function BatchDetailModal({ batch, onClose }: { batch: WorkProgressBatchListItem; onClose: () => void }) {
  const toast = useToast();
  const detail = useApiQuery<WorkProgressUploadPreview>(() => workProgressService.getBatch(batch.id), [batch.id]);
  const cols = useMemo(() => rowCols(), []);

  const handleDownloadErrors = async () => {
    try {
      await workProgressService.downloadErrors(batch.id);
    } catch (err) {
      toast.error('Could not download the error report', err instanceof Error ? err.message : undefined);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={batch.fileName}
      description={`Uploaded ${formatDateTime(batch.uploadedAt)} by ${batch.uploadedByName}`}
      size="xl"
      footer={
        <>
          {batch.invalidRows > 0 && (
            <Button variant="secondary" icon={Download} onClick={handleDownloadErrors}>
              Download error report
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      {detail.error ? (
        <ErrorState title="Unable to load this batch" message={detail.error} onRetry={detail.reload} />
      ) : !detail.data ? (
        <div className="flex justify-center py-10">
          <Spinner label="Loading…" />
        </div>
      ) : (
        <DataTable
          columns={cols}
          rows={detail.data.rows}
          rowKey={(r) => String(r.rowNumber)}
          rowClassName={(r) => (r.status === 'invalid' ? 'bg-rose-50/60' : undefined)}
          emptyTitle="No rows in this batch"
        />
      )}
    </Modal>
  );
}
