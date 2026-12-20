// What a report job sends: the item list as an Excel file and as an HTML table in the mail body.
// Both use the same columns; a job can pick which ones and in which order (null = the default set and order).
import ExcelJS from "exceljs";

const T = {
  en: { sheet: "Items", num: "No.", title: "Subject", notes: "Notes", status: "Status", prio: "Priority", company: "Company", category: "Category", assigned: "Assigned to", private: "Private", outlook: "Outlook", due: "Due", time: "Time", overdue: "Overdue", created: "Created", updated: "Changed", yes: "yes" },
  de: { sheet: "Einträge", num: "Nr.", title: "Betreff", notes: "Notizen", status: "Status", prio: "Priorität", company: "Firma", category: "Kategorie", assigned: "Zugewiesen an", private: "Privat", outlook: "Outlook", due: "Fällig", time: "Uhrzeit", overdue: "Überfällig", created: "Angelegt", updated: "Geändert", yes: "ja" },
};

// Private as a checkbox symbol, so it reads like the checkbox in the app
const box = (on) => (on ? "☑" : "☐");
const asDate = (v) => (v ? new Date(v + "T00:00:00Z") : null);
const fmtDay = (v, de) => (!v ? "" : de ? v.slice(8, 10) + "." + v.slice(5, 7) + "." + v.slice(0, 4) : v);
const firstLine = (s) => { const l = String(s || "").split("\n").find((x) => x.trim()) || ""; return l.length > 200 ? l.slice(0, 199) + "…" : l; };

// The columns, in their default order. xl = Excel value, html = mail value; date columns get a date format in Excel.
// "private" always comes with "assigned" (right after it), as in the app.
const COLS = [
  { key: "num", width: 8, align: "right", xl: (v) => v.num },
  { key: "title", width: 48, xl: (v) => v.title },
  { key: "notes", width: 60, wrap: true, xl: (v) => String(v.notes || "").slice(0, 32000), html: (v) => firstLine(v.notes) },
  { key: "status", width: 16, xl: (v, de) => (de ? v.statusNameDe : v.statusName) },
  { key: "prio", width: 12, xl: (v, de) => (de ? v.prioNameDe : v.prioName) },
  { key: "company", width: 16, xl: (v) => v.company },
  { key: "category", width: 18, xl: (v) => v.category },
  { key: "assigned", width: 30, xl: (v) => v.assigned || "" },
  { key: "private", width: 9, align: "center", xl: (v) => box(v.private) },
  { key: "outlook", width: 9, align: "center", xl: (v) => box(v.outlook) },
  { key: "due", width: 12, date: true, xl: (v) => asDate(v.due), html: (v, de) => fmtDay(v.due, de) },
  { key: "time", width: 8, xl: (v) => v.dueTime || "" },
  { key: "overdue", width: 11, xl: (v, de, t) => (v.overdue ? t.yes : "") },
  { key: "created", width: 12, date: true, xl: (v) => asDate(v.created), html: (v, de) => fmtDay(v.created, de) },
  { key: "updated", width: 12, date: true, xl: (v) => asDate(v.updated), html: (v, de) => fmtDay(v.updated, de) },
];
export const COLUMN_KEYS = COLS.map((c) => c.key);
export const DEFAULT_COLUMNS = COLUMN_KEYS.filter((k) => k !== "notes" && k !== "outlook");   // jobs without own choice keep their columns

// A job's choice → the columns to use, in the job's order. Unknown and repeated keys are dropped;
// "private" always sits right after "assigned" (and only with it). Nothing left = the default.
export function cleanColumns(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const k of list.map(String)) {
    if (k === "private" || !COLUMN_KEYS.includes(k) || out.includes(k)) continue;
    out.push(k);
    if (k === "assigned") out.push("private");
  }
  return out.length ? out : null;
}
const pick = (columns) => (cleanColumns(columns) || DEFAULT_COLUMNS).map((k) => COLS.find((c) => c.key === k));

// appUrl (…/trackerapp): the item number becomes a link that opens the item in the app
const itemLink = (appUrl, num) => (appUrl && num ? appUrl + "?item=" + num : "");

export async function itemsWorkbook(views, lang, title, columns, appUrl) {
  const t = T[lang] || T.de, de = lang !== "en", cols = pick(columns);
  const wb = new ExcelJS.Workbook();
  wb.creator = "TrackerApp"; wb.created = new Date();
  const ws = wb.addWorksheet(t.sheet, { views: [{ state: "frozen", ySplit: 1 }], properties: { defaultRowHeight: 18 } });
  ws.columns = cols.map((c) => {
    const style = {};
    if (c.date) style.numFmt = de ? "dd.mm.yyyy" : "yyyy-mm-dd";
    if (c.align || c.wrap) style.alignment = { ...(c.align ? { horizontal: c.align } : {}), ...(c.wrap ? { wrapText: true, vertical: "top" } : {}) };
    return { header: t[c.key], key: c.key, width: c.width, style };
  });
  for (const v of views) {
    const row = ws.addRow(Object.fromEntries(cols.map((c) => [c.key, c.xl(v, de, t)])));
    if (v.overdue && cols.some((c) => c.key === "overdue")) row.getCell("overdue").font = { color: { argb: "FFB00020" }, bold: true };
    const url = itemLink(appUrl, v.num);
    if (url && cols.some((c) => c.key === "num")) {
      const cell = row.getCell("num");
      cell.value = { text: String(v.num), hyperlink: url, tooltip: de ? "In der TrackerApp öffnen" : "Open in TrackerApp" };
      cell.font = { color: { argb: "FF0B6E8A" }, underline: true };
    }
  }
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: "FFFFFFFF" } };
  head.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0B2038" } };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
  if (title) wb.title = title;
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// The same table as HTML for the mail body: same columns, same header colour, overdue marked red.
// Inline styles only, since mail clients (Outlook) drop <style> blocks and classes.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
export const HTML_ROWS = 500;

export function itemsHtml(views, lang, { intro = [], outro = [], link = "", columns = null, appUrl = "" } = {}) {
  const t = T[lang] || T.de, de = lang !== "en", cols = pick(columns);
  const cell = "padding:4px 8px;border:1px solid #d0d7de;vertical-align:top;";
  const head = cols.map((c) => `<th style="${cell}background:#0B2038;color:#fff;font-weight:bold;text-align:${c.align || "left"};white-space:nowrap">${esc(t[c.key])}</th>`).join("");
  const rows = views.slice(0, HTML_ROWS).map((v, n) => {
    const bg = n % 2 ? "background:#f6f8fa;" : "";
    return "<tr>" + cols.map((c) => {
      const val = (c.html || c.xl)(v, de, t);
      const red = c.key === "overdue" && v.overdue ? "color:#B00020;font-weight:bold;" : "";
      const wrap = c.key === "title" ? "min-width:240px;" : c.key === "notes" ? "min-width:200px;max-width:420px;" : "white-space:nowrap;";
      const url = c.key === "num" ? itemLink(appUrl, v.num) : "";
      const inner = url ? `<a href="${esc(url)}" style="color:#0B6E8A;text-decoration:underline">${esc(val)}</a>` : esc(val);
      return `<td style="${cell}${bg}${red}${wrap}text-align:${c.align || "left"}">${inner}</td>`;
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
