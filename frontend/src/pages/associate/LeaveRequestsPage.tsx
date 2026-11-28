import { useMemo, useState } from 'react';
import { CheckCircle2, Hourglass, Send, Trash2 } from 'lucide-react';
import type { HalfSession, LeaveDuration } from '@/types';
import { useAppData } from '@/context/AppDataContext';
import { useCurrentUser, useLookups } from '@/hooks/useLookups';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { useTableState } from '@/hooks/useTableState';
import { addDays, formatDate, formatDateTime, todayISO } from '@/utils/date';
import { formatHours, sum } from '@/utils/format';
import { isWorkingDay, leaveHours } from '@/utils/timesheet';
import { PageHeader, Alert } from '@/components/common/Misc';
import { Card, CardBody, CardHeader } from '@/components/common/Card';
import { Button, IconButton } from '@/components/common/Button';
import { StatusBadge } from '@/components/common/Badge';
import { Field, Input, Select, Textarea } from '@/components/forms/FormControls';
import { DataTable, type Column } from '@/components/tables/DataTable';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { StatCard } from '@/components/common/StatCard';
import { groupLeaves, type LeaveGroup } from '@/components/tables/LeaveRequestTable';

const HALF_SESSIONS: Array<{ value: HalfSession; label: string }> = [
  { value: 'morning', label: 'Morning' },
  { value: 'afternoon', label: 'Afternoon' },
];

export function LeaveRequestsPage() {
  const user = useCurrentUser();
  const { leaves, leaveTypes, leaveBalances, applyLeave, cancelLeave } = useAppData();
  const { calendarOf } = useLookups();
  const { busy, run } = useAsyncAction();
  const cal = calendarOf(user);

  const activeTypes = useMemo(() => leaveTypes.filter((t) => t.isActive), [leaveTypes]);
  const [leaveTypeId, setLeaveTypeId] = useState(activeTypes[0]?.id ?? '');
  const [startDate, setStartDate] = useState(addDays(todayISO(), 1));
  const [endDate, setEndDate] = useState(addDays(todayISO(), 1));
  const [duration, setDuration] = useState<LeaveDuration>('full');
  const [halfSession, setHalfSession] = useState<HalfSession>('morning');
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  const [cancelling, setCancelling] = useState<LeaveGroup | null>(null);

  const selectedType = activeTypes.find((t) => t.id === leaveTypeId);
  const myBalances = leaveBalances.filter((b) => b.employeeId === user.id);

  const mine = useMemo(() => groupLeaves(leaves.filter((l) => l.employeeId === user.id)), [leaves, user.id]);
  const table = useTableState(mine, { accessors: { date: (g) => g.startDate }, initialSort: { key: 'date', direction: 'desc' } });

  const effectiveEnd = duration === 'half' ? startDate : endDate;
  const workingDates = useMemo(() => {
    if (!cal || !startDate || !effectiveEnd || effectiveEnd < startDate) return [];
    const out: string[] = [];
    for (let d = startDate; d <= effectiveEnd; d = addDays(d, 1)) if (isWorkingDay(cal, d)) out.push(d);
    return out;
  }, [cal, startDate, effectiveEnd]);

  const daysPerDay = duration === 'full' ? 1 : 0.5;
  const totalDays = Math.round(sum(workingDates.map(() => daysPerDay)) * 100) / 100;
  const hoursPerDay = leaveHours(user, cal, duration);
  const myBalance = myBalances.find((b) => b.leaveTypeId === leaveTypeId);

  const overlap = mine.some((g) => g.status !== 'rejected' && g.status !== 'cancelled' && g.startDate <= effectiveEnd && g.endDate >= startDate);

  const rangeError = !cal
    ? 'No holiday calendar is assigned to you yet.'
    : !selectedType
      ? 'Select a leave type.'
      : !startDate || !effectiveEnd
        ? 'Select a date.'
        : effectiveEnd < startDate
          ? 'End date cannot be before the start date.'
          : duration === 'half' && startDate !== endDate
            ? 'Half-day leave can only be requested for a single date.'
            : !workingDates.length
              ? 'Every date in this range is a weekend or holiday on your calendar.'
              : overlap
                ? 'This overlaps a request you already have for one of these dates.'
                : myBalance && !selectedType?.allowNegativeBalance && myBalance.available < totalDays
                  ? `Insufficient balance: ${myBalance.available} day(s) available, ${totalDays} requested.`
                  : undefined;

  const submit = async () => {
    setTouched(true);
    if (rangeError || !reason.trim() || !selectedType) return;
    const ok = await run(
      () => applyLeave({ leaveTypeId, startDate, endDate: effectiveEnd, duration, halfSession: duration === 'half' ? halfSession : undefined, reason }),
      { title: 'Leave request submitted', message: `${totalDays} day(s) of ${selectedType.name} sent for approval.` },
    );
    if (ok) {
      setReason('');
      setTouched(false);
    }
  };

  const columns: Column<LeaveGroup>[] = [
    { key: 'leaveType', header: 'Leave type', render: (g) => leaveTypes.find((t) => t.id === g.leaveTypeId)?.code ?? '—' },
    {
      key: 'date',
      header: 'Dates',
      sortable: true,
      render: (g) => (
        <span className="font-medium text-slate-800">
          {g.startDate === g.endDate ? formatDate(g.startDate, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : `${formatDate(g.startDate, { day: 'numeric', month: 'short' })} – ${formatDate(g.endDate, { day: 'numeric', month: 'short', year: 'numeric' })}`}
        </span>
      ),
    },
    { key: 'days', header: 'Days', align: 'right', render: (g) => <span className="tabular-nums">{g.totalDays}</span> },
    { key: 'hours', header: 'Hours', align: 'right', hideOnTablet: true, render: (g) => <span className="tabular-nums">{formatHours(g.totalHours)}</span> },
    { key: 'reason', header: 'Reason', render: (g) => <span className="line-clamp-2 max-w-[240px] text-slate-600">{g.reason}</span> },
    { key: 'applied', header: 'Applied', hideOnTablet: true, render: (g) => <span className="text-xs text-slate-500">{formatDateTime(g.appliedOn)}</span> },
    {
      key: 'status',
      header: 'Status',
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
      render: (g) => (g.status === 'pending' ? <IconButton icon={Trash2} label="Cancel request" tone="danger" onClick={() => setCancelling(g)} /> : null),
    },
  ];

  return (
    <div>
      <PageHeader title="Leave Requests" description="View your leave balances and apply for time off. Leave days are calculated from your calendar automatically." />

      <div className="mb-5 grid grid-cols-2 gap-4 xl:grid-cols-4">
        {activeTypes.map((t) => {
          const bal = myBalances.find((b) => b.leaveTypeId === t.id);
          return (
            <StatCard
              key={t.id}
              label={`${t.code} · ${t.name}`}
              value={bal ? `${bal.available}d` : '—'}
              icon={t.code === 'SL' ? Hourglass : CheckCircle2}
              tone={bal && bal.available < 0 ? 'red' : 'slate'}
              hint={bal ? `${bal.entitlement + bal.carriedForward}d entitlement · ${bal.used}d used · ${bal.pending}d pending` : 'Loading…'}
            />
          );
        })}
      </div>

      <div className="grid gap-5 xl:grid-cols-[400px_1fr]">
        <Card className="h-fit">
          <CardHeader title="New leave request" />
          <CardBody className="space-y-4">
            <Field label="Leave type" required>
              <Select value={leaveTypeId} onChange={(e) => setLeaveTypeId(e.target.value)}>
                {activeTypes.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.code})</option>)}
              </Select>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Start date" required>
                <Input
                  type="date"
                  value={startDate}
                  min={addDays(todayISO(), -30)}
                  onChange={(e) => {
                    setStartDate(e.target.value);
                    if (endDate < e.target.value) setEndDate(e.target.value);
                  }}
                />
              </Field>
              <Field label="End date" required error={undefined}>
                <Input type="date" value={duration === 'half' ? startDate : endDate} min={startDate} disabled={duration === 'half'} onChange={(e) => setEndDate(e.target.value)} />
              </Field>
            </div>
            <Field label="Duration" required>
              <Select
                value={duration}
                onChange={(e) => {
                  const next = e.target.value as LeaveDuration;
                  setDuration(next);
                  if (next === 'half') setEndDate(startDate);
                }}
              >
                <option value="full">Full Day</option>
                {selectedType?.allowHalfDay !== false && <option value="half">Half Day</option>}
              </Select>
            </Field>
            {duration === 'half' && (
              <Field label="Half-day session" required>
                <Select value={halfSession} onChange={(e) => setHalfSession(e.target.value as HalfSession)}>
                  {HALF_SESSIONS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                </Select>
              </Field>
            )}
            <div className="flex items-center justify-between rounded-md border border-slate-200 bg-slate-50 px-3 py-2.5">
              <span className="text-sm text-slate-600">Leave days (calculated)</span>
              <span className="text-base font-semibold tabular-nums text-slate-900">{totalDays || 0} day(s) · {formatHours(hoursPerDay * (workingDates.length || 0))}</span>
            </div>
            {rangeError && (touched || startDate) && <Alert tone="warning">{rangeError}</Alert>}
            <Field label="Reason" required error={touched && !reason.trim() ? 'Please add a reason.' : undefined}>
              <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Brief reason for your manager" invalid={touched && !reason.trim()} />
            </Field>
            {!cal && <Alert tone="warning">Leave is calculated from your holiday calendar. Ask your administrator to assign one before requesting leave.</Alert>}
            {!activeTypes.length && <Alert tone="warning">No leave types are configured yet. Ask your administrator to set one up.</Alert>}
            <Button icon={Send} className="w-full" loading={busy} disabled={!cal || !selectedType} onClick={submit}>Submit request</Button>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="My requests" />
          <DataTable columns={columns} rows={table.rows} rowKey={(g) => g.id} sort={table.sort} onSort={table.toggleSort} emptyTitle="No leave requests yet" />
        </Card>
      </div>

      <ConfirmDialog
        open={!!cancelling}
        title="Cancel leave request?"
        tone="danger"
        confirmLabel="Cancel request"
        busy={busy}
        message={cancelling && `Your ${cancelling.totalDays} day(s) of leave from ${formatDate(cancelling.startDate)} will be withdrawn.`}
        onCancel={() => setCancelling(null)}
        onConfirm={async () => {
          if (!cancelling) return;
          const ok = await run(() => cancelLeave(cancelling.id), { title: 'Leave request cancelled' });
          if (ok) setCancelling(null);
        }}
      />
    </div>
  );
}
