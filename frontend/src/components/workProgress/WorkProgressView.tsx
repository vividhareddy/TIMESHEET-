import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, ListTodo, Users } from 'lucide-react';
import type { WorkStatus } from '@/types';
import type { WorkProgressEmployeeRow, WorkProgressProjectRow } from '@/types/api';
import { useAppData } from '@/context/AppDataContext';
import { useApiQuery, type ApiQuery } from '@/hooks/useApiQuery';
import { useTableState } from '@/hooks/useTableState';
import { workProgressService } from '@/services';
import { addDays, formatDate, todayISO } from '@/utils/date';
import { formatHours } from '@/utils/format';
import { Card } from '@/components/common/Card';
import { Tabs, PersonCell } from '@/components/common/Misc';
import { StatCard } from '@/components/common/StatCard';
import { StatusBadge } from '@/components/common/Badge';
import { FilterSelect, Input } from '@/components/forms/FormControls';
import { DataTable, type Column } from '@/components/tables/DataTable';
import { ErrorState, Spinner } from '@/components/common/StatusScreen';

type Tab = 'employees' | 'projects';

const STATUS_OPTIONS: Array<{ value: WorkStatus | 'all'; label: string }> = [
  { value: 'all', label: 'All statuses' },
  { value: 'not_started', label: 'Not Started' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'completed', label: 'Completed' },
  { value: 'blocked', label: 'Blocked' },
];

/**
 * Work Progress dashboard: summary cards and employee-wise / project-wise tables of the task updates
 * employees have submitted. `projectIds` scopes a manager to the projects they manage; omitted for the
 * org-wide admin view. Aggregated purely from GET /work-progress endpoints — never touches Timesheet data.
 */
export function WorkProgressView({ projectIds }: { projectIds?: string[] }) {
  const { employees, projects } = useAppData();
  const [from, setFrom] = useState(() => addDays(todayISO(), -29));
  const [to, setTo] = useState(() => todayISO());
  const [employeeId, setEmployeeId] = useState('all');
  const [projectId, setProjectId] = useState('all');
  const [status, setStatus] = useState<WorkStatus | 'all'>('all');
  const [tab, setTab] = useState<Tab>('employees');

  const scopeProjects = useMemo(() => projects.filter((p) => !projectIds || projectIds.includes(p.id)), [projects, projectIds]);
  const scopeEmployees = useMemo(() => [...employees].sort((a, b) => a.name.localeCompare(b.name)), [employees]);

  const filters = {
    from,
    to,
    employeeId: employeeId === 'all' ? undefined : employeeId,
    projectId: projectId === 'all' ? undefined : projectId,
    status: status === 'all' ? undefined : status,
  };

  const team = useApiQuery(() => workProgressService.team(filters), [from, to, employeeId, projectId, status]);
  const summary = useApiQuery(() => workProgressService.summary({ from, to, projectId: filters.projectId }), [from, to, projectId]);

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
        ]}
      />

      {tab === 'employees' && <EmployeeTab query={team} />}
      {tab === 'projects' && <ProjectTab rows={team.data} loading={team.loading} error={team.error} onRetry={team.reload} />}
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
        emptyDescription="Nobody has submitted an update for this period yet."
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
