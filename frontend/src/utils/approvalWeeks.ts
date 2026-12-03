import type { ApprovalItem } from '@/types/api';

export function groupByWeek(items: ApprovalItem[]): ApprovalItem[][] {
  const weeks = new Map<string, ApprovalItem[]>();
  for (const item of items) {
    const entries = weeks.get(item.timesheetId) ?? [];
    entries.push(item);
    weeks.set(item.timesheetId, entries);
  }
  return [...weeks.values()];
}

export function weeklyReviewPath(item: ApprovalItem): string {
  return '/manager/approvals?' + new URLSearchParams({ timesheetId: item.timesheetId, weekStart: item.weekStart });
}

export function pendingWeeksLabel(count: number): string {
  return `${count} weekly timesheet${count === 1 ? '' : 's'} awaiting approval`;
}
