import { useMemo, useState } from 'react';
import { Check, X, Ban } from 'lucide-react';
import type { LeaveRequest } from '@/types';
import { useAppData } from '@/context/AppDataContext';
import { useLookups } from '@/hooks/useLookups';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { useTableState } from '@/hooks/useTableState';
import { formatDate, formatDateTime } from '@/utils/date';
import { formatHours } from '@/utils/format';
import { DataTable, type Column } from './DataTable';
import { StatusBadge } from '@/components/common/Badge';
import { IconButton } from '@/components/common/Button';
import { PersonCell } from '@/components/common/Misc';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';

/** One multi-day Apply Leave submission, collapsed from its per-day rows (grouped by groupId). */
export interface LeaveGroup {
  id: string;
  employeeId: string;
  leaveTypeId?: string;
  startDate: string;
  endDate: string;
  totalDays: number;
  totalHours: number;
  reason: string;
  status: LeaveRequest['status'];
  appliedOn: string;
  reviewerId?: string;
  reviewerComment?: string;
}

export function groupLeaves(leaves: LeaveRequest[]): LeaveGroup[] {
  const byKey = new Map<string, LeaveRequest[]>();
  for (const l of leaves) {
    const key = l.groupId ?? l.id;
    byKey.set(key, [...(byKey.get(key) ?? []), l]);
  }
  return [...byKey.values()].map((rows) => {
    const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
    const lead = sorted[0]!;
    return {
      id: lead.id,
      employeeId: lead.employeeId,
      leaveTypeId: lead.leaveTypeId,
      startDate: sorted[0]!.date,
      endDate: sorted[sorted.length - 1]!.date,
      totalDays: Math.round(sorted.reduce((sum, r) => sum + r.days, 0) * 100) / 100,
      totalHours: Math.round(sorted.reduce((sum, r) => sum + r.hours, 0) * 100) / 100,
      reason: lead.reason,
      status: lead.status,
      appliedOn: sorted.reduce((min, r) => (r.appliedOn < min ? r.appliedOn : min), lead.appliedOn),
      reviewerId: lead.reviewerId,
      reviewerComment: lead.reviewerComment,
    };
  });
}

interface Props {
  leaves: LeaveRequest[];
  /** Show approve / reject actions (the API enforces who may review) and, for an approved request, Cancel. */
  reviewable?: boolean;
  showEmployee?: boolean;
  /** Adds Employee ID, Department and Available balance columns — for manager/admin review views. */
  detailed?: boolean;
  emptyTitle?: string;
}

/** Leave requests list (one row per multi-day request) with approve / reject / cancel for reviewers. */
export function LeaveRequestTable({ leaves, reviewable = true, showEmployee = true, detailed = false, emptyTitle = 'No leave requests' }: Props) {
  const { reviewLeave, cancelApprovedLeave, leaveTypes, leaveBalances } = useAppData();
  const { employee, employeeName, calendarOf } = useLookups();
  const { busy, run } = useAsyncAction();
  const [rejecting, setRejecting] = useState<LeaveGroup | null>(null);
  const [cancelling, setCancelling] = useState<LeaveGroup | null>(null);

  const groups = useMemo(() => groupLeaves(leaves), [leaves]);
  const leaveTypeOf = (id?: string) => leaveTypes.find((t) => t.id === id);
  const balanceOf = (g: LeaveGroup) => leaveBalances.find((b) => b.employeeId === g.employeeId && b.leaveTypeId === g.leaveTypeId);

  const table = useTableState(groups, {
    accessors: { date: (g) => g.startDate, employee: (g) => employeeName(g.employeeId), status: (g) => g.status },
    initialSort: { key: 'date', direction: 'desc' },
  });

  const approve = (g: LeaveGroup) => run(() => reviewLeave(g.id, 'approved'), { title: 'Leave approved', message: `${employeeName(g.employeeId)} · ${formatDate(g.startDate)}` });

  const columns: Column<LeaveGroup>[] = [
    ...(showEmployee
      ? ([
          { key: 'employee', header: 'Employee', sortable: true, render: (g: LeaveGroup) => <PersonCell name={employeeName(g.employeeId)} sub={calendarOf(employee(g.employeeId))?.name} /> },
          ...(detailed
            ? [
                { key: 'empCode', header: 'Employee ID', render: (g: LeaveGroup) => <span className="font-mono text-xs text-slate-600">{employee(g.employeeId)?.employeeCode ?? '—'}</span> },
                { key: 'department', header: 'Department', render: (g: LeaveGroup) => employee(g.employeeId)?.department ?? '—' },
              ]
            : []),
        ] as Column<LeaveGroup>[])
      : []),
    { key: 'leaveType', header: 'Leave type', render: (g) => leaveTypeOf(g.leaveTypeId)?.code ?? '—' },
    {
      key: 'date',
      header: 'Dates',
      sortable: true,
      render: (g) => (
        <span className="whitespace-nowrap font-medium text-slate-800">
          {g.startDate === g.endDate ? formatDate(g.startDate, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : `${formatDate(g.startDate, { day: 'numeric', month: 'short' })} – ${formatDate(g.endDate, { day: 'numeric', month: 'short', year: 'numeric' })}`}
        </span>
      ),
    },
    { key: 'days', header: 'Days', align: 'right', render: (g) => <span className="tabular-nums">{g.totalDays}</span> },
    { key: 'hours', header: 'Hours', align: 'right', hideOnTablet: true, render: (g) => <span className="tabular-nums">{formatHours(g.totalHours)}</span> },
    { key: 'reason', header: 'Reason', render: (g) => <span className="line-clamp-2 max-w-[260px] text-slate-600">{g.reason}</span> },
    ...(detailed
      ? ([
          {
            key: 'balance',
            header: 'Available balance',
            align: 'right',
            render: (g: LeaveGroup) => {
              const bal = balanceOf(g);
              return bal ? <span className={bal.available < 0 ? 'font-medium text-rose-600' : 'tabular-nums'}>{bal.available}d</span> : <span className="text-xs text-slate-400">—</span>;
            },
          },
        ] as Column<LeaveGroup>[])
      : []),
    { key: 'applied', header: 'Applied on', hideOnTablet: true, render: (g) => <span className="whitespace-nowrap text-xs text-slate-500">{formatDateTime(g.appliedOn)}</span> },
    {
      key: 'status',
      header: 'Status',
      sortable: true,
      render: (g) => (
        <div>
          <StatusBadge status={g.status} />
          {g.reviewerComment && <p className="mt-1 max-w-[220px] text-xs text-slate-500">{g.reviewerComment}</p>}
        </div>
      ),
    },
    {
      key: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      render: (g) => {
        if (g.status === 'pending' && reviewable)
          return (
            <div className="flex justify-end gap-0.5">
              <IconButton icon={X} label="Reject" tone="danger" onClick={() => setRejecting(g)} />
              <IconButton icon={Check} label="Approve" tone="success" onClick={() => approve(g)} disabled={busy} />
            </div>
          );
        if (g.status === 'approved' && reviewable) return <IconButton icon={Ban} label="Cancel this leave" tone="danger" onClick={() => setCancelling(g)} />;
        return <span className="text-xs text-slate-400">{g.reviewerId ? `by ${employeeName(g.reviewerId)}` : ''}</span>;
      },
    },
  ];

  return (
    <>
      <DataTable columns={columns} rows={table.rows} rowKey={(g) => g.id} sort={table.sort} onSort={table.toggleSort} emptyTitle={emptyTitle} />
      <ConfirmDialog
        open={!!rejecting}
        title="Reject leave request"
        tone="danger"
        confirmLabel="Reject"
        busy={busy}
        message={rejecting && `${employeeName(rejecting.employeeId)} · ${rejecting.startDate === rejecting.endDate ? formatDate(rejecting.startDate) : `${formatDate(rejecting.startDate)} – ${formatDate(rejecting.endDate)}`} (${rejecting.totalDays} day(s))`}
        comment={{ label: 'Reason for rejection', required: true }}
        onCancel={() => setRejecting(null)}
        onConfirm={async (c) => {
          if (!rejecting) return;
          const ok = await run(() => reviewLeave(rejecting.id, 'rejected', c), { title: 'Leave rejected' });
          if (ok) setRejecting(null);
        }}
      />
      <ConfirmDialog
        open={!!cancelling}
        title="Cancel approved leave?"
        tone="danger"
        confirmLabel="Cancel leave"
        busy={busy}
        message={cancelling && `${employeeName(cancelling.employeeId)}'s ${cancelling.totalDays} day(s) of approved leave will be cancelled and the balance restored.`}
        comment={{ label: 'Reason for cancelling', required: true }}
        onCancel={() => setCancelling(null)}
        onConfirm={async (c) => {
          if (!cancelling || !c) return;
          const ok = await run(() => cancelApprovedLeave(cancelling.id, c), { title: 'Leave cancelled' });
          if (ok) setCancelling(null);
        }}
      />
    </>
  );
}
