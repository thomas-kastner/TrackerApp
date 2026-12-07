// The Excel file a report job attaches: one sheet, a header row with filter, overdue rows marked red
import ExcelJS from "exceljs";

const T = {
  en: { sheet: "Items", num: "No.", title: "Subject", status: "Status", prio: "Priority", company: "Company", category: "Category", due: "Due", time: "Time", overdue: "Overdue", created: "Created", updated: "Changed", yes: "yes" },
  de: { sheet: "Einträge", num: "Nr.", title: "Betreff", status: "Status", prio: "Priorität", company: "Firma", category: "Kategorie", due: "Fällig", time: "Uhrzeit", overdue: "Überfällig", created: "Angelegt", updated: "Geändert", yes: "ja" },
};
const asDate = (v) => (v ? new Date(v + "T00:00:00Z") : null);

export async function itemsWorkbook(views, lang, title) {
  const t = T[lang] || T.de, de = lang !== "en";
  const wb = new ExcelJS.Workbook();
  wb.creator = "TrackerApp"; wb.created = new Date();
  const ws = wb.addWorksheet(t.sheet, { views: [{ state: "frozen", ySplit: 1 }], properties: { defaultRowHeight: 18 } });
  ws.columns = [
    { header: t.num, key: "num", width: 8 },
    { header: t.title, key: "title", width: 48 },
    { header: t.status, key: "status", width: 16 },
    { header: t.prio, key: "prio", width: 12 },
    { header: t.company, key: "company", width: 16 },
    { header: t.category, key: "category", width: 18 },
    { header: t.due, key: "due", width: 12, style: { numFmt: de ? "dd.mm.yyyy" : "yyyy-mm-dd" } },
    { header: t.time, key: "time", width: 8 },
    { header: t.overdue, key: "overdue", width: 11 },
    { header: t.created, key: "created", width: 12, style: { numFmt: de ? "dd.mm.yyyy" : "yyyy-mm-dd" } },
    { header: t.updated, key: "updated", width: 12, style: { numFmt: de ? "dd.mm.yyyy" : "yyyy-mm-dd" } },
  ];
  for (const v of views) {
    const row = ws.addRow({
      num: v.num, title: v.title, status: de ? v.statusNameDe : v.statusName, prio: de ? v.prioNameDe : v.prioName,
      company: v.company, category: v.category, due: asDate(v.due), time: v.dueTime || "", overdue: v.overdue ? t.yes : "",
      created: asDate(v.created), updated: asDate(v.updated),
    });
    if (v.overdue) row.getCell("overdue").font = { color: { argb: "FFB00020" }, bold: true };
  }
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: "FFFFFFFF" } };
  head.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0B2038" } };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columns.length } };
  if (title) wb.title = title;
  return Buffer.from(await wb.xlsx.writeBuffer());
}
