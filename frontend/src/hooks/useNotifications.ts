import { useMemo } from 'react';
import type { Notification, Role } from '@/types';
import { useAppData } from '@/context/AppDataContext';
import { usePendingApprovalWeeks } from '@/context/PendingApprovalWeeksContext';
import { pendingWeeksLabel } from '@/utils/approvalWeeks';
import { useReviewNotifications } from '@/context/ReviewNotificationsContext';
import { useCurrentUser, useLookups } from './useLookups';
import { formatWeekRange, currentWeekStart, formatDateTime } from '@/utils/date';
import { deriveTimesheetStatus, timesheetEntries } from '@/utils/timesheet';

export interface BadgeCounts {
  approvals: number;
  overtime: number;
  returned: number;
  leave: number;
}

/** Role-aware counts for sidebar badges and the notification menu. */
export function useNotifications() {
  const user = useCurrentUser();
  const role = user.systemRole;
  const { timesheets, overtime, leaves, projects, employees } = useAppData();
  const { projectName } = useLookups();
  const { weeks: pendingWeeks } = usePendingApprovalWeeks();
  const { reviews, refreshReviews, setReviewRead } = useReviewNotifications();

  const { items: reminders, counts } = useMemo(() => {
    const items: Notification[] = [];
    const counts: BadgeCounts = { approvals: 0, overtime: 0, returned: 0, leave: 0 };
    const r = role as Role;

    if (r === 'manager' || r === 'admin') {
      const myProjects = new Set(projects.filter((p) => r === 'admin' || p.managerId === user.id).map((p) => p.id));
      const pendingEntries = timesheets.flatMap((t) => t.entries.filter((e) => e.status === 'pending' && myProjects.has(e.projectId)).map(() => t));
      const directReports = new Set(employees.filter((e) => r === 'admin' || e.managerId === user.id).map((e) => e.id));
      const manualPending = timesheets.filter((t) => t.employeeId !== user.id && directReports.has(t.employeeId)).flatMap((t) => t.activities ?? []).filter((entry) => entry.status === 'pending');
      counts.approvals = r === 'manager' ? pendingWeeks?.length ?? 0 : pendingEntries.length + manualPending.length;
      counts.overtime = overtime.filter((o) => o.status === 'pending' && myProjects.has(o.projectId)).length;
      counts.leave = leaves.filter((l) => l.status === 'pending' && directReports.has(l.employeeId)).length;
      const base = r === 'admin' ? '/admin/approvals' : '/manager';
      if (counts.approvals)
        items.push({ id: 'n-appr', title: r === 'manager' ? pendingWeeksLabel(counts.approvals) : `${counts.approvals} timesheet entries awaiting approval`, description: 'Review submitted timesheet hours.', to: r === 'admin' ? base : `${base}/approvals`, tone: 'warning' });
      if (counts.overtime)
        items.push({ id: 'n-ot', title: `${counts.overtime} overtime requests pending`, description: 'Additional hours need a decision.', to: r === 'admin' ? `${base}?tab=overtime` : `${base}/overtime`, tone: 'info' });
      if (counts.leave)
        items.push({ id: 'n-lv', title: `${counts.leave} leave requests pending`, description: 'Team members are waiting for approval.', to: r === 'admin' ? `${base}?tab=leave` : `${base}/calendar`, tone: 'info' });
    }

    if (r === 'associate') {
      const mine = timesheets.filter((t) => t.employeeId === user.id);
      for (const t of mine) {
        const status = deriveTimesheetStatus(t);
        if (status === 'returned' || status === 'rejected') counts.returned += 1;
        if (status === 'returned') {
          const entry = timesheetEntries(t).find((e) => e.status === 'returned');
          items.push({
            id: `n-ret-${t.id}`,
            title: `${entry && entry.projectId === undefined ? entry.name : projectName(entry?.projectId)} hours ${status} — ${formatWeekRange(t.weekStart)}`,
            description: entry?.managerComment ?? 'Please review and resubmit.',
            to: `/associate/timesheet?week=${t.weekStart}`,
            tone: 'danger',
          });
        }
      }
      const current = mine.find((t) => t.weekStart === currentWeekStart());
      if (deriveTimesheetStatus(current) === 'draft' || !current) {
        items.push({ id: 'n-cur', title: 'This week\'s timesheet is not submitted', description: `Week of ${formatWeekRange(currentWeekStart())}.`, to: '/associate/timesheet', tone: 'warning' });
      }
    }
    return { counts, items };
  }, [role, user.id, timesheets, overtime, leaves, projects, employees, projectName, pendingWeeks]);

  const reviewItems = useMemo<Notification[]>(() => reviews.map((review) => ({
    id: `review-${review.id}`,
    title: review.status === 'reminder'
      ? `Reminder: submit your timesheet for ${formatWeekRange(review.weekStart)}`
      : `${review.projectName} hours ${review.status} — ${formatWeekRange(review.weekStart)}`,
    description: review.status === 'reminder' ? 'A manager or administrator asked you to submit this week’s timesheet.' : [formatDateTime(review.at), review.comment].filter(Boolean).join(' · '),
    to: role === 'associate' ? `/associate/timesheet?week=${review.weekStart}` : '',
    tone: review.status === 'approved' ? 'success' : review.status === 'reminder' ? 'warning' : 'danger',
    review,
  })), [reviews, role]);

  const unread = reviewItems.filter((item) => !item.review?.read);
  return {
    counts,
    items: [...reminders, ...unread, ...reviewItems.filter((item) => item.review?.read)],
    attention: [...reminders, ...unread],
    unreadCount: unread.length,
    refreshReviews,
    setReviewRead,
  };
}
