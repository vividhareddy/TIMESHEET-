import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { CalendarOff, CheckCircle2, Hourglass, ListChecks, XCircle } from 'lucide-react';
import { useAppData } from '@/context/AppDataContext';
import { timesheetEntries } from '@/utils/timesheet';
import { todayISO } from '@/utils/date';
import { PageHeader, Tabs, Alert } from '@/components/common/Misc';
import { Card, CardHeader } from '@/components/common/Card';
import { StatCard } from '@/components/common/StatCard';
import { Badge } from '@/components/common/Badge';
import { ApprovalBoard } from '@/components/timesheet/ApprovalBoard';
import { LeaveRequestTable, groupLeaves } from '@/components/tables/LeaveRequestTable';
import { OvertimeTable } from '@/components/tables/OvertimeTable';
import { Info } from 'lucide-react';

type Tab = 'timesheets' | 'leave' | 'overtime';

export function AdminApprovalsPage() {
  const { timesheets, leaves, leaveTypes, overtime } = useAppData();
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'timesheets';

  const pendingEntries = timesheets.flatMap(timesheetEntries).filter((e) => e.status === 'pending').length;

  const leaveGroups = useMemo(() => groupLeaves(leaves), [leaves]);
  const today = todayISO();
  const onLeaveToday = new Set(leaves.filter((l) => l.status === 'approved' && l.date === today).map((l) => l.employeeId)).size;
  const usageByType = leaveTypes.map((t) => ({ t, days: leaves.filter((l) => l.status === 'approved' && l.leaveTypeId === t.id).reduce((s, l) => s + l.days, 0) }));

  return (
    <div>
      <PageHeader title="Approvals" description="Organisation-wide view of timesheet, leave and overtime approvals." />
      <Tabs
        value={tab}
        onChange={(t) => setParams(t === 'timesheets' ? {} : { tab: t })}
        options={[
          { value: 'timesheets', label: 'Timesheet entries', count: pendingEntries },
          { value: 'leave', label: 'Leave requests', count: leaves.filter((l) => l.status === 'pending').length },
          { value: 'overtime', label: 'Overtime', count: overtime.filter((o) => o.status === 'pending').length },
        ]}
      />
      {tab === 'timesheets' && (
        <>
          <Alert tone="info" icon={Info} className="mb-4">
            Project managers review Project Work. Reporting managers review Training and Events. As an administrator you can act on any entry as an authorised override — actions are recorded in the history under your name.
          </Alert>
          <ApprovalBoard />
        </>
      )}
      {tab === 'leave' && (
        <>
          <div className="mb-5 grid grid-cols-2 gap-4 xl:grid-cols-5">
            <StatCard label="Total requests" value={leaveGroups.length} icon={ListChecks} tone="slate" />
            <StatCard label="Pending" value={leaveGroups.filter((g) => g.status === 'pending').length} icon={Hourglass} tone="amber" />
            <StatCard label="Approved" value={leaveGroups.filter((g) => g.status === 'approved').length} icon={CheckCircle2} tone="green" />
            <StatCard label="Rejected" value={leaveGroups.filter((g) => g.status === 'rejected').length} icon={XCircle} tone="red" />
            <StatCard label="On leave today" value={onLeaveToday} icon={CalendarOff} tone="blue" />
          </div>
          <Card className="mb-5">
            <CardHeader title="Leave usage by category" description="Approved days taken this year, by leave type." />
            <div className="flex flex-wrap gap-2 px-5 pb-5">
              {usageByType.map(({ t, days }) => <Badge key={t.id}>{t.code}: {days}d</Badge>)}
              {!usageByType.length && <span className="text-sm text-slate-500">No leave types configured yet.</span>}
            </div>
          </Card>
          <Card>
            <LeaveRequestTable leaves={leaves} detailed />
          </Card>
        </>
      )}
      {tab === 'overtime' && (
        <Card>
          <OvertimeTable records={overtime} reviewable />
        </Card>
      )}
    </div>
  );
}
