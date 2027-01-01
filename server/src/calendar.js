// Outlook appointments: items with the Outlook box ticked become appointments in the Outlook calendar of the account
// connected under Settings → Mail (Microsoft Graph). Pictures in the notes and attached files go along as attachments. Addresses under "Assigned to" are invited as attendees; Outlook
// sends their invitations, updates and cancellations itself. Only the Outlook sync job does this, never a save.
//
// A second Microsoft account can be connected there: items assigned to its address go to that account instead.
//
// calendar_sync keeps per item the Graph event id, what was written last (snapshot, hash) and the attendees.
// Appointments sent by the first version as mail invitations (iCalendar, no event id) get a mail cancellation once.
import crypto from "node:crypto";
import { config } from "./config.js";
import { q, pool, tx, notify } from "./db.js";
import { itemOut } from "./api.js";
import { loadStatuses, firstOpen } from "./statuses.js";
import { readBlob } from "./files.js";
import { nextDue, parseYmd, cleanRep, DATE_RE } from "./schedule.js";
import { transport, graphToken, mailView, workInfo, setWorkOff, removeWork } from "./mail.js";

const TZID = "Europe/Berlin";
const DURATION_MIN = 15;   // default length of appointments with a time (set on the Outlook job); without a time they are all-day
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
// The notes go into the appointment body, without pictures: they need a TrackerApp sign-in to load (they become attachments)
const notesHtmlOf = (h) => String(h || "").replace(/<img\b[^>]*>/gi, "").slice(0, 60000);
const snapshot = (it) => ({ id: it.id, num: it.num, title: it.title, due: it.due || "", dueTime: it.dueTime || "", rep: it.rep || null, private: !!it.private,
  notes: String(it.notes || "").slice(0, 8000), notesHtml: notesHtmlOf(it.notesHtml), created: it.createdAt });
const htmlEsc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
// Where a picture was, the text names its attachment. The snapshot holds "[image: name]", written in the language of the sync
const imageWord = (text, de) => text.replace(/\[image: /g, de ? "[Bild: " : "[Image: ");
// The files of an item: pictures in the notes (in their order), then the attached ones; each name only once
async function filesOf(it) {
  const pics = [...String(it.notesHtml || "").matchAll(/<img\b[^>]*\bdata-asset="([a-f0-9]{32})"/g)].map((m) => m[1]);
  const ids = [...new Set([...pics, ...(it.attachments || []).map((a) => a.id)])];
  if (!ids.length) return [];
  const known = new Map((await q("select id, name, mime, size from files where id = any($1)", [ids])).rows.map((r) => [r.id, r]));
  const own = new Map((it.attachments || []).map((a) => [a.id, a.name])), used = new Set();
  return ids.filter((id) => known.has(id)).map((id) => {
    const r = known.get(id), full = String(own.get(id) || r.name || "file").slice(0, 200), dot = full.lastIndexOf(".");
    let name = full;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = dot > 0 ? `${full.slice(0, dot)} (${n})${full.slice(dot)}` : `${full} (${n})`;
    used.add(name.toLowerCase());
    return { id, name, mime: r.mime, size: +r.size };
  });
}
// Put the attachment names into the notes of a snapshot
function namePictures(snap, it, files) {
  const name = new Map(files.map((f) => [f.id, f.name])), pics = [...String(it.notesHtml || "").matchAll(/<img\b[^>]*>/gi)].map((m) => name.get((m[0].match(/data-asset="([a-f0-9]{32})"/) || [])[1]) || "");
  const notes = String(it.notes || "");
  let n = 0;
  if ((notes.match(/\[image\]/g) || []).length === pics.length) snap.notes = notes.replace(/\[image\]/g, (m) => { const x = pics[n++]; return x ? `[image: ${x}]` : m; }).slice(0, 8000);
  n = 0;
  if (snap.notesHtml !== undefined) snap.notesHtml = String(it.notesHtml || "").replace(/<img\b[^>]*>/gi, () => { const x = pics[n++]; return x ? `<em>${htmlEsc(`[image: ${x}]`)}</em>` : ""; }).slice(0, 60000);
  snap.files = files.map((f) => [f.id, f.name]);
}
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
  return { text: imageWord(text, de), html: imageWord(html, de) };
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

// ---------- Microsoft Graph ----------
const WIN_TZ = "W. Europe Standard Time";   // Europe/Berlin in the Windows names Graph uses
const GRAPH = "https://graph.microsoft.com/v1.0";
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const INDEX = ["", "first", "second", "third", "fourth", "last"];
const ymd = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const isoLocal = (d) => `${ymd(d)}T${p2(d.getHours())}:${p2(d.getMinutes())}:00`;

// The repeat rule as a Graph recurrence. Day 31 / last day → dayOfMonth 31 (Outlook then uses the last day of shorter months).
export function graphRecurrence(r, start) {
  const pattern = { interval: r.i || 1 };
  if (r.f === "day") pattern.type = "daily";
  else if (r.f === "week") Object.assign(pattern, { type: "weekly", daysOfWeek: (r.days && r.days.length ? r.days : [start.getDay()]).map((d) => DAYS[d]), firstDayOfWeek: "monday" });
  else {
    const year = r.f === "year";
    if (r.by === "nth") Object.assign(pattern, { type: year ? "relativeYearly" : "relativeMonthly", daysOfWeek: [DAYS[r.dow]], index: INDEX[r.nth] });
    else Object.assign(pattern, { type: year ? "absoluteYearly" : "absoluteMonthly", dayOfMonth: r.d === -1 ? 31 : r.d });
    if (year) pattern.month = r.m + 1;
  }
  const range = r.until ? { type: "endDate", startDate: ymd(start), endDate: r.until } : { type: "noEnd", startDate: ymd(start) };
  return { pattern, range: { ...range, recurrenceTimeZone: WIN_TZ } };
}

// The Graph event of an item. attendees: the addresses under "Assigned to" without the own account.
export function graphEvent(snap, attendees, lang, duration = DURATION_MIN) {
  const start = firstStart(snap);
  if (!start) throw new Error("no date");
  if (start.allDay) start.at = new Date(start.at.getFullYear(), start.at.getMonth(), start.at.getDate());   // all-day: midnight to midnight
  const end = start.allDay ? new Date(start.at.getFullYear(), start.at.getMonth(), start.at.getDate() + 1) : new Date(start.at.getTime() + duration * 60e3);
  return {
    subject: String(snap.title || "").slice(0, 255),
    body: { contentType: "html", content: bodyOf(snap, lang !== "en").html },
    start: { dateTime: isoLocal(start.at), timeZone: WIN_TZ },
    end: { dateTime: isoLocal(end), timeZone: WIN_TZ },
    isAllDay: start.allDay,
    recurrence: snap.rep ? graphRecurrence(snap.rep, start.at) : null,
    sensitivity: snap.private ? "private" : "normal",
    showAs: start.allDay ? "free" : "busy",
    isReminderOn: !start.allDay,
    reminderMinutesBeforeStart: 15,
    attendees: attendees.map((a) => ({ emailAddress: { address: a }, type: "required" })),
  };
}

// A small Graph client for the events of a connected account, "main" or "work" (tests pass their own)
export function graphClient(account = "main") {
  // errors say which account they belong to, so trouble with one doesn't stop the other
  const mark = (e) => { e.account = account; if (account === "work" && e.status !== 404) e.message = "Zweites Konto / second account: " + e.message; return e; };
  const call = (...a) => request(...a).catch((e) => { throw mark(e); });
  async function request(method, path, body, kind) {
    const r = await fetch(GRAPH + path, {
      method, headers: { Authorization: "Bearer " + (await graphToken(kind, account)), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(path.includes("/attachments") ? 120000 : 30000),
    });
    if (r.status === 204) return null;
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(`Microsoft Graph ${r.status}: ${(data.error && (data.error.message || data.error.code)) || r.statusText}`.slice(0, 300)); e.status = r.status; throw e; }
    return data;
  }
  const at = (kind, list, id) => (kind === "task" ? `/me/todo/lists/${encodeURIComponent(list)}/tasks/${encodeURIComponent(id)}` : `/me/events/${encodeURIComponent(id)}`) + "/attachments";
  const scope = (kind) => (kind === "task" ? "tasks" : "calendar");
  // up to 3 MB in one request, larger files in pieces (upload session)
  async function attach(kind, list, id, f) {
    const path = at(kind, list, id);
    if (f.data.length < 3e6) return (await call("POST", path, { "@odata.type": kind === "task" ? "#microsoft.graph.taskFileAttachment" : "#microsoft.graph.fileAttachment", name: f.name, contentType: f.mime, contentBytes: f.data.toString("base64") }, scope(kind))).id;
    const info = { attachmentType: "file", name: f.name, size: f.data.length };
    const s = await call("POST", path + "/createUploadSession", kind === "task" ? { attachmentInfo: info } : { AttachmentItem: info }, scope(kind));
    const url = new URL(s.uploadUrl + (kind === "task" ? "/content" : ""));
    if (url.protocol !== "https:" || !/(^|\.)(microsoft\.com|office\.com|office365\.com|live\.com)$/.test(url.hostname)) throw mark(new Error("unexpected upload address " + url.hostname));
    let loc = "";
    for (let from = 0; from < f.data.length; from += 3145728) {
      const part = f.data.subarray(from, from + 3145728);
      const r = await fetch(url, { method: "PUT", body: part, signal: AbortSignal.timeout(120000), headers: { "Content-Type": "application/octet-stream", "Content-Range": `bytes ${from}-${from + part.length - 1}/${f.data.length}`,
        // the address for appointments carries its own permission and must not get the token
        ...(kind === "task" ? { Authorization: "Bearer " + (await ready(scope(kind))) } : {}) } });
      if (!r.ok) { const e = new Error(`upload ${r.status} ${(await r.text().catch(() => "")).slice(0, 150)}`); e.status = r.status; throw mark(e); }
      loc = r.headers.get("location") || loc;
    }
    const m = loc.match(/attachments(?:\('([^']+)'\)|\/([^/?]+))/i);
    if (m) return decodeURIComponent(m[1] || m[2]);
    const hit = ((await call("GET", path, null, scope(kind))).value || []).filter((x) => x.name === f.name).pop();
    return hit ? hit.id : "";
  }
  const ready = (kind) => graphToken(kind, account).catch((e) => { throw mark(e); });   // is there access at all?
  return {
    attach, detach: (kind, list, id, att) => call("DELETE", at(kind, list, id) + "/" + encodeURIComponent(att), null, scope(kind)),
    ready,
    create: (ev) => call("POST", "/me/events", ev),
    update: (id, ev) => call("PATCH", "/me/events/" + encodeURIComponent(id), ev),
    remove: (id) => call("DELETE", "/me/events/" + encodeURIComponent(id)),
    // Microsoft To Do: the list "TrackerApp" (made when missing) and its tasks
    taskList: async (name) => {
      const lists = (await call("GET", "/me/todo/lists?$top=100", null, "tasks")).value || [];
      const hit = lists.find((l) => l.displayName === name);
      return hit ? hit.id : (await call("POST", "/me/todo/lists", { displayName: name }, "tasks")).id;
    },
    // null = deleted in To Do
    getTask: (list, id) => call("GET", `/me/todo/lists/${encodeURIComponent(list)}/tasks/${encodeURIComponent(id)}`, null, "tasks").catch((e) => { if (e.status === 404) return null; throw e; }),
    listTasks: async (list) => {
      const out = []; let path = `/me/todo/lists/${encodeURIComponent(list)}/tasks?$top=100`;
      for (let n = 0; path && n < 100; n++) {
        const r = await call("GET", path, null, "tasks");
        out.push(...(r.value || []));
        const next = r["@odata.nextLink"] || "";
        path = next.startsWith(GRAPH) ? next.slice(GRAPH.length) : "";
      }
      return out;
    },
    createTask: (list, t) => call("POST", `/me/todo/lists/${encodeURIComponent(list)}/tasks`, t, "tasks"),
    updateTask: (list, id, t) => call("PATCH", `/me/todo/lists/${encodeURIComponent(list)}/tasks/${encodeURIComponent(id)}`, t, "tasks"),
    removeTask: (list, id) => call("DELETE", `/me/todo/lists/${encodeURIComponent(list)}/tasks/${encodeURIComponent(id)}`, null, "tasks"),
  };
}

// An item as a To Do task: title, notes as text, importance from the priority, due day, done when the item is closed.
// To Do knows only the due day; a time goes into the text and sets the reminder (15 minutes before, like appointments).
// Repeating items: one task at a time for the occurrence `occ`. TrackerApp writes the next one when it is ticked off,
// so the task always follows the rule of the item (Microsoft doesn't document how its own repeating tasks behave here).
const TASK_LIST = "TrackerApp";
function taskSnap(it, done, occ) {
  const s = { title: it.title, prio: it.prio, done, notes: String(it.notes || "").slice(0, 8000), num: it.num };
  const rep = cleanRep(it.rep);
  if (rep) Object.assign(s, { rep, due: occ || "", dueTime: rep.t || "" });
  else if (it.due) Object.assign(s, { due: it.due, dueTime: it.dueTime || "" });
  return s;
}
// The occurrence a repeating item's task stands for: kept until it is ticked off (also when overdue), then the next
// one after it, but never one that has passed meanwhile. "" = the rule has ended.
export function occurrence(rep, last, ticked, now = new Date()) {
  if (last && !ticked) return last;
  let from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (last) { const d = parseYmd(last), after = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1); if (after > from) from = after; }
  const at = nextDue({ rep }, from);
  return at ? ymd(at) : "";
}
export function graphTask(t, lang) {
  const de = lang !== "en", link = `${config.publicUrl}/trackerapp?item=${t.num}`;
  const notes = imageWord(String(t.notes || ""), de).trim();
  const head = [t.due && t.dueTime ? (de ? "Uhrzeit: " : "Time: ") + t.dueTime : "", t.rep ? (de ? "Wiederkehrend: Nach dem Abhaken kommt die nächste Aufgabe." : "Repeating: the next task follows when this one is ticked off.") : ""].filter(Boolean).join("\n");
  const dates = {};
  if (t.due) {
    dates.dueDateTime = { dateTime: t.due + "T00:00:00", timeZone: WIN_TZ };
    const at = parseYmd(t.due);
    if (t.dueTime) { const [h, m] = t.dueTime.split(":").map(Number); at.setHours(h, m - 15, 0, 0); } else at.setHours(config.reminderMorningHour, 0, 0, 0);
    dates.isReminderOn = !t.done && at > new Date();
    if (dates.isReminderOn) dates.reminderDateTime = { dateTime: isoLocal(at), timeZone: WIN_TZ };
  }
  return {
    ...dates,
    title: String(t.title || "").slice(0, 255),
    body: { contentType: "text", content: (head ? head + "\n\n" : "") + (notes ? notes + "\n\n" : "") + (de ? `TrackerApp-Eintrag ${t.num}` : `TrackerApp item ${t.num}`) + "\n" + link },
    importance: ["asap", "vhigh", "high"].includes(t.prio) ? "high" : t.prio === "low" ? "low" : "normal",
    status: t.done ? "completed" : "notStarted",
  };
}

// A task ticked off in To Do closes its item (unticked again: back to the status it had). Only the status changes.
// Returns the status before, or null when somebody changed it meanwhile.
async function setItemStatus(id, from, to) {
  return tx(async (c) => {
    const row = (await c.query("select status, title from items where id = $1 for update", [id])).rows[0];
    if (!row || row.status !== from || from === to) return null;
    await c.query("update items set status = $2, updated_at = now() where id = $1", [id, to]);
    await c.query("insert into change_log (action, item_id, item_title, by_user, changes) values ('status', $1, $2, 'todo', $3)", [id, row.title, JSON.stringify([{ field: "status", from, to }])]);
    return from;
  });
}

// Every two minutes: which tasks were ticked off (or unticked again) in To Do? Those items are synced, the rest is left alone.
export async function pollTasks(log) {
  const all = (await q("select item_id, event_id, snapshot, account from calendar_sync where kind = 'task' and status = 'sent' and event_id is not null")).rows
    .filter((r) => r.snapshot && (!r.snapshot.done || r.snapshot.was));
  const ids = []; let failed = null;
  for (const account of ["main", "work"]) {
    const rows = all.filter((r) => r.account === account);
    if (!rows.length) continue;
    try {
      if (!testGraph) { const a = account === "work" ? await workInfo() : (await mailView()).oauth; if (!a || !a.tasks) continue; }
      const g = clientOf(account);
      const tasks = new Map((await g.listTasks(await g.taskList(TASK_LIST))).map((t) => [t.id, t]));
      ids.push(...rows.filter((r) => { const t = tasks.get(r.event_id); return t && (t.status === "completed") !== !!r.snapshot.done; }).map((r) => r.item_id));
    } catch (e) { failed = e; }
  }
  if (failed && log) log.warn({ err: String(failed.message || failed) }, "To Do check failed");
  if (!ids.length) return;
  const job = (await q("select lang, duration_min from jobs where action = 'outlook_sync' order by created_at limit 1")).rows[0];
  const c = await syncCalendar({ lang: (job && job.lang) || "de", duration: (job && job.duration_min) || DURATION_MIN, only: ids });
  if (log) log[c.errors.length ? "warn" : "info"]({ ticked: c.ticked, ...(c.errors.length ? { errors: c.errors } : {}) }, "To Do check");
}

// One run of the Outlook sync job. Returns counts for the job's run record.
//  - ticked, with a date or repeat rule and not closed: an appointment in the own calendar, updated when the item changed
//  - written before but no longer so (box unticked, closed, deleted, date removed): the appointment is deleted
//    (Outlook sends the attendees a cancellation)
// graph / mail: for tests. `only` (a list of item ids) limits a run to these items, so real items stay untouched.
// One sync at a time: the job and the syncs after a save never write the same item twice at once
let serial = Promise.resolve();
export function syncCalendar(opts) {
  const run = serial.then(() => syncRun(opts || {}));
  serial = run.catch(() => {});
  return run;
}

// Right after an item is saved or deleted: sync just that item (a few seconds later, so quick saves go out once).
// Only when the Microsoft calendar is connected; the Outlook job stays the safety net (it retries failures).
const soon = new Set();
let soonTimer = null;
export function syncSoon(id, log) {
  soon.add(String(id));
  clearTimeout(soonTimer);
  soonTimer = setTimeout(async () => {
    const ids = [...soon]; soon.clear();
    try {
      const m = await mailView();
      if (!testGraph && !(m.oauth && (m.oauth.calendar || m.oauth.tasks)) && !(await workInfo())) return;
      const job = (await q("select lang, duration_min from jobs where action = 'outlook_sync' order by created_at limit 1")).rows[0];
      const c = await syncCalendar({ lang: (job && job.lang) || "de", duration: (job && job.duration_min) || DURATION_MIN, only: ids });
      if (c.sent + c.updated + c.cancelled + c.errors.length) notify("items");
      if (log && c.errors.length) log.warn({ items: ids, errors: c.errors }, "outlook sync after save failed");
    } catch (e) { if (log) log.warn({ items: ids, err: String(e.message || e) }, "outlook sync after save failed"); }
  }, 3000);
}

// Items that belong to the second account, or are there but don't belong any more: after it was connected or changed
export async function syncWorkItems(log) {
  const w = await workInfo();
  const there = new Set((await q("select item_id from calendar_sync where account = 'work'")).rows.map((r) => r.item_id));
  for (const r of (await q("select id, assigned from items where outlook")).rows) if (there.has(r.id) !== forWork(w, r.assigned)) syncSoon(r.id, log);
}
const forWork = (w, assigned) => !!w && recipientsOf(assigned).some((a) => w.addresses.includes(a));

// Remove the second account: its appointments and tasks move to the other account first. force: leave them there.
export async function leaveWork(force, log) {
  const rows = async () => (await q("select item_id from calendar_sync where account = 'work' and event_id is not null")).rows.map((r) => r.item_id);
  const ids = await rows();
  if (!force && ids.length) {
    await setWorkOff(true);
    let c = null, failed = "";
    try {
      const job = (await q("select lang, duration_min from jobs where action = 'outlook_sync' order by created_at limit 1")).rows[0];
      c = await syncCalendar({ lang: (job && job.lang) || "de", duration: (job && job.duration_min) || DURATION_MIN, only: ids });
    } catch (e) { failed = String(e.message || e); }
    const left = (await rows()).length;
    if (left || failed) {
      await setWorkOff(false); await syncWorkItems(log);   // back to how it was
      throw Object.assign(new Error(`${left} of ${ids.length} entries could not be moved: ${(c && c.errors[0]) || failed}`.slice(0, 400)), { statusCode: 409, code: "work_not_empty" });
    }
  }
  await q("delete from calendar_sync where account = 'work'");
  await removeWork();
  ids.forEach((id) => syncSoon(id, log));
}

let testGraph = null;   // tests only: a fake Graph client for the syncs after a save (with .work for the second account)
export const setTestGraph = (g) => { testGraph = g; };
const clientOf = (account) => (testGraph ? (account === "work" && testGraph.work) || testGraph : graphClient(account));
async function syncRun({ lang = "de", graph, mail: givenMail, only, duration = DURATION_MIN } = {}) {
  // per account: its client, its To Do list and why its run was stopped
  const accs = {};
  const acc = (name) => (accs[name] = accs[name] || { g: graph ? (name === "work" && graph.work) || graph : clientOf(name), listId: null, taskMap: null, stop: "" });
  const work = await workInfo();
  const { list } = await loadStatuses(pool);
  const closed = new Set(list.filter((x) => x.closed).map((x) => x.id));
  const items = new Map((await q("select * from items")).rows.map((r) => [r.id, itemOut(r)]));
  const state = new Map((await q("select * from calendar_sync")).rows.map((r) => [r.item_id, r]));
  const c = { sent: 0, updated: 0, cancelled: 0, unchanged: 0, skipped: 0, ticked: 0, errors: [] };
  const ids = new Set([...[...items.values()].filter((i) => i.outlook).map((i) => i.id), ...state.keys()].filter((id) => !only || only.includes(id)));
  // the own account is the organizer: it is not invited to its own appointment
  let own = "";
  try { const m = givenMail || (await transport()); own = String(addrOf(m && m.from) || "").toLowerCase(); } catch (_) {}
  let mailT = givenMail || null;
  // appointments of the first version (mail invitations): cancel them by mail once, before the calendar takes over
  const legacyCancel = async (row, snap) => {
    const rcpt = (row.recipients || []).filter((a) => a.toLowerCase() !== own);
    if (!rcpt.length) return;
    mailT = mailT || (await transport());
    if (!mailT) return;
    await send(mailT, row.snapshot || snap, "CANCEL", row.seq + 1, rcpt, lang);
  };
  const save = (id, f) => q(`insert into calendar_sync (item_id, seq, hash, recipients, snapshot, status, message, sent_at, event_id, kind, account, files) values ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9, $10, $11)
    on conflict (item_id) do update set seq = excluded.seq, hash = excluded.hash, recipients = excluded.recipients, snapshot = excluded.snapshot,
      status = excluded.status, message = excluded.message, sent_at = now(), event_id = excluded.event_id, kind = excluded.kind, account = excluded.account, files = excluded.files`,
    [id, f.seq, f.hash, f.to, f.snap ? JSON.stringify(f.snap) : null, f.status, f.message || "", f.eventId || null, f.kind || "event", f.account || "main", JSON.stringify(f.files || {})]);

  const todoList = async (a) => (a.listId = a.listId || (await a.g.taskList(TASK_LIST)));
  // the task as it is in To Do now: one by one for a few items, the whole list once for a full run
  const taskNow = async (a, tid) => {
    if (only) return a.g.getTask(await todoList(a), tid);
    a.taskMap = a.taskMap || new Map((await a.g.listTasks(await todoList(a))).map((t) => [t.id, t]));
    return a.taskMap.get(tid) || null;
  };
  const closeTo = (list.find((x) => x.id === "done" && x.closed) || list.find((x) => x.closed) || {}).id;
  const unhandled = (e) => e.status !== 404;   // already gone in Outlook / To Do: fine
  // remove what a row points at: an appointment, a task, or a mail invitation of the first version
  const drop = async (row, snap) => {
    const a = acc(row.account || "main");
    if (row.event_id && row.kind === "task") { try { await a.g.removeTask(await todoList(a), row.event_id); } catch (e) { if (unhandled(e)) throw e; } }
    else if (row.event_id) { try { await a.g.remove(row.event_id); } catch (e) { if (unhandled(e)) throw e; } }
    else await legacyCancel(row, snap);
  };

  // Bring the attachments of an appointment / task in line with the item's files. have: what is there already.
  // A file Microsoft refuses for good is noted and not tried again until the item changes; other trouble stops here and is tried again.
  const syncFiles = async (at, id, kind, objId, files, have) => {
    const l = kind === "task" ? await todoList(at) : null, permanent = (e) => e.status >= 400 && e.status < 500 && ![401, 403, 408, 429].includes(e.status);
    const note = () => q("update calendar_sync set files = $2, message = $3, status = 'sent' where item_id = $1", [id, JSON.stringify(have), files.filter((f) => have[f.id] && have[f.id].err).map((f) => `${f.name} (${have[f.id].err})`).join(", ").slice(0, 300)]);
    for (const old of Object.keys(have)) {
      if (files.some((f) => f.id === old && (have[old].err || f.name === have[old].name))) continue;   // renamed: sent again, so text and attachment match
      if (have[old].id) { try { await at.g.detach(kind, l, objId, have[old].id); } catch (e) { if (!permanent(e)) throw e; } }
      delete have[old]; await note();
    }
    for (const f of files) {
      if (have[f.id]) continue;
      if (kind === "task" && f.size > 25e6) { have[f.id] = { err: "max. 25 MB" }; await note(); continue; }
      try {
        let data = null;
        try { data = await readBlob(f.id); } catch (_) { have[f.id] = { err: "file missing" }; }
        if (data) have[f.id] = { id: await at.g.attach(kind, l, objId, { name: f.name, mime: f.mime, data }), name: f.name };
      } catch (e) {
        if (!permanent(e)) { e.message = `${f.name}: ${e.message}`; throw e; }
        have[f.id] = { err: String(e.message || e).slice(0, 120) };
      }
      await note();
    }
    await note();
  };

  for (const id of ids) {
    const it = items.get(id), row = state.get(id);
    // assigned to the address of the second account: the entry belongs there, otherwise to the main account
    const account = it && it.outlook ? (forWork(work, it.assigned) ? "work" : "main") : (row && row.account) || "main";
    const at = acc(account), g = at.g, from = row && row.event_id ? row.account || "main" : account;
    const stop = at.stop || acc(from).stop;
    if (stop) { if (c.errors.length < 6) c.errors.push((it ? it.num : id) + ": " + stop); continue; }
    // the account's own address is the organizer, not an attendee
    const to = it ? recipientsOf(it.assigned).filter((a) => (account === "work" ? !work.addresses.includes(a) : a !== own)) : [];
    const snap = it ? snapshot(it) : null;
    let isClosed = !!(it && closed.has(it.status));
    // items with the choice "task" become To Do tasks (closed = completed), a date is not needed there;
    // the others become appointments once they have a date or rule
    const kind = it && it.outlook ? (it.outlookKind === "task" ? "task" : !isClosed && firstStart(snap) ? "event" : null) : null;
    const legacy = row && !row.event_id && row.seq >= 0 && row.status === "sent" && (row.recipients || []).length;
    const live = row && (row.event_id || legacy);
    try {
      if (kind) {
        const same = row && row.event_id && (row.kind || "event") === kind && from === account;
        let tsnap = null, was = "", nextTask = false;
        if (kind === "task") {
          const was1 = row && row.event_id && row.kind === "task";   // a task before, perhaps in the other account
          const old = (was1 && row.snapshot) || {}, rep = cleanRep(it.rep);
          const sameRep = !!rep && JSON.stringify(cleanRep(old.rep)) === JSON.stringify(rep);
          let occ = rep ? occurrence(rep, sameRep ? old.due : "", false) : "";
          was = isClosed ? old.was || "" : "";
          // compared with what was written last, so a change made in TrackerApp is never mistaken for a tick in To Do
          const t = was1 && row.status !== "error" ? await taskNow(acc(from), row.event_id) : null;
          if (t && t.status === "completed" && !old.done && !isClosed) {
            const next = sameRep && old.due ? occurrence(rep, old.due, true) : "";
            if (next) { occ = next; nextTask = true; c.ticked++; }
            else if (closeTo && (await setItemStatus(id, it.status, closeTo))) { was = it.status; it.status = closeTo; isClosed = true; c.ticked++; notify("items"); notify("log"); }
          } else if (t && t.status !== "completed" && old.done && old.was && isClosed) {
            const back = list.some((x) => x.id === old.was && !x.closed) ? old.was : firstOpen(list);
            if (await setItemStatus(id, it.status, back)) { it.status = back; isClosed = false; was = ""; notify("items"); notify("log"); }
          }
          tsnap = taskSnap(it, isClosed, occ);
        }
        const files = await filesOf(it);
        if (files.length) namePictures(kind === "task" ? tsnap : snap, it, files);
        const h = kind === "task" ? crypto.createHash("sha256").update(JSON.stringify({ task: tsnap })).digest("hex")
          // the length only matters for appointments with a time: a new length updates those, not the all-day ones
          : hashOf(firstStart(snap).allDay || duration === 30 ? snap : { ...snap, duration }, to);
        const have = same && !nextTask ? { ...(row.files || {}) } : {};
        if (same && row.hash === h) {
          // the text is up to date; files may be missing after an interrupted upload
          if (files.every((f) => have[f.id]) && Object.keys(have).every((x) => files.some((f) => f.id === x))) { c.unchanged++; continue; }
          await syncFiles(at, id, kind, row.event_id, files, have); c.updated++; continue;
        }
        if (live && !same && g.ready) await g.ready(kind === "task" ? "tasks" : "calendar");   // remove nothing before the new place is reachable
        if (live && !same) await drop(row, snap);   // other account, appointment ↔ task, or a mail invitation of the first version
        let objId = same && !nextTask ? row.event_id : null;   // the ticked task stays in To Do as done
        // a due day taken away: a new task, since Microsoft doesn't document how to clear it
        if (objId && kind === "task" && row.snapshot && row.snapshot.due && !tsnap.due) { await drop(row, snap); objId = null; }
        if (kind === "task") {
          const t = graphTask(tsnap, lang), l = await todoList(at);
          if (objId) { try { await g.updateTask(l, objId, t); } catch (e) { if (unhandled(e)) throw e; objId = null; } }
          if (!objId) { objId = (await g.createTask(l, t)).id; for (const x of Object.keys(have)) delete have[x]; }
        } else {
          const ev = graphEvent(snap, to, lang, duration);
          if (objId) { try { await g.update(objId, ev); } catch (e) { if (unhandled(e)) throw e; objId = null; } }   // deleted in Outlook: write it again
          if (!objId) { objId = (await g.create(ev)).id; for (const x of Object.keys(have)) delete have[x]; }
        }
        await save(id, { seq: row ? row.seq + 1 : 0, hash: h, to: kind === "task" ? [] : to, snap: kind === "task" ? { ...tsnap, ...(was ? { was } : {}) } : snap, status: "sent", eventId: objId, kind, account, files: have });
        // refused files get another try now that the item changed
        for (const x of Object.keys(have)) if (have[x].err) delete have[x];
        if (files.length || Object.keys(have).length) await syncFiles(at, id, kind, objId, files, have);
        same || (row && row.status === "sent") ? c.updated++ : c.sent++;
      } else if (live) {
        await drop(row, snap);
        if (it) await save(id, { seq: row.seq + 1, hash: null, to: [], snap: row.snapshot, status: "cancelled", eventId: null, kind: row.kind || "event", account: row.account });
        else await q("delete from calendar_sync where item_id = $1", [id]);
        c.cancelled++;
      } else if (row && !it) await q("delete from calendar_sync where item_id = $1", [id]);
      else if (it && it.outlook) {
        // ticked, but not ready: no date or closed
        await q(`insert into calendar_sync (item_id, seq, recipients, status, message) values ($1, -1, '{}', 'waiting', $2)
                 on conflict (item_id) do update set status = 'waiting', message = $2`, [id, isClosed ? "closed" : "no_date"]);
        c.skipped++;
      } else if (row && row.status !== "cancelled") await q("delete from calendar_sync where item_id = $1", [id]);
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 300);
      c.errors.push((it ? it.num : id) + ": " + msg);
      await q(`insert into calendar_sync (item_id, seq, recipients, status, message) values ($1, -1, '{}', 'error', $2)
               on conflict (item_id) do update set status = 'error', message = $2`, [id, msg]);
      // no access (sign-in, permission), throttled or a refused mail: stop this run instead of repeating it per item
      if ([401, 403, 429].includes(e.status) || e.code === "graph_not_connected" || e.code === "oauth_expired" || e.code === "oauth_failed" || +(e && e.responseCode) >= 500)
        acc(e.account || "main").stop = lang === "en" ? "not tried, run stopped after the error above" : "nicht versucht, Lauf nach obigem Fehler beendet";
    }
  }
  return c;
}

// What the item window shows about an item's appointment
export async function calendarStates() {
  const rows = (await q("select item_id, status, message, recipients, sent_at, kind, account from calendar_sync")).rows;
  return new Map(rows.map((r) => [r.item_id, { status: r.status, message: r.message || "", to: r.recipients || [], at: r.sent_at ? new Date(r.sent_at).getTime() : null, kind: r.kind || "event", work: r.account === "work" }]));
}
