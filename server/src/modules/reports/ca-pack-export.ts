import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { CaPack } from './reports.service';

const INR_FORMAT = '"₹"#,##0.00;[Red]("₹"#,##0.00)';
const inr = (value: number) => new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
}).format(value);
const label = (value: string) => value.replaceAll('_', ' ').toUpperCase();
const total = (rows: CaPack['khataAging'], key: 'bucket0to15' | 'bucket16to30' | 'bucket31to60' | 'bucketOver60' | 'overdueAmount') =>
  rows.reduce((sum, row) => sum + row[key], 0);

type Cell = string | number | null;
function addSheet(book: ExcelJS.Workbook, name: string, headers: string[], rows: Cell[][], moneyColumns: number[]) {
  const sheet = book.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.addRow(headers);
  sheet.addRows(rows);
  const heading = sheet.getRow(1);
  heading.height = 23;
  heading.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF16335B' } };
    cell.alignment = { vertical: 'middle' };
  });
  sheet.columns.forEach((column, index) => {
    let width = headers[index].length;
    for (const row of rows) width = Math.max(width, String(row[index] ?? '').length);
    column.width = Math.min(66, Math.max(14, width + 3));
    if (moneyColumns.includes(index)) column.numFmt = INR_FORMAT;
  });
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: headers.length } };
  return sheet;
}

export async function renderCaXlsx(pack: CaPack) {
  const book = new ExcelJS.Workbook();
  book.creator = 'SharVin';
  const rows: Cell[][] = [
    ['Business', pack.business.name], ['GSTIN', pack.business.gstin], ['Address', pack.business.address],
    ['Phone', pack.business.phone], ['Period', `${pack.from} to ${pack.to}`], ['Perspective', label(pack.perspective)],
    ['Bill mode', label(pack.billMode)], ['Sales', pack.sales.netAmount], ['Taxable / ex-tax sales', pack.taxable],
    ['CGST', pack.cgst], ['SGST', pack.sgst], ['IGST', pack.igst], ['Net profit', pack.netProfit.netProfit],
    ['Missing unit-cost lines', pack.netProfit.missingCostLinesCount],
    ['GST orders missing an issued tax breakdown', pack.missingTaxBreakdown],
    ['Khata age 0–15 days', total(pack.khataAging, 'bucket0to15')], ['Khata age 16–30 days', total(pack.khataAging, 'bucket16to30')],
    ['Khata age 31–60 days', total(pack.khataAging, 'bucket31to60')], ['Khata age over 60 days', total(pack.khataAging, 'bucketOver60')],
    ['Khata overdue', total(pack.khataAging, 'overdueAmount')],
  ];
  const summary = addSheet(book, 'Summary', ['Metric', 'Value'], rows, []);
  for (const [index, [title, value]] of rows.entries()) {
    if (typeof value === 'number' && typeof title === 'string' && !title.startsWith('Missing') && !title.startsWith('GST orders')) {
      summary.getCell(index + 2, 2).numFmt = INR_FORMAT;
    }
  }
  addSheet(book, 'Sales_Register', ['Invoice / Bill No', 'Date', 'Party Name', 'Party GSTIN', 'Bill Type', 'Taxable Amount',
    'CGST', 'SGST', 'IGST', 'Total Amount'], pack.salesRegister, [5, 6, 7, 8, 9]);
  addSheet(book, 'Credit_Notes_Returns', ['Credit Note No / Return ID', 'Date', 'Party', 'Reason', 'Taxable / Base Value',
    'GST', 'Credit Amount'], pack.creditRegister, [4, 5, 6]);
  addSheet(book, 'Khata_Settlements', ['Voucher No', 'Date', 'Party', 'Method', 'Reference', 'Amount Paid', 'Closing Balance'],
    pack.settlementRegister, [5, 6]);
  return Buffer.from(await book.xlsx.writeBuffer());
}

export function renderCaPdf(pack: CaPack) {
  const doc = new PDFDocument({ size: 'A4', margin: 42, info: { Title: 'SharVin CA Summary', Author: 'SharVin' } });
  const chunks: Buffer[] = [];
  return new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.once('end', () => resolve(Buffer.concat(chunks)));
    doc.once('error', reject);
    try {
      const ink = '#0F2440';
      const margin = 42;
      const width = doc.page.width - margin * 2;
      function table(title: string, columns: string[], widths: number[], rows: string[][]) {
        const maxY = () => doc.page.height - margin;
        const section = (continuation = false) => {
          doc.fillColor(ink).font('Helvetica-Bold').fontSize(15).text(continuation ? title + ' (continued)' : title, margin, doc.y, { width });
          doc.moveDown(0.45);
          const y = doc.y;
          doc.rect(margin, y, width, 24).fill(ink);
          let x = margin;
          columns.forEach((column, index) => {
            doc.fillColor('#FFFFFF').fontSize(9).text(column, x + 6, y + 7, { width: widths[index] - 12, height: 15 });
            x += widths[index];
          });
          doc.y = y + 24;
        };
        if (doc.y + 80 > maxY()) doc.addPage();
        section();
        for (const [index, row] of rows.entries()) {
          doc.font('Helvetica').fontSize(10);
          const h = Math.min(100, Math.max(24, ...row.map((value, column) =>
            doc.heightOfString(value, { width: widths[column] - 12 }) + 12)));
          if (doc.y + h > maxY()) { doc.addPage(); section(true); }
          let x = margin;
          const y = doc.y;
          doc.rect(margin, y, width, h).fill(index % 2 ? '#FFFFFF' : '#F1F5F9');
          row.forEach((value, column) => {
            doc.fillColor(ink).font('Helvetica').fontSize(10).text(value, x + 6, y + 6,
              { width: widths[column] - 12, height: h - 10, ellipsis: true });
            x += widths[column];
          });
          doc.y = y + h;
        }
        doc.moveDown(1.1);
      }
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(25).text('SharVin | CA Summary');
      doc.moveDown(0.45).fontSize(16).text(pack.business.name);
      doc.moveDown(0.3).font('Helvetica').fontSize(10).fillColor('#334155')
        .text(`GSTIN: ${pack.business.gstin || 'Unavailable'}   |   Phone: ${pack.business.phone || 'Unavailable'}`);
      if (pack.business.address) doc.text(pack.business.address);
      doc.moveDown(0.4).text(`Period: ${pack.from} to ${pack.to}`);
      const badgeY = doc.y + 5;
      doc.roundedRect(margin, badgeY, 160, 22, 4).fill('#E2E8F0');
      doc.fillColor(ink).font('Helvetica-Bold').text(`${label(pack.billMode)} / ${label(pack.perspective)}`, margin + 8, badgeY + 6, { width: 145 });
      doc.y = badgeY + 34;
      table('Financial Summary (INR)', ['Metric', 'Amount'], [width - 150, 150], [
        ['Sales', inr(pack.sales.netAmount)], ['Taxable / ex-tax sales', inr(pack.taxable)],
        ['CGST', inr(pack.cgst)], ['SGST', inr(pack.sgst)], ['IGST', inr(pack.igst)], ['Net profit', inr(pack.netProfit.netProfit)],
      ]);
      if (pack.missingTaxBreakdown || pack.netProfit.missingCostLinesCount) {
        doc.fillColor(ink).font('Helvetica').text(
          `Missing cost lines: ${pack.netProfit.missingCostLinesCount}. GST orders without issued tax breakdown: ${pack.missingTaxBreakdown}.`,
          margin, doc.y, { width },
        ).moveDown(0.8);
      }
      table('Top 10 Products', ['Product', 'Pieces', 'Revenue', 'Cost', 'Net Profit'], [width - 280, 55, 75, 75, 75],
        pack.topProducts.length ? pack.topProducts.slice(0, 10)
          .map((row) => [row.productName, String(row.baseUnitsSold), inr(row.revenue), inr(row.cost), inr(row.netProfit)])
          : [['No sales in this period', '', '', '', '']]);
      table('Khata Aging Summary (INR)', ['0-15 Days', '16-30 Days', '31-60 Days', 'Over 60 Days', 'Overdue'],
        Array<number>(5).fill(width / 5), [[inr(total(pack.khataAging, 'bucket0to15')), inr(total(pack.khataAging, 'bucket16to30')),
          inr(total(pack.khataAging, 'bucket31to60')), inr(total(pack.khataAging, 'bucketOver60')), inr(total(pack.khataAging, 'overdueAmount'))]]);
      doc.end();
    } catch (error) {
      doc.destroy();
      reject(error);
    }
  });
}
