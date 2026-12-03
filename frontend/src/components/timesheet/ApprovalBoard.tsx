import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { usePendingApprovalWeeks } from '@/context/PendingApprovalWeeksContext';
import { groupByWeek } from '@/utils/approvalWeeks';
import { Check, CheckCheck, Eye, Pencil, Undo2, X } from 'lucide-react';
import type { EntryStatus } from '@/types';
import type { ApprovalItem, ApprovalItemRef, ReviewAction } from '@/types/api';
import { useAppData } from '@/context/AppDataContext';
import { useLookups, useReferenceData } from '@/hooks/useLookups';
import { useTableState } from '@/hooks/useTableState';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { useApiQuery } from '@/hooks/useApiQuery';
import { approvalService } from '@/services';
import { formatWeekRange, DAY_SHORT } from '@/utils/date';
import { cn, formatHours, percent, sum } from '@/utils/format';
import { deriveTimesheetStatus } from '@/utils/timesheet';
import { Card } from '@/components/common/Card';
import { DataTable, TableToolbar, type Column } from '@/components/tables/DataTable';
import { Segmented, PersonCell, ProjectDot, InfoRow, Alert } from '@/components/common/Misc';
import { StatusBadge } from '@/components/common/Badge';
import { Button, IconButton } from '@/components/common/Button';
import { SearchInput, FilterSelect } from '@/components/forms/FormControls';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { Modal } from '@/components/common/Modal';
import { ErrorState, Spinner } from '@/components/common/StatusScreen';
import { activityKinds, activityStyles } from './ActivityCategories';
import { HoursTable } from './HoursTable';
import { ApprovalHistory } from './ApprovalHistory';
import { ModifyHoursModal } from './ModifyHoursModal';
import { TaskSummaryList } from './TaskSummaryList';

type StatusFilter = Exclude<EntryStatus, 'draft'> | 'all';
const STATUS_TABS: StatusFilter[] = ['pending', 'returned', 'rejected', 'approved', 'all'];

interface ApprovalBoardProps {
  /** Projects offered in the project filter (manager: own projects; admin: omit for all). The API enforces scope. */
  projectIds?: string[];
  groupWeeks?: boolean;
}

const ref = (i: ApprovalItem): ApprovalItemRef => i.activity
  ? { timesheetId: i.timesheetId, entryId: i.activity.entryId }
  : { timesheetId: i.timesheetId, projectId: i.project.id };
const activityKind = (item: ApprovalItem) => item.activity?.activityKind ?? 'project';

export function ApprovalBoard({ projectIds, groupWeeks = false }: ApprovalBoardProps) {
  const { projects, reviewEntries, modifyEntryHours, policy } = useAppData();
  const { calendar } = useLookups();
  const { refresh: refreshPendingWeeks } = usePendingApprovalWeeks();
  const [params, setParams] = useSearchParams();
  const openWeekId = groupWeeks ? params.get('timesheetId') : null;
  const openWeekStart = groupWeeks ? params.get('weekStart') : null;
  useEffect(() => { if (groupWeeks) refreshPendingWeeks(); }, [groupWeeks, refreshPendingWeeks]);
  const lookups = useReferenceData();
  const { busy, run } = useAsyncAction();
  const [status, setStatus] = useState<StatusFilter>('pending');
  const [projectFilter, setProjectFilter] = useState('all');
  const [weekFilter, setWeekFilter] = useState('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [viewingWeek, setViewingWeek] = useState<ApprovalItem | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [action, setAction] = useState<{ type: ReviewAction | 'bulk' | 'reject_all'; items: ApprovalItem[] } | null>(null);
  const [modifying, setModifying] = useState<ApprovalItem | null>(null);

  const query = useApiQuery(() => approvalService.list({ status: 'all', projectId: projectFilter === 'all' ? undefined : projectFilter }), [projectFilter]);
  const allItems = useMemo(() => query.data ?? [], [query.data]);
  const selectedWeekId = openWeekId ?? viewingWeek?.timesheetId;
  const selectedWeekStart = openWeekStart ?? viewingWeek?.weekStart;
  const weeklyQuery = useApiQuery(async () => {
    if (!selectedWeekId || !selectedWeekStart) return [];
    const items = await approvalService.list({ status: 'all', weekStart: selectedWeekStart });
    return items.filter((item) => item.timesheetId === selectedWeekId);
  }, [selectedWeekId, selectedWeekStart]);
  const closeWeek = () => {
    setViewingWeek(null);
    if (!openWeekId) return;
    const next = new URLSearchParams(params);
    next.delete('timesheetId');
    next.delete('weekStart');
    setParams(next, { replace: true });
  };


  const counts = useMemo(() => {
    const count = (rows: ApprovalItem[]) => groupWeeks ? groupByWeek(rows).length : rows.length;
    return Object.fromEntries(STATUS_TABS.map((value) => [value, count(allItems.filter((i) => value === 'all' || i.entry.status === value))]));
  }, [allItems, groupWeeks]);

  const weeks = useMemo(() => [...new Set(allItems.map((i) => i.weekStart))].sort().reverse(), [allItems]);
  const filtered = useMemo(
    () => allItems.filter((i) => (status === 'all' || i.entry.status === status) && (weekFilter === 'all' || i.weekStart === weekFilter)),
    [allItems, status, weekFilter],
  );

  const table = useTableState(filtered, {
    searchText: (i) => `${i.employee.name} ${i.project.name} ${i.activity?.description ?? ''} ${i.entry.tasks.map((t) => `${t.title} ${t.description}`).join(' ')}`,
    accessors: { employee: (i) => i.employee.name, project: (i) => i.project.name, week: (i) => i.weekStart, total: (i) => groupWeeks ? i.timesheetTotal : i.total },
  });

  const filterProjects = projects.filter((p) => !projectIds || projectIds.includes(p.id));
  const hasWeekend = filtered.some((i) => i.entry.hours[5] + i.entry.hours[6] > 0);
  const reviewItem = allItems.find((i) => i.id === reviewing) ?? null;

  const doReview = async (type: ReviewAction, items: ApprovalItem[], comment?: string) => {
    const ok = await run(() => reviewEntries(items.map(ref), type, comment), {
      title: type === 'approved' ? `${items.length} entr${items.length === 1 ? 'y' : 'ies'} approved` : type === 'returned' ? 'Returned for correction' : `${items.length} entr${items.length === 1 ? 'y' : 'ies'} rejected`,
      message: items.length === 1 ? `${items[0].employee.name} · ${items[0].project.name} · ${formatWeekRange(items[0].weekStart)}` : undefined,
    });
    // Always re-read from the API so the list reflects server state (even after a conflict).
    query.reload();
    if (selectedWeekId) weeklyQuery.reload();
    if (ok) {
      setAction(null);
      setSelected(new Set());
      setReviewing(null);
    }
  };

  const columns: Column<ApprovalItem>[] = [
    { key: 'employee', header: 'Employee', sortable: true, render: (i) => <PersonCell name={i.employee.name} sub={i.employee.designation} /> },
    {
      key: 'project',
      header: 'Project',
      sortable: true,
      render: (i) => (
        <span className="flex items-center gap-2 whitespace-nowrap">
          <ProjectDot color={i.project.color} /> {i.project.name}
        </span>
      ),
    },
    { key: 'week', header: 'Week', sortable: true, render: (i) => <span className="whitespace-nowrap text-xs text-slate-600">{formatWeekRange(i.weekStart)}</span> },
    ...[0, 1, 2, 3, 4, ...(hasWeekend ? [5, 6] : [])].map<Column<ApprovalItem>>((d) => ({
      key: `d${d}`,
      header: DAY_SHORT[d],
      align: 'center',
      hideOnTablet: true,
      className: 'px-1.5',
      render: (i) => <span className={cn('tabular-nums', !i.entry.hours[d] && 'text-slate-300')}>{i.entry.hours[d] ? formatHours(i.entry.hours[d], false) : '–'}</span>,
    })),
    {
      key: 'total',
      header: 'Total',
      align: 'right',
      sortable: true,
      render: (i) => (
        <div className="whitespace-nowrap tabular-nums">
          <div className="font-semibold text-slate-800">{formatHours(i.total)}</div>
          {i.allocation && (
            <div className={cn('text-[11px]', i.total > i.allocation.weeklyHours ? 'text-amber-700' : 'text-slate-400')} title="Allocated weekly hours">/ {formatHours(i.allocation.weeklyHours)}</div>
          )}
        </div>
      ),
    },
    {
      key: 'tasks',
      header: 'Tasks',
      hideOnTablet: 'wide',
      render: (i) => {
        const blocked = i.entry.tasks.filter((t) => t.status === 'blocked').length;
        return i.entry.tasks.length === 0 ? (
          <span className="text-xs text-slate-400">—</span>
        ) : (
          <span className="text-xs text-slate-500">
            {i.entry.tasks.length} task{i.entry.tasks.length === 1 ? '' : 's'}
            {blocked > 0 && <span className="text-rose-600"> · {blocked} blocked</span>}
          </span>
        );
      },
    },
    { key: 'status', header: 'Status', render: (i) => <StatusBadge status={i.entry.status} label={lookups.label(lookups.entryStatuses, i.entry.status)} /> },
    {
      key: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      className: 'pl-2',
      render: (i) => (
        <div className="flex justify-end" onClick={(e) => e.stopPropagation()}>
          <IconButton icon={Eye} label="View details" onClick={() => setReviewing(i.id)} />
          {i.entry.status === 'pending' && (
            <>
              {!i.activity && <IconButton icon={Pencil} label="Modify hours" tone="warning" onClick={() => setModifying(i)} />}
              <IconButton icon={Undo2} label="Return for correction" tone="warning" onClick={() => setAction({ type: 'returned', items: [i] })} />
              <IconButton icon={X} label="Reject" tone="danger" onClick={() => setAction({ type: 'rejected', items: [i] })} />
              <IconButton icon={Check} label="Approve" tone="success" onClick={() => doReview('approved', [i])} disabled={busy} />
            </>
          )}
        </div>
      ),
    },
  ];

  const groupedRows = groupByWeek(table.rows);
  const weekStatus = (item: ApprovalItem) => item.weekStatus ?? deriveTimesheetStatus({
    entries: allItems.filter((row) => row.timesheetId === item.timesheetId).map((row) => row.entry),
  });
  const weeklyDetails = weeklyQuery.data?.filter((item) => item.timesheetId === selectedWeekId) ?? [];
  const detail = weeklyDetails[0] ?? viewingWeek;
  const pending = weeklyDetails.filter((item) => item.entry.status === 'pending');
  const history = [...new Map(weeklyDetails.flatMap((item) => item.history).map((event) => [event.id, event])).values()];
  const weeklyBusy = busy || weeklyQuery.loading;

  const selectedItems = table.rows.filter((i) => i.entry.status === 'pending' && selected.has(groupWeeks ? i.timesheetId : i.id));
  const groupedColumns: Column<ApprovalItem[]>[] = [
    { key: 'employee', header: 'Employee', sortable: true, render: ([item]) => <PersonCell name={item.employee.name} sub={item.employee.designation} /> },
    { key: 'week', header: 'Week', sortable: true, render: ([item]) => <span className="whitespace-nowrap text-xs text-slate-600">{formatWeekRange(item.weekStart)}</span> },
    ...activityKinds.map<Column<ApprovalItem[]>>((kind) => ({
      key: kind, header: activityStyles[kind].label, align: 'right',
      render: (items) => <span className="tabular-nums">{formatHours(items[0].categoryHours?.[kind] ?? (kind === 'project' ? items[0].timesheetTotal : 0))}</span>,
    })),
    { key: 'total', header: 'Total', align: 'right', sortable: true, render: ([item]) => <span className="font-semibold tabular-nums">{formatHours(item.timesheetTotal)}</span> },
    { key: 'expected', header: 'Expected', align: 'right', render: ([item]) => <span className="tabular-nums text-slate-500">{formatHours(item.expectedHours)}</span> },
    { key: 'status', header: 'Status', render: ([item]) => <StatusBadge status={weekStatus(item)} /> },
    { key: 'actions', header: <span className="sr-only">Actions</span>, align: 'right', render: ([item]) => (
      <IconButton icon={Eye} label="View details" onClick={(event) => { event.stopPropagation(); setViewingWeek(item); }} />
    ) },
  ];
  const selection = status === 'pending' || status === 'all' ? {
    selected,
    onToggle: (id: string) => setSelected((ids) => {
      const next = new Set(ids);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    }),
    onToggleAll: (ids: string[]) => setSelected(new Set(ids)),
  } : undefined;

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Segmented
          value={status}
          onChange={(v) => {
            setStatus(v);
            setSelected(new Set());
          }}
          options={STATUS_TABS.map((s) => ({ value: s, label: s === 'all' ? 'All' : lookups.label(lookups.entryStatuses, s), count: query.data ? counts[s] : undefined }))}
        />
        {selectedItems.length > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-sm text-slate-600">{groupWeeks ? groupByWeek(selectedItems).length : selectedItems.length} selected</span>
            <Button variant="success" icon={CheckCheck} loading={busy} onClick={() => setAction({ type: 'bulk', items: selectedItems })}>
              Approve selected
            </Button>
            {groupWeeks && <>
              <Button variant="danger" loading={busy} onClick={() => setAction({ type: 'rejected', items: selectedItems })}>Reject selected</Button>
            </>}
          </div>
        )}
      </div>

      <Card>
        <TableToolbar>
          <SearchInput value={table.query} onChange={table.setQuery} placeholder="Search employee, project…" />
          {filterProjects.length > 1 && (
            <FilterSelect
              label="Project"
              value={projectFilter}
              onChange={setProjectFilter}
              options={[{ value: 'all', label: 'All projects' }, ...filterProjects.map((p) => ({ value: p.id, label: p.name }))]}
            />
          )}
          <FilterSelect label="Week" value={weekFilter} onChange={setWeekFilter} options={[{ value: 'all', label: 'All weeks' }, ...weeks.map((w) => ({ value: w, label: formatWeekRange(w) }))]} />
        </TableToolbar>
        {query.error ? (
          <ErrorState message={query.error} onRetry={query.reload} compact />
        ) : !query.data ? (
          <div className="flex justify-center py-12"><Spinner label="Loading approvals…" /></div>
        ) : groupWeeks ? (
          <DataTable columns={groupedColumns} rows={groupedRows} rowKey={([item]) => item.timesheetId}
            sort={table.sort} onSort={table.toggleSort} onRowClick={([item]) => setViewingWeek(item)}
            emptyTitle={status === 'pending' ? 'Nothing waiting for approval' : 'No submissions match these filters'}
            selection={selection && { ...selection, isSelectable: (items) => items.some((item) => item.entry.status === 'pending') }} />
        ) : (
          <DataTable
            columns={columns}
            rows={table.rows}
            rowKey={(i) => i.id}
            sort={table.sort}
            onSort={table.toggleSort}
            onRowClick={(i) => setReviewing(i.id)}
            emptyTitle={status === 'pending' ? 'Nothing waiting for approval' : 'No entries match these filters'}
            emptyDescription={status === 'pending' ? 'Submitted project hours will appear here for review.' : undefined}
            selection={selection && { ...selection, isSelectable: (item) => item.entry.status === 'pending' }}
          />
        )}
      </Card>

      {selectedWeekId && (
        <Modal
          open
          size="xl"
          onClose={() => { if (!action && !modifying && !busy) closeWeek(); }}
          title={detail?.employee.name ?? 'Weekly timesheet'}
          description={detail ? `Week of ${formatWeekRange(detail.weekStart)} \u00b7 ${formatHours(detail.timesheetTotal)} of ${formatHours(detail.expectedHours)} expected` : undefined}
          footer={
            <>
              <Button variant="secondary" onClick={closeWeek} disabled={busy}>Close</Button>
              {pending.length > 0 && (
                <>
                  <Button variant="danger" icon={X} disabled={weeklyBusy || pending.length > 500}
                    onClick={() => setAction({ type: 'reject_all', items: pending })}>
                    Reject All ({pending.length})
                  </Button>
                  <Button variant="success" icon={CheckCheck} onClick={() => doReview('approved', pending)}
                    loading={busy} disabled={weeklyBusy || pending.length > 500}>
                    Approve All ({pending.length})
                  </Button>
                </>
              )}
            </>
          }
        >
          {weeklyQuery.error ? <ErrorState message={weeklyQuery.error} onRetry={weeklyQuery.reload} compact /> :
            !detail || !weeklyDetails.length ? (
              weeklyQuery.loading
                ? <div className="flex justify-center py-8"><Spinner label="Loading weekly details" /></div>
                : <p className="text-sm text-slate-500">No entries in your review scope.</p>
            ) : (
              <div className="space-y-5">
                <div className="flex flex-wrap items-center gap-3">
                  <StatusBadge status={detail.weekStatus ?? deriveTimesheetStatus({ entries: weeklyDetails.map((item) => item.entry) })} />
                  <p className="text-xs text-slate-500">Approve All and Reject All apply only to pending entries you are authorized to review.</p>
                  {pending.length > 500 && <p className="text-xs text-slate-500">Review at most 500 entries per action.</p>}
                </div>
                {activityKinds.map((kind) => {
                  const rows = weeklyDetails.filter((item) => activityKind(item) === kind);
                  const { label, icon: Icon, heading } = activityStyles[kind];
                  const hours = detail.categoryHours?.[kind] ?? sum(rows.map((item) => item.total));
                  return (
                    <section key={kind} className="overflow-hidden rounded-md border border-slate-200">
                      <h3 className={cn('timesheet-category-heading flex items-center gap-2 px-4 py-2 text-sm font-semibold', heading)} data-activity-kind={kind}>
                        <Icon className="h-4 w-4" aria-hidden="true" />
                        {label}<span aria-hidden="true">{'\u00b7'}</span><span className="tabular-nums">{formatHours(hours)}</span>
                      </h3>
                      {rows.length ? (
                        <div className="space-y-4 p-4">
                          <HoursTable entries={rows.map((item) => item.activity ?? item.entry)} weekStart={detail.weekStart}
                            calendar={calendar(detail.employee.calendarId)}
                            allocations={rows.flatMap((item) => item.allocation ? [item.allocation] : [])}
                            dailyThreshold={kind === 'project' ? policy.dailyThreshold : Infinity} />
                          {rows.map((item) => (
                            <div key={item.id} className="space-y-3 border-t border-slate-200 pt-3">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <h4 className="font-medium text-slate-800">{item.project.name}</h4>
                                {item.entry.status === 'pending' && (
                                  <div className="flex flex-wrap gap-2">
                                    {!item.activity && <Button size="sm" variant="secondary" icon={Pencil} disabled={weeklyBusy} onClick={() => setModifying(item)}>Modify hours</Button>}
                                    <Button size="sm" variant="danger" icon={X} disabled={weeklyBusy} onClick={() => setAction({ type: 'rejected', items: [item] })}>Reject</Button>
                                    <Button size="sm" variant="success" icon={Check} disabled={weeklyBusy} onClick={() => doReview('approved', [item])}>Approve</Button>
                                  </div>
                                )}
                              </div>
                              <EntryReviewContent item={item} dailyThreshold={policy.dailyThreshold} showHours={false} />
                            </div>
                          ))}
                        </div>
                      ) : <p className="px-4 py-3 text-xs text-slate-500">No entries in your review scope.</p>}
                    </section>
                  );
                })}
                <div>
                  <h3 className="mb-3 text-sm font-semibold text-slate-800">Approval history &amp; comments</h3>
                  <ApprovalHistory events={history} />
                </div>
              </div>
            )}
        </Modal>
      )}

      {reviewItem && (
        <EntryReviewModal
          item={reviewItem}
          dailyThreshold={policy.dailyThreshold}
          onClose={() => setReviewing(null)}
          onAction={(type) => setAction({ type, items: [reviewItem] })}
          onApprove={() => doReview('approved', [reviewItem])}
          onModify={() => setModifying(reviewItem)}
          busy={busy}
        />
      )}

      <ConfirmDialog
        open={!!action && action.type === 'bulk'}
        title="Approve selected entries?"
        message={`${action?.items.length ?? 0} entries you can review totalling ${formatHours(sum(action?.items.map((i) => i.total) ?? []))} will be approved.`}
        confirmLabel="Approve all"
        tone="success"
        busy={busy}
        onCancel={() => setAction(null)}
        onConfirm={() => action && doReview('approved', action.items)}
      />
      <ConfirmDialog
        open={!!action && (action.type === 'returned' || action.type === 'rejected' || action.type === 'reject_all')}
        title={action?.type === 'returned' ? 'Return for correction' : action?.type === 'reject_all' ? 'Reject all authorized pending entries?' : 'Reject entries'}
        tone={action?.type === 'returned' ? 'warning' : 'danger'}
        confirmLabel={action?.type === 'returned' ? 'Return to employee' : action?.type === 'reject_all' ? 'Reject All' : 'Reject'}
        busy={busy}
        message={
          action?.type === 'reject_all' && action.items[0] ? (
            <p>
              Reject {action.items.length} authorized pending {action.items.length === 1 ? 'entry' : 'entries'} for{' '}
              <span className="font-medium text-slate-800">{action.items[0].employee.name}</span>
              {' \u00b7 '}{formatWeekRange(action.items[0].weekStart)}. The employee will be notified and can correct and resubmit the rejected entries.
            </p>
          ) : action && action.items.length > 1 ? `${action.items.length} entries you can review, totalling ${formatHours(sum(action.items.map((item) => item.total)))}.` : action?.items[0] && (
            <p>
              <span className="font-medium text-slate-800">{action.items[0].employee.name}</span> · {action.items[0].project.name} · {formatWeekRange(action.items[0].weekStart)} (
              {formatHours(action.items[0].total)}). {action.type === 'returned' ? 'The entry will be unlocked so the employee can correct and resubmit it.' : 'The employee will be notified that these hours were rejected.'}
            </p>
          )
        }
        comment={{ label: 'Comment to employee', required: true, placeholder: 'Explain what needs to change…' }}
        onCancel={() => setAction(null)}
        onConfirm={(comment) => action && doReview(action.type === 'returned' ? 'returned' : 'rejected', action.items, comment)}
      />
      <ModifyHoursModal
        open={!!modifying}
        entry={modifying?.entry ?? null}
        weekStart={modifying?.weekStart ?? ''}
        projectName={modifying?.project.name ?? ''}
        employeeName={modifying?.employee.name ?? ''}
        busy={busy}
        onCancel={() => setModifying(null)}
        onSave={async (hours, reason) => {
          if (!modifying) return;
          const ok = await run(() => modifyEntryHours({ timesheetId: modifying.timesheetId, projectId: modifying.project.id }, hours, reason), {
            title: 'Hours modified',
            message: 'The change and reason were added to the approval history.',
          });
          query.reload();
          if (selectedWeekId) weeklyQuery.reload();
          if (ok) setModifying(null);
        }}
      />
    </>
  );
}

function EntryReviewModal({
  item,
  dailyThreshold,
  onClose,
  onAction,
  onApprove,
  onModify,
  busy,
}: {
  item: ApprovalItem;
  dailyThreshold: number;
  onClose: () => void;
  onAction: (type: ReviewAction) => void;
  onApprove: () => void;
  onModify: () => void;
  busy: boolean;
}) {
  const pending = item.entry.status === 'pending';

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={`${item.employee.name} · ${item.project.name}`}
      description={`Week of ${formatWeekRange(item.weekStart)}`}
      footer={
        pending ? (
          <>
            {!item.activity && <Button variant="secondary" icon={Pencil} onClick={onModify}>Modify hours</Button>}
            <Button variant="warning" icon={Undo2} onClick={() => onAction('returned')}>Return</Button>
            <Button variant="danger" icon={X} onClick={() => onAction('rejected')}>Reject</Button>
            <Button variant="success" icon={Check} onClick={onApprove} loading={busy}>Approve</Button>
          </>
        ) : (
          <Button variant="secondary" onClick={onClose}>Close</Button>
        )
      }
    >
      <EntryReviewContent item={item} dailyThreshold={dailyThreshold} />
      <div className="mt-5">
        <h4 className="mb-3 text-sm font-semibold text-slate-800">Approval history &amp; comments</h4>
        <ApprovalHistory events={item.history} />
      </div>
    </Modal>
  );
}

function EntryReviewContent({ item, dailyThreshold, showHours = true }: { item: ApprovalItem; dailyThreshold: number; showHours?: boolean }) {
  const { calendar, employeeName } = useLookups();
  const lookups = useReferenceData();
  return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center gap-3">
          <StatusBadge status={item.entry.status} label={lookups.label(lookups.entryStatuses, item.entry.status)} />
          {item.entry.reviewedBy && <span className="text-xs text-slate-500">Reviewed by {employeeName(item.entry.reviewedBy)}</span>}
          {item.entry.originalHours && <span className="text-xs font-medium text-violet-700">Hours modified by manager</span>}
        </div>

        {showHours && <HoursTable entries={[item.activity ?? item.entry]} weekStart={item.weekStart} calendar={calendar(item.employee.calendarId)} allocations={item.allocation ? [item.allocation] : []} showStatus={false} dailyThreshold={item.activity ? Infinity : dailyThreshold} />}

        {item.activity ? (
          <div className="space-y-2 rounded-md border border-slate-200 px-4 py-3 text-sm text-slate-700">
            {item.activity.activityKind === 'training' && <p>{item.activity.trainingSource === 'company_lms' ? 'Company LMS' : 'Other Required Training'}</p>}
            <p className="whitespace-pre-wrap">{item.activity.description}</p>
          </div>
        ) : <div className="grid gap-5 md:grid-cols-2">
          <div>
            <h4 className="mb-2 text-sm font-semibold text-slate-800">Allocation details</h4>
            <div className="divide-y divide-slate-100 rounded-md border border-slate-200 px-4">
              <InfoRow label="Project role">{item.allocation?.projectRole ?? '—'}</InfoRow>
              <InfoRow label="Allocated (this project)">
                {item.allocation ? `${formatHours(item.allocation.weeklyHours)} · ${percent(item.allocation.weeklyHours, item.employee.weeklyCapacity)}%` : 'Not allocated'}
              </InfoRow>
              <InfoRow label="Actual (this project)">{formatHours(item.total)}</InfoRow>
              <InfoRow label="Total working hours this week">
                {formatHours(item.timesheetTotal)} of {formatHours(item.expectedHours)} expected
              </InfoRow>
              <InfoRow label="Total allocation">{formatHours(item.weekAllocatedHours)} across {item.weekAllocationCount} project(s)</InfoRow>
            </div>
          </div>
          <div>
            <h4 className="mb-2 text-sm font-semibold text-slate-800">Tasks</h4>
            <div className="rounded-md border border-slate-200 bg-slate-50 px-4 py-3">
              <TaskSummaryList
                rows={item.entry.tasks.map((t) => ({ id: t.id, projectName: item.project.name, projectColor: item.project.color, taskTitle: t.title, description: t.description, hoursSpent: t.hoursSpent, status: t.status, blockers: t.blockers }))}
                emptyMessage="No tasks recorded."
              />
            </div>
            {item.allocation && item.total > item.allocation.weeklyHours && (
              <Alert tone="warning" className="mt-3">
                Actual hours exceed the allocation by {formatHours(item.total - item.allocation.weeklyHours)}.
              </Alert>
            )}
          </div>
        </div>}

      </div>
  );
}
