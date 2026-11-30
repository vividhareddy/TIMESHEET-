import type { HoursReport } from '@/types/api';
import { percent } from '@/utils/format';

export type ReportTab = 'employees' | 'projects' | 'allocation' | 'approvals' | 'overtime';

type ExportRow = Array<string | number>;

export function reportExportRows(tab: ReportTab, report: HoursReport): ExportRow[] {
  switch (tab) {
    case 'employees':
      return [
        ['Employee', 'Projects', 'Expected', 'Allocated', 'Allocation %', 'Unallocated', 'Actual', 'Approved', 'Pending', 'Utilisation %'],
        ...report.employees.map((row) => [
          row.name, row.projects, row.expected, row.allocated, row.expected ? percent(row.allocated, row.expected) : 0,
          Math.max(0, row.expected - row.allocated), row.actual, row.approved, row.pending,
          percent(row.actual, row.expected),
        ]),
      ];
    case 'projects':
      return [
        ['Project', 'Manager', 'Team', 'Allocated', 'Actual', 'Approved', 'Pending', 'Variance'],
        ...report.projects.map((row) => [
          row.name, row.managerName, row.team, row.allocated, row.actual, row.approved, row.pending,
          row.actual - row.allocated,
        ]),
      ];
    case 'allocation':
      return [
        ['Employee', 'Project', 'Allocated', 'Actual', 'Variance'],
        ...report.allocation.map((row) => [
          row.employeeName, row.projectName, row.allocated, row.actual, row.actual - row.allocated,
        ]),
      ];
    case 'approvals':
      return [
        ['Week', 'Approved', 'Pending', 'Returned', 'Rejected', 'Submitted hours'],
        ...report.weekly.map((row) => [
          row.weekStart, row.counts.approved ?? 0, row.counts.pending ?? 0, row.counts.returned ?? 0,
          row.counts.rejected ?? 0, row.actual,
        ]),
      ];
    case 'overtime':
      return [
        ['Employee', 'Approved', 'Pending', 'Rejected', 'Payable hours'],
        ...report.overtime.map((row) => [row.name, row.approved, row.pending, row.rejected, row.payable]),
      ];
  }
}
