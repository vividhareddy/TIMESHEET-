import ExcelJS from 'exceljs';

export function buildEmployeeWorkbook([headers, ...rows]: [string[], ...Array<Array<string | number>>]): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Employees', {
    properties: { defaultRowHeight: 16 },
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  sheet.columns = headers.map((header) => ({ header, width: Math.max(14, header.length + 3) }));

  const header = sheet.getRow(1);
  header.height = 22;
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
    cell.alignment = { vertical: 'middle' };
  });

  for (const values of rows) {
    const row = sheet.addRow(values.map((value) => value === '' ? null : value));
    row.eachCell((cell, index) => {
      const numeric = typeof cell.value === 'number';
      cell.alignment = { horizontal: numeric ? 'right' : 'left', vertical: 'middle', shrinkToFit: true };
      const column = sheet.getColumn(index);
      column.width = Math.min(255, Math.max(column.width ?? 0, String(cell.value).length + 4));
    });
  }
  return workbook;
}
