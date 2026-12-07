// The Excel file a report job attaches: one sheet, a header row with filter, overdue rows marked red
import ExcelJS from "exceljs";

const T = {
  en: { sheet: "Items", num: "No.", title: "Subject", status: "Status", prio: "Priority", company: "Company", category: "Category", assigned: "Assigned to", private: "Private", due: "Due", time: "Time", overdue: "Overdue", created: "Created", updated: "Changed", yes: "yes" },
  de: { sheet: "Einträge", num: "Nr.", title: "Betreff", status: "Status", prio: "Priorität", company: "Firma", category: "Kategorie", assigned: "Zugewiesen an", private: "Privat", due: "Fällig", time: "Uhrzeit", overdue: "Überfällig", created: "Angelegt", updated: "Geändert", yes: "ja" },
};
// Private as a checkbox symbol, so it reads like the checkbox in the app
const box = (on) => (on ? "☑" : "☐");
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
    { header: t.assigned, key: "assigned", width: 30 },
    { header: t.private, key: "private", width: 9, style: { alignment: { horizontal: "center" } } },
    { header: t.due, key: "due", width: 12, style: { numFmt: de ? "dd.mm.yyyy" : "yyyy-mm-dd" } },
    { header: t.time, key: "time", width: 8 },
    { header: t.overdue, key: "overdue", width: 11 },
    { header: t.created, key: "created", width: 12, style: { numFmt: de ? "dd.mm.yyyy" : "yyyy-mm-dd" } },
    { header: t.updated, key: "updated", width: 12, style: { numFmt: de ? "dd.mm.yyyy" : "yyyy-mm-dd" } },
  ];
  for (const v of views) {
    const row = ws.addRow({
      num: v.num, title: v.title, status: de ? v.statusNameDe : v.statusName, prio: de ? v.prioNameDe : v.prioName,
      company: v.company, category: v.category, assigned: v.assigned || "", private: box(v.private), due: asDate(v.due), time: v.dueTime || "", overdue: v.overdue ? t.yes : "",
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

// The same table as HTML for the mail body: same columns (Private right after Assigned to), same header colour, overdue marked red.
// Inline styles only, since mail clients (Outlook) drop <style> blocks and classes.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtDay = (v, de) => (!v ? "" : de ? v.slice(8, 10) + "." + v.slice(5, 7) + "." + v.slice(0, 4) : v);
export const HTML_ROWS = 500;

export function itemsHtml(views, lang, { intro = [], outro = [], link = "" } = {}) {
  const t = T[lang] || T.de, de = lang !== "en";
  const cols = [
    ["num", t.num, "right"], ["title", t.title], ["status", t.status], ["prio", t.prio], ["company", t.company], ["category", t.category], ["assigned", t.assigned], ["private", t.private, "center"],
    ["due", t.due], ["time", t.time], ["overdue", t.overdue], ["created", t.created], ["updated", t.updated],
  ];
  const cell = "padding:4px 8px;border:1px solid #d0d7de;vertical-align:top;";
  const head = cols.map(([, h, a]) => `<th style="${cell}background:#0B2038;color:#fff;font-weight:bold;text-align:${a || "left"};white-space:nowrap">${esc(h)}</th>`).join("");
  const rows = views.slice(0, HTML_ROWS).map((v, n) => {
    const val = {
      num: v.num, title: v.title, status: de ? v.statusNameDe : v.statusName, prio: de ? v.prioNameDe : v.prioName,
      company: v.company, category: v.category, assigned: v.assigned || "", private: box(v.private), due: fmtDay(v.due, de), time: v.dueTime || "", overdue: v.overdue ? t.yes : "",
      created: fmtDay(v.created, de), updated: fmtDay(v.updated, de),
    };
    const bg = n % 2 ? "background:#f6f8fa;" : "";
    return "<tr>" + cols.map(([k, , a]) => {
      const red = k === "overdue" && v.overdue ? "color:#B00020;font-weight:bold;" : "";
      const wrap = k === "title" ? "min-width:240px;" : "white-space:nowrap;";
      return `<td style="${cell}${bg}${red}${wrap}text-align:${a || "left"}">${esc(val[k])}</td>`;
    }).join("") + "</tr>";
  }).join("\n");
  const p = (x) => `<p style="margin:0 0 10px">${esc(x)}</p>`;
  const table = views.length
    ? `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:13px;margin:0 0 12px"><thead><tr>${head}</tr></thead><tbody>
${rows}
</tbody></table>`
    : "";
  const linkP = link ? `<p style="margin:0 0 10px"><a href="${esc(link)}" style="color:#0B6E8A">${esc(de ? "TrackerApp öffnen" : "Open TrackerApp")}</a></p>` : "";
  return `<!doctype html><html><head><meta charset="utf-8"></head><body style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#1f2328">`
    + intro.map(p).join("") + table + outro.filter(Boolean).map(p).join("") + linkP + "</body></html>";
}
