// Outlook appointments: items with the Outlook box ticked are sent as calendar invitations (iCalendar)
// to the addresses under "Assigned to". Only the Outlook sync job does this (Settings → Jobs), never a save.
//
// Each item keeps one UID, so a changed item updates the appointment in Outlook instead of adding a second one.
// The state of the last send is kept in calendar_sync: what was sent (snapshot), to whom, and the SEQUENCE number.
import crypto from "node:crypto";
import { config } from "./config.js";
import { q, pool } from "./db.js";
import { itemOut } from "./api.js";
import { loadStatuses } from "./statuses.js";
import { nextDue, parseYmd, DATE_RE } from "./schedule.js";
import { transport } from "./mail.js";

const TZID = "Europe/Berlin";
const DURATION_MIN = 30;   // appointments with a time last 30 minutes; without a time they are all-day
const p2 = (n) => String(n).padStart(2, "0");
const DOW = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const host = (() => { try { return new URL(config.publicUrl).hostname; } catch (_) { return "trackerapp"; } })();

// ---------- iCalendar text ----------
const esc = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
// lines longer than 75 octets are folded (continuation lines start with a space), without splitting a character
function fold(line) {
  const out = []; let cur = "", len = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (len + n > (out.length ? 74 : 75)) { out.push(cur); cur = ""; len = 0; }
    cur += ch; len += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}
const local = (d) => `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}T${p2(d.getHours())}${p2(d.getMinutes())}00`;
const dateOnly = (d) => `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`;
const utc = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const addrOf = (s) => { const m = String(s || "").match(/<([^>]+)>/); return (m ? m[1] : String(s || "")).trim(); };

const VTIMEZONE = [
  "BEGIN:VTIMEZONE", `TZID:${TZID}`,
  "BEGIN:DAYLIGHT", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "TZNAME:CEST", "DTSTART:19700329T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
  "BEGIN:STANDARD", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "TZNAME:CET", "DTSTART:19701025T030000", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD",
  "END:VTIMEZONE",
];

// The repeat rule of an item as RRULE. Day 31 is sent as "last day of the month" (the same as in the app).
// Day 29 or 30: Outlook skips months without that day, the app uses their last day (BYSETPOS would match the app,
// but Outlook does not read it reliably).
export function rrule(r, allDay) {
  const parts = [`FREQ=${{ day: "DAILY", week: "WEEKLY", month: "MONTHLY", year: "YEARLY" }[r.f]}`];
  if (r.i > 1) parts.push(`INTERVAL=${r.i}`);
  if (r.f === "week") { if (r.days && r.days.length) parts.push("BYDAY=" + r.days.map((d) => DOW[d]).join(",")); parts.push("WKST=MO"); }
  if (r.f === "year") parts.push(`BYMONTH=${r.m + 1}`);
  if (r.f === "month" || r.f === "year") {
    if (r.by === "nth") parts.push(`BYDAY=${r.nth === 5 ? -1 : r.nth}${DOW[r.dow]}`);
    else parts.push(`BYMONTHDAY=${r.d === -1 || r.d === 31 ? -1 : r.d}`);
  }
  if (r.until) {
    const end = parseYmd(r.until);
    parts.push("UNTIL=" + (allDay ? dateOnly(end) : utc(new Date(end.getFullYear(), end.getMonth(), end.getDate(), 23, 59, 59))));
  }
  return parts.join(";");
}

// Start of the appointment: one date, or the first occurrence of the rule on or after its "from" day. null = none.
export function firstStart(snap) {
  if (snap.rep) {
    const from = snap.rep.from && DATE_RE.test(snap.rep.from) ? parseYmd(snap.rep.from) : new Date(snap.created || Date.now());
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate());
    const at = nextDue({ rep: { ...snap.rep, until: "" } }, day);
    return at ? { at, allDay: !snap.rep.t } : null;
  }
  if (!snap.due) return null;
  const d = parseYmd(snap.due);
  if (snap.dueTime) { const [h, m] = snap.dueTime.split(":").map(Number); d.setHours(h, m, 0, 0); }
  return { at: d, allDay: !snap.dueTime };
}

// The invitation (METHOD:REQUEST) or the cancellation (METHOD:CANCEL) of one item's appointment
export function buildIcs(snap, { method, seq, organizer, attendees, lang }) {
  const start = firstStart(snap);
  if (!start) throw new Error("no date");
  const de = lang !== "en";
  const link = `${config.publicUrl}/trackerapp?item=${snap.num}`;
  const body = bodyOf(snap, de), desc = body.text;
  const L = ["BEGIN:VCALENDAR", "PRODID:-//TrackerApp//Outlook sync//DE", "VERSION:2.0", "CALSCALE:GREGORIAN", `METHOD:${method}`, ...(start.allDay ? [] : VTIMEZONE), "BEGIN:VEVENT",
    `UID:trackerapp-${snap.id}@${host}`, `SEQUENCE:${seq}`, `DTSTAMP:${utc(new Date())}`];
  if (start.allDay) {
    const next = new Date(start.at.getFullYear(), start.at.getMonth(), start.at.getDate() + 1);
    L.push(`DTSTART;VALUE=DATE:${dateOnly(start.at)}`, `DTEND;VALUE=DATE:${dateOnly(next)}`);
  } else {
    L.push(`DTSTART;TZID=${TZID}:${local(start.at)}`, `DTEND;TZID=${TZID}:${local(new Date(start.at.getTime() + DURATION_MIN * 60e3))}`);
  }
  if (snap.rep) L.push(`RRULE:${rrule(snap.rep, start.allDay)}`);
  L.push(`SUMMARY:${esc(snap.title)}`, `DESCRIPTION:${esc(desc)}`, ...(method === "CANCEL" ? [] : [`X-ALT-DESC;FMTTYPE=text/html:${esc(body.html)}`]), `URL:${link}`, `CLASS:${snap.private ? "PRIVATE" : "PUBLIC"}`,
    `ORGANIZER:mailto:${organizer}`, ...attendees.map((a) => `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a}`),
    `STATUS:${method === "CANCEL" ? "CANCELLED" : "CONFIRMED"}`, "TRANSP:OPAQUE");
  if (method !== "CANCEL" && !start.allDay) L.push("BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${esc(snap.title)}`, "TRIGGER:-PT15M", "END:VALARM");
  L.push("END:VEVENT", "END:VCALENDAR");
  return L.map(fold).join("\r\n") + "\r\n";
}

// ---------- sync ----------
const recipientsOf = (assigned) => [...new Set(String(assigned || "").split(/[;,\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))].sort();
// The notes go into the appointment body. Pictures are left out: they need a TrackerApp sign-in to load.
const notesHtmlOf = (h) => String(h || "").replace(/<img\b[^>]*>/gi, "").slice(0, 60000);
const snapshot = (it) => ({ id: it.id, num: it.num, title: it.title, due: it.due || "", dueTime: it.dueTime || "", rep: it.rep || null, private: !!it.private,
  notes: String(it.notes || "").slice(0, 8000), notesHtml: notesHtmlOf(it.notesHtml), created: it.createdAt });
const htmlEsc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
// The body of the appointment: the item's notes (formatted), then the item number with its link
function bodyOf(snap, de) {
  const link = `${config.publicUrl}/trackerapp?item=${snap.num}`;
  const ref = (de ? `TrackerApp-Eintrag ${snap.num}` : `TrackerApp item ${snap.num}`);
  const notes = String(snap.notes || "").trim();
  const text = (notes ? notes + "\n\n" : "") + ref + "\n" + link;
  const inner = snap.notesHtml && snap.notesHtml.replace(/<[^>]*>|&nbsp;|\s/g, "") ? snap.notesHtml : notes ? htmlEsc(notes).replace(/\n/g, "<br>") : "";
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="font-family:Calibri,Arial,sans-serif;font-size:11pt">`
    + (inner ? `<div>${inner}</div><hr style="border:0;border-top:1px solid #ccc;margin:12px 0">` : "")
    + `<div style="color:#555">${htmlEsc(ref)}: <a href="${htmlEsc(link)}">${htmlEsc(link)}</a></div></body></html>`;
  return { text, html };
}
const hashOf = (snap, to) => crypto.createHash("sha256").update(JSON.stringify({ ...snap, created: undefined, to })).digest("hex");

async function send(mail, snap, method, seq, to, lang) {
  const de = lang !== "en";
  const organizer = addrOf(mail.from);
  const ics = buildIcs(snap, { method, seq, organizer, attendees: to, lang });
  const cancel = method === "CANCEL";
  const subject = (cancel ? (de ? "Abgesagt: " : "Cancelled: ") : "") + snap.title;
  // Outlook / Exchange take the mail body as the body of the appointment: the notes, then the link
  const body = cancel ? null : bodyOf(snap, de);
  const text = cancel ? (de ? `Der Termin zu TrackerApp-Eintrag ${snap.num} wurde abgesagt.` : `The appointment for TrackerApp item ${snap.num} was cancelled.`) : body.text;
  await mail.send({ to: to.join(", "), subject: subject.slice(0, 200), text, ...(body ? { html: body.html } : {}), icalEvent: { method, filename: cancel ? "cancel.ics" : "invite.ics", content: ics } });
}

// One run of the Outlook sync job. Returns counts for the job's run record.
//  - ticked, with a date or repeat rule, with addresses and not closed: sent, or sent again when something changed
//  - sent before but no longer so (box unticked, closed, deleted, no date or no addresses): cancelled
//  - addresses removed from an item: those get a cancellation
// `only` (a list of item ids) limits a run to these items: for tests, so real items stay untouched
export async function syncCalendar({ lang = "de", mail: given, only } = {}) {
  const mail = given || (await transport());
  if (!mail) throw new Error(lang === "en" ? "No mail server is set up (Settings → Mail)" : "Kein Mailserver eingerichtet (Einstellungen → Mail)");
  const { list } = await loadStatuses(pool);
  const closed = new Set(list.filter((s) => s.closed).map((s) => s.id));
  const items = new Map((await q("select * from items")).rows.map((r) => [r.id, itemOut(r)]));
  const state = new Map((await q("select * from calendar_sync")).rows.map((r) => [r.item_id, r]));
  const c = { sent: 0, updated: 0, cancelled: 0, unchanged: 0, skipped: 0, errors: [] };
  // Outlook.com / Exchange turn an invitation into a meeting and drop the organizer (the sending account) from it:
  // an invitation only to the own address has no recipient left and is refused (550 InvalidRecipientsException)
  const own = String(addrOf(mail.from) || "").toLowerCase();
  let stop = "";
  const ids = new Set([...[...items.values()].filter((i) => i.outlook).map((i) => i.id), ...state.keys()].filter((id) => !only || only.includes(id)));

  for (const id of ids) {
    const it = items.get(id), row = state.get(id);
    const live = row && row.recipients && row.recipients.length && row.status !== "cancelled";
    const all = it ? recipientsOf(it.assigned) : [];
    const to = all.filter((a) => a.toLowerCase() !== own);
    const snap = it ? snapshot(it) : null;
    const wanted = !!(it && it.outlook && !closed.has(it.status) && to.length && firstStart(snap));
    if (stop) { c.errors.length < 6 && c.errors.push((it ? it.num : id) + ": " + stop); continue; }
    try {
      if (wanted) {
        const h = hashOf(snap, to);
        if (live && row.hash === h) { c.unchanged++; continue; }
        const seq = row ? row.seq + 1 : 0;
        await send(mail, snap, "REQUEST", seq, to, lang);
        const gone = live ? row.recipients.filter((a) => !to.includes(a) && a.toLowerCase() !== own) : [];
        if (gone.length) await send(mail, snap, "CANCEL", seq, gone, lang);
        await q(`insert into calendar_sync (item_id, seq, hash, recipients, snapshot, status, message, sent_at) values ($1, $2, $3, $4, $5, 'sent', '', now())
                 on conflict (item_id) do update set seq = excluded.seq, hash = excluded.hash, recipients = excluded.recipients, snapshot = excluded.snapshot,
                   status = 'sent', message = '', sent_at = now()`, [id, seq, h, to, JSON.stringify(snap)]);
        live ? c.updated++ : c.sent++;
      } else if (live) {
        const old = row.snapshot || snap, seq = row.seq + 1, rcpt = row.recipients.filter((a) => a.toLowerCase() !== own);
        if (rcpt.length) await send(mail, { ...old, title: (snap && snap.title) || old.title }, "CANCEL", seq, rcpt, lang);
        if (it) await q("update calendar_sync set seq = $2, hash = null, status = 'cancelled', message = '', sent_at = now() where item_id = $1", [id, seq]);
        else await q("delete from calendar_sync where item_id = $1", [id]);
        c.cancelled++;
      } else {
        if (row && !it) await q("delete from calendar_sync where item_id = $1", [id]);
        else if (it && it.outlook) {
          // ticked, but not ready yet: no date, no address or closed
          const why = closed.has(it.status) ? "closed" : !to.length ? (all.length ? "own_address" : "no_recipients") : "no_date";
          await q(`insert into calendar_sync (item_id, seq, recipients, status, message) values ($1, -1, '{}', 'waiting', $2)
                   on conflict (item_id) do update set status = 'waiting', message = $2`, [id, why]);
          c.skipped++;
        }
        // unticked and never sent (or already cancelled): forget a "waiting" or failed first try; a cancelled one
        // stays, so a new invitation later gets a higher SEQUENCE than the cancellation
        else if (row && row.seq < 0) await q("delete from calendar_sync where item_id = $1", [id]);
      }
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 300);
      c.errors.push((it ? it.num : id) + ": " + msg);
      await q(`insert into calendar_sync (item_id, seq, recipients, status, message) values ($1, -1, '{}', 'error', $2)
               on conflict (item_id) do update set status = 'error', message = $2`, [id, msg]);
      // refused for good (5xx, e.g. the account is throttled): stop this run instead of making it worse
      if (+(e && e.responseCode) >= 500) stop = lang === "en" ? "not tried, run stopped after a refused mail" : "nicht versucht, Lauf nach abgewiesener Mail beendet";
    }
  }
  return c;
}

// What the item window shows about an item's appointment
export async function calendarStates() {
  const rows = (await q("select item_id, status, message, recipients, sent_at from calendar_sync")).rows;
  return new Map(rows.map((r) => [r.item_id, { status: r.status, message: r.message || "", to: r.recipients || [], at: r.sent_at ? new Date(r.sent_at).getTime() : null }]));
}
