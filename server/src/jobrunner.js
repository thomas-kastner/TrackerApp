// Running scheduled jobs: every minute, each job that is due selects its items and mails them as an Excel file
import { config } from "./config.js";
import { q, notify } from "./db.js";
import { cleanRep, nextDue, ymd } from "./schedule.js";
import { selectItems } from "./query.js";
import { itemsWorkbook, itemsHtml, HTML_ROWS } from "./report.js";
import { transport } from "./mail.js";
import { syncCalendar } from "./calendar.js";

// A job schedule: a repeat rule with a time (daily, weekdays, weekly, monthly), or an interval:
// {f: "interval", m: minutes, from: "HH:MM", to: "HH:MM"} = every m minutes, optionally only between from and to
export const INTERVALS = [5, 10, 15, 30, 60, 120, 180, 240, 360, 720];
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
export function cleanSchedule(s) {
  if (s && s.f === "interval") {
    const m = INTERVALS.includes(+s.m) ? +s.m : null;
    if (!m) return null;
    const from = HM.test(s.from || "") ? s.from : "", to = HM.test(s.to || "") ? s.to : "";
    return from && to && from < to ? { f: "interval", m, from, to } : { f: "interval", m, from: "", to: "" };
  }
  const rep = cleanRep(s);
  return rep && rep.t ? rep : null;
}
const mins = (hm) => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
function nextInterval(s, from) {
  const start = s.from ? mins(s.from) : 0, end = s.to ? mins(s.to) : 24 * 60 - 1;
  for (let d = 0; d < 3; d++) {
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + d);
    const base = new Date(day.getTime() + start * 60e3), last = new Date(day.getTime() + end * 60e3);
    const k = Math.max(0, Math.ceil((from - base) / (s.m * 60e3)));
    const at = new Date(base.getTime() + k * s.m * 60e3);
    if (at <= last) return at;
  }
  return null;
}

// Next run after `from` (default: a minute from now, so a run never repeats itself)
export function nextRun(schedule, from) {
  if (schedule && schedule.f === "interval") { const s = cleanSchedule(schedule); return s ? nextInterval(s, from || new Date(Date.now() + 60e3)) : null; }
  const rep = cleanRep(schedule);
  if (!rep || !rep.t) return null;
  return nextDue({ rep }, from || new Date(Date.now() + 60e3));
}

const fill = (tpl, vars) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
const fileName = (name, day) => (String(name).replace(/[^\wÄÖÜäöüß -]+/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "trackerapp") + "-" + day + ".xlsx";

async function sendReport(job, items) {
  const mail = await transport();
  if (!mail) throw new Error(job.lang === "en" ? "No mail server is set up (Settings → Mail)" : "Kein Mailserver eingerichtet (Einstellungen → Mail)");
  const de = job.lang !== "en", day = ymd(new Date()), late = items.filter((i) => i.overdue).length;
  const vars = { name: job.name, count: items.length, overdue: late, date: day };
  const subject = fill(job.subject || (de ? "{name}: {count} Einträge" : "{name}: {count} items"), vars).slice(0, 200);
  const lines = items.slice(0, 20).map((i) => `${i.num} · ${i.title}${i.due ? (de ? " (fällig " : " (due ") + i.due + ")" : ""}${i.overdue ? (de ? " – überfällig" : " – overdue") : ""}`);
  const more = items.length > 20 ? [de ? `… und ${items.length - 20} weitere` : `… and ${items.length - 20} more`] : [];
  const text = (de
    ? [`Job „${job.name}“ vom ${day}: ${items.length} Einträge${late ? `, davon ${late} überfällig` : ""}.`, "", ...lines, ...more, "", items.length ? "Die vollständige Liste liegt als Excel-Datei bei." : "", `TrackerApp öffnen: ${config.publicUrl}/trackerapp`]
    : [`Job "${job.name}" on ${day}: ${items.length} items${late ? `, ${late} overdue` : ""}.`, "", ...lines, ...more, "", items.length ? "The full list is attached as an Excel file." : "", `Open TrackerApp: ${config.publicUrl}/trackerapp`]
  ).join("\n");
  const intro = [de ? `Job „${job.name}“ vom ${day}: ${items.length} Einträge${late ? `, davon ${late} überfällig` : ""}.` : `Job "${job.name}" on ${day}: ${items.length} items${late ? `, ${late} overdue` : ""}.`];
  const outro = [
    items.length > HTML_ROWS ? (de ? `Gezeigt sind die ersten ${HTML_ROWS} Einträge.` : `Showing the first ${HTML_ROWS} items.`) : "",
    items.length ? (de ? "Die Liste liegt zusätzlich als Excel-Datei bei." : "The list is also attached as an Excel file.") : "",
  ];
  const html = itemsHtml(items, job.lang, { intro, outro, link: `${config.publicUrl}/trackerapp`, appUrl: `${config.publicUrl}/trackerapp`, columns: job.columns });
  const attachments = items.length ? [{ filename: fileName(job.name, day), content: await itemsWorkbook(items, job.lang, job.name, job.columns, `${config.publicUrl}/trackerapp`),
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }] : [];
  await mail.send({ to: job.recipients.join(", "), subject, text, html, attachments });
}

// Run one job now; records the run and the job's last result. Returns the run record.
export async function runJob(job, trigger, log) {
  const run = (await q("insert into job_runs (job_id, trigger, recipients) values ($1, $2, $3) returning id", [job.id, trigger, job.recipients])).rows[0];
  let status = "ok", message = "", count = null;
  try {
    if (job.action === "outlook_sync") {
      // Outlook appointments for the items with the Outlook box ticked, in the connected calendar (Microsoft Graph)
      const en = job.lang === "en", c = await syncCalendar({ lang: job.lang, duration: job.duration_min || 15 });
      count = c.sent + c.updated + c.cancelled + c.ticked;
      status = c.errors.length ? "error" : count ? "ok" : "empty";
      message = (en
        ? `${c.sent} sent, ${c.updated} updated, ${c.cancelled} cancelled, ${c.unchanged} unchanged` + (c.skipped ? `, ${c.skipped} waiting (no date or closed)` : "")
        : `${c.sent} gesendet, ${c.updated} aktualisiert, ${c.cancelled} abgesagt, ${c.unchanged} unverändert` + (c.skipped ? `, ${c.skipped} wartend (ohne Datum oder abgeschlossen)` : ""))
        + (c.ticked ? (en ? `, ${c.ticked} ticked off in To Do` : `, ${c.ticked} in To Do abgehakt`) : "")
        + (c.errors.length ? (en ? ". Errors: " : ". Fehler: ") + c.errors.slice(0, 5).join(" · ") : "");
      message = message.slice(0, 500);
      notify("items");   // the item window shows each appointment's state
    } else {
    const items = await selectItems(job.filter_kind, job.filter);
    count = items.length;
    if (!items.length && !job.send_empty) { status = "empty"; message = job.lang === "en" ? "No items, no mail sent" : "Keine Einträge, keine Mail gesendet"; }
    else {
      await sendReport(job, items);
      message = (job.lang === "en" ? "Sent to " : "Gesendet an ") + job.recipients.join(", ");
    }
    }
  } catch (e) {
    status = "error"; message = String(e.message || e).slice(0, 500);
    if (log) log.warn({ job: job.id, err: message }, "job failed");
  }
  await q("update job_runs set finished_at = now(), status = $2, items = $3, message = $4 where id = $1", [run.id, status, count, message]);
  await q("update jobs set last_run_at = now(), last_status = $2, last_message = $3 where id = $1", [job.id, status, message]);
  if (log && status === "ok") log.info({ job: job.id, items: count, action: job.action }, "job sent");
  notify("jobs");
  return { id: String(run.id), status, items: count, message };
}

// Called every minute: claim each due job (so two app containers never both run it), then run it
export async function tickJobs(log) {
  // next_run_at also as text: a JS Date keeps only milliseconds, so the claim compares the exact database value
  const due = (await q("select *, next_run_at::text as next_exact from jobs where enabled and next_run_at is not null and next_run_at <= now() order by next_run_at limit 20")).rows;
  for (const j of due) {
    const next = nextRun(j.schedule);
    const claim = await q("update jobs set next_run_at = $2 where id = $1 and next_run_at = $3::timestamptz returning id", [j.id, next, j.next_exact]);
    if (!claim.rowCount) continue;
    // more than 6 hours late (server was off): skip instead of sending yesterday's morning list at night
    if (Date.now() - new Date(j.next_run_at).getTime() > 6 * 3600e3) {
      const msg = "Verpasst (Server war nicht erreichbar) / missed while the server was down";
      await q("insert into job_runs (job_id, trigger, finished_at, status, recipients, message) values ($1, 'schedule', now(), 'missed', $2, $3)", [j.id, j.recipients, msg]);
      await q("update jobs set last_status = 'missed', last_message = $2 where id = $1", [j.id, msg]);
      notify("jobs");
      continue;
    }
    await runJob(j, "schedule", log);
  }
}
