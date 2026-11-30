import ExcelJS from 'exceljs';
import type { EntryStatus } from '@/types';
import type { AllocationActualRow, EmployeeHoursRow, OvertimeSummaryRow, ProjectHoursRow, WeeklyHoursPoint } from '@/types/api';
import { formatWeekRange } from '@/utils/date';
import { percent } from '@/utils/format';
import type { ReportTab } from './reportExportRows';

export type ExcelReportTable =
  | { tab: 'employees'; rows: EmployeeHoursRow[] }
  | { tab: 'projects'; rows: ProjectHoursRow[] }
  | { tab: 'allocation'; rows: AllocationActualRow[] }
  | { tab: 'approvals'; rows: WeeklyHoursPoint[]; statuses: Array<{ status: EntryStatus; label: string }> }
  | { tab: 'overtime'; rows: OvertimeSummaryRow[]; multiplier: number };

const TITLES: Record<ReportTab, string> = {
  employees: 'Employees',
  projects: 'Projects',
  allocation: 'Allocation vs Actual',
  approvals: 'Approvals',
  overtime: 'Overtime',
};

const HOURS = '0.00"h"';
const VARIANCE = '+0.00"h";-0.00"h";0.00"h"';
const COUNT = '0';
const PERCENTAGE = '0%';

type ExcelColumn = [label: string, numberFormat?: string];
type ExcelCell = string | number | null;

function reportCells(table: ExcelReportTable, designations: ReadonlyMap<string, string>): { columns: ExcelColumn[]; rows: ExcelCell[][] } {
  const ratio = (actual: number, baseline: number) => baseline ? percent(actual, baseline) / 100 : null;
  switch (table.tab) {
    case 'employees':
      return {
        columns: [
          ['Employee'], ['Role'], ['Projects', COUNT], ['Expected', HOURS], ['Allocated', HOURS], ['Allocation %', PERCENTAGE],
          ['Unallocated', HOURS], ['Actual', HOURS], ['Approved', HOURS], ['Pending', HOURS], ['Utilisation', PERCENTAGE],
        ],
        rows: table.rows.map((r) => [
          r.name, r.designation, r.projects, r.expected, r.allocated, ratio(r.allocated, r.expected),
          Math.max(0, r.expected - r.allocated), r.actual, r.approved, r.pending, ratio(r.actual, r.expected),
        ]),
      };
    case 'projects':
      return {
        columns: [['Project'], ['Project manager'], ['Team', COUNT], ['Allocated', HOURS], ['Actual', HOURS], ['Approved', HOURS], ['Pending', HOURS], ['Variance', VARIANCE]],
        rows: table.rows.map((r) => [
          r.name, r.managerName, r.team, r.allocated, r.actual, r.approved, r.pending, r.actual - r.allocated,
        ]),
      };
    case 'allocation':
      return {
        columns: [['Employee'], ['Role'], ['Project'], ['Allocated', HOURS], ['Actual', HOURS], ['Variance', VARIANCE], ['Actual / Allocated', PERCENTAGE]],
        rows: table.rows.map((r) => [
          r.employeeName, designations.get(r.employeeId) ?? null, r.projectName, r.allocated, r.actual,
          r.actual - r.allocated, ratio(r.actual, r.allocated),
        ]),
      };
    case 'approvals':
      return {
        columns: [['Week'], ...table.statuses.map<ExcelColumn>(({ label }) => [label, COUNT]), ['Submitted hours', HOURS]],
        rows: table.rows.map((r) => [
          formatWeekRange(r.weekStart), ...table.statuses.map(({ status }) => r.counts[status] ?? 0), r.actual,
        ]),
      };
    case 'overtime':
      return {
        columns: [['Employee'], ['Role'], ['Approved', HOURS], ['Pending', HOURS], ['Rejected', HOURS], [`Payable (${table.multiplier}×)`, HOURS]],
        rows: table.rows.map((r) => [
          r.name, designations.get(r.employeeId) ?? null, r.approved, r.pending, r.rejected, r.payable,
        ]),
      };
  }
}

export function buildReportWorkbook(
  table: ExcelReportTable,
  designations: ReadonlyMap<string, string>,
): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(TITLES[table.tab], { properties: { defaultRowHeight: 16 } });
  const { columns, rows } = reportCells(table, designations);

  const header = sheet.addRow(columns.map(([label]) => label));
  header.height = 22;
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
    cell.alignment = { vertical: 'middle' };
  });
  const widths = columns.map(([label, numberFormat]) => Math.max(label.length + 3, numberFormat ? 12 : 16));
  for (const row of rows) {
    const values = row.map((value) => typeof value === 'string' ? value.replace(/\s*[\r\n]+\s*/g, ' ').trim() : value);
    const sheetRow = sheet.addRow(values);
    sheetRow.height = 16;
    values.forEach((value, index) => {
      const cell = sheetRow.getCell(index + 1);
      const numberFormat = columns[index][1];
      cell.alignment = { horizontal: numberFormat ? 'right' : 'left', vertical: 'middle' };
      if (typeof value === 'number' && (numberFormat === HOURS || numberFormat === VARIANCE)) {
        // Choose the precision of the display without rounding the stored cell value.
        const hundredths = Math.round(Math.abs(value) * 100);
        const decimals = hundredths % 100 === 0 ? '' : hundredths % 10 === 0 ? '.0' : '.00';
        cell.numFmt = numberFormat.replace(/\.00/g, decimals);
      } else if (numberFormat) {
        cell.numFmt = numberFormat;
      }
      const width = String(value ?? '').length + (numberFormat ? 5 : 3);
      widths[index] = Math.max(widths[index], width);
    });
  }
  widths.forEach((width, index) => {
    sheet.getColumn(index + 1).width = Math.min(60, width);
  });
  sheet.views = [{ state: 'frozen', ySplit: header.number }];
  return workbook;
}
