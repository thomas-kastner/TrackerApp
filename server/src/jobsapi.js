// Routes for Settings → Mail, Settings → Jobs and the query bar of the item list
import { q, notify } from "./db.js";
import { cleanRep } from "./schedule.js";
import { mailView, saveMail, transport, EMAIL_RE, oauthStartUrl, oauthCallback, oauthWhich, workView, saveWork } from "./mail.js";
import { syncWorkItems, leaveWork } from "./calendar.js";
import { selectItems } from "./query.js";
import { nextRun, runJob, cleanSchedule } from "./jobrunner.js";
import { cleanColumns, DEFAULT_COLUMNS } from "./report.js";

const err = (statusCode, code, message) => Object.assign(new Error(message || code), { statusCode, code });
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const text = (v, max) => (typeof v === "string" ? v : "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, max);
const ms = (d) => (d ? new Date(d).getTime() : null);

const jobOut = (r) => ({
  id: r.id, name: r.name, enabled: r.enabled, action: r.action, owner: r.owner || "", schedule: r.schedule,
  filterKind: r.filter_kind, filter: r.filter, recipients: r.recipients, subject: r.subject, lang: r.lang, sendEmpty: r.send_empty, columns: r.columns || null, durationMin: r.duration_min || 15,
  nextRunAt: ms(r.next_run_at), lastRunAt: ms(r.last_run_at), lastStatus: r.last_status || "", lastMessage: r.last_message || "",
  updatedAt: ms(r.updated_at), updatedBy: r.updated_by || "",
});
const runOut = (r) => ({ id: String(r.id), trigger: r.trigger, startedAt: ms(r.started_at), finishedAt: ms(r.finished_at), status: r.status, items: r.items, recipients: r.recipients, message: r.message });

// Members manage their own jobs; Admins manage all of them
function mayEdit(req, job) {
  return req.user.role === "admin" || (req.user.role === "member" && job.owner === req.user.id);
}

export async function jobsRoutes(app, { requireRole }) {
  // ---------- Settings → Mail (Admins) ----------
  app.get("/mail", async (req) => { requireRole(req, "admin"); return mailView(); });

  app.put("/mail", async (req) => {
    requireRole(req, "admin");
    await saveMail(req.body || {}, req.user.id);
    notify("jobs");
    return { ok: true, mail: await mailView() };
  });

  app.post("/mail/test", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req) => {
    requireRole(req, "admin");
    const to = text(req.body && req.body.to, 200) || req.user.email;
    if (!EMAIL_RE.test(to)) throw err(400, "bad_to", "Enter the address the test mail goes to");
    const mail = await transport();
    if (!mail) throw err(409, "no_mail", "No mail server is set up");
    try {
      await mail.send({ to, subject: "Testmail / test mail", text: "Der Mailversand der TrackerApp funktioniert.\n\nMail from TrackerApp works." });
    } catch (e) { throw err(502, "mail_failed", String(e.message || e).slice(0, 300)); }
    return { ok: true, to };
  });

  // ---------- second Microsoft account: items assigned to its address go there ----------
  app.get("/mail/work", async (req) => { requireRole(req, "admin"); return workView(); });
  app.put("/mail/work", async (req) => {
    requireRole(req, "admin");
    await saveWork(req.body || {}, req.user.id);
    notify("config"); await syncWorkItems(req.log);   // another address: other items belong there now
    return { ok: true, work: await workView() };
  });
  // its items move to the other account first; { force: true } removes it without (the entries stay in that account)
  app.post("/mail/work/remove", async (req) => {
    requireRole(req, "admin");
    await leaveWork(!!(req.body && req.body.force), req.log);
    notify("config"); notify("items");
    return { ok: true, work: await workView() };
  });

  // OAuth2 sign-in for the mail server: the page sends the browser here, we send it on to Microsoft
  app.get("/mail/oauth/start", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    requireRole(req, "admin");
    try { return reply.redirect(await oauthStartUrl(req.user.id, req.query.account === "work" ? "work" : "main")); }
    catch (e) { return reply.redirect("/trackerapp?mailOauth=" + encodeURIComponent((req.query.account === "work" ? "work-" : "") + "error:" + e.message)); }
  });
  // ... and Microsoft sends it back here; the result shows in Settings → Mail
  app.get("/mail/oauth/callback", async (req, reply) => {
    requireRole(req, "admin");
    let result;
    const work = oauthWhich(req.query.state) === "work";
    try { result = "ok:" + (await oauthCallback(req.query || {}, req.user.id)); notify(work ? "config" : "jobs"); if (work) await syncWorkItems(req.log); }
    catch (e) { req.log.warn({ err: e.message }, "mail oauth failed"); result = "error:" + e.message; }
    return reply.redirect("/trackerapp?mailOauth=" + encodeURIComponent((work ? "work-" : "") + result.slice(0, 400)));
  });

  // ---------- jobs ----------
  app.get("/jobs", async (req) => {
    const jobs = (await q("select * from jobs order by lower(name), id")).rows.map(jobOut);
    const mail = await mailView();
    return { jobs, defaultColumns: DEFAULT_COLUMNS, canJs: req.user.role === "admin", mailReady: mail.source !== "none", me: req.user.id };
  });

  app.put("/jobs/:id", async (req) => {
    requireRole(req, "member");
    const id = String(req.params.id);
    if (!ID_RE.test(id)) throw err(400, "bad_id");
    const b = req.body || {};
    const cur = (await q("select * from jobs where id = $1", [id])).rows[0];
    if (cur && !mayEdit(req, cur)) throw err(403, "forbidden", "Only the job's owner or an Admin can change it");
    const name = text(b.name, 100);
    if (!name) throw err(400, "name_required", "Enter a job name");
    const schedule = cleanSchedule(b.schedule);
    if (!schedule) throw err(400, "bad_schedule", "Choose when the job runs, with a time");
    const action = b.action === "outlook_sync" ? "outlook_sync" : "mail_report";
    const sync = action === "outlook_sync";   // Outlook appointments: the items with the Outlook box, each to its own addresses
    const filterKind = b.filterKind === "js" && !sync ? "js" : "query";
    const filter = sync ? "" : typeof b.filter === "string" ? b.filter.slice(0, filterKind === "js" ? 20000 : 4000) : "";
    // JavaScript is for Admins; a member may keep an Admin's script untouched only if they could edit it at all (they can't: not owner)
    if (filterKind === "js" && req.user.role !== "admin") throw err(403, "js_admin_only", "Only Admins can use JavaScript filters");
    const raw = Array.isArray(b.recipients) ? b.recipients : String(b.recipients || "").split(/[\s,;]+/);
    const recipients = sync ? [] : [...new Set(raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
    if (!recipients.length && !sync) throw err(400, "no_recipients", "Enter at least one mail address");
    if (recipients.length > 20) throw err(400, "too_many_recipients", "At most 20 addresses");
    const bad = recipients.find((x) => !EMAIL_RE.test(x));
    if (bad) throw err(400, "bad_recipient", `Not a mail address: ${bad}`);
    // check the filter now, so a typo shows up when saving and not at 6:00
    if (filterKind === "query") await selectItems("query", filter);
    const enabled = b.enabled !== false;
    const lang = b.lang === "en" ? "en" : "de";
    const cols = cleanColumns(b.columns);   // null = the default columns
    const next = enabled ? nextRun(schedule) : null;
    const DURATIONS = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240];
    const duration = DURATIONS.includes(+b.durationMin) ? +b.durationMin : (cur && cur.duration_min) || 15;
    if (cur && cur.action !== action) throw err(400, "action_fixed", "The kind of a job cannot be changed; create a new job");
    await q(`insert into jobs (id, name, enabled, owner, schedule, filter_kind, filter, recipients, subject, lang, send_empty, next_run_at, updated_by, columns, action, duration_min)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $4, $13, $14, $15)
             on conflict (id) do update set name = excluded.name, enabled = excluded.enabled, schedule = excluded.schedule,
               filter_kind = excluded.filter_kind, filter = excluded.filter, recipients = excluded.recipients, subject = excluded.subject,
               lang = excluded.lang, send_empty = excluded.send_empty, next_run_at = excluded.next_run_at, columns = excluded.columns, duration_min = excluded.duration_min,
               updated_at = now(), updated_by = $4`,
      [id, name, enabled, req.user.id, JSON.stringify(schedule), filterKind, filter, recipients, text(b.subject, 200), lang, !!b.sendEmpty, next, cols ? JSON.stringify(cols) : null, action, duration]);
    notify("jobs");
    return { ok: true, id, nextRunAt: ms(next) };
  });

  app.delete("/jobs/:id", async (req) => {
    requireRole(req, "member");
    const cur = (await q("select * from jobs where id = $1", [String(req.params.id)])).rows[0];
    if (!cur) throw err(404, "not_found");
    if (!mayEdit(req, cur)) throw err(403, "forbidden", "Only the job's owner or an Admin can delete it");
    await q("delete from jobs where id = $1", [cur.id]);
    notify("jobs");
    return { ok: true };
  });

  app.post("/jobs/:id/run", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    requireRole(req, "member");
    const cur = (await q("select * from jobs where id = $1", [String(req.params.id)])).rows[0];
    if (!cur) throw err(404, "not_found");
    if (!mayEdit(req, cur)) throw err(403, "forbidden", "Only the job's owner or an Admin can run it");
    return { ok: true, run: await runJob(cur, "manual", req.log) };
  });

  // Remove the run history of a job, optionally only runs started from / to a day (local time, both days included).
  // A run still in progress stays. Owner or Admin.
  app.delete("/jobs/:id/runs", async (req) => {
    const day = (v, name) => {
      const s = typeof v === "string" ? v.trim() : "";
      if (s && !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw err(400, "bad_date", "Use the date format YYYY-MM-DD for " + name);
      return s || null;
    };
    const from = day(req.query.from, "from"), to = day(req.query.to, "to");
    if (from && to && from > to) throw err(400, "bad_range", "The from date is after the to date");
    requireRole(req, "member");
    const cur = (await q("select * from jobs where id = $1", [String(req.params.id)])).rows[0];
    if (!cur) throw err(404, "not_found");
    if (!mayEdit(req, cur)) throw err(403, "forbidden", "Only the job's owner or an Admin can delete its runs");
    const r = await q(`delete from job_runs where job_id = $1 and finished_at is not null
                         and ($2::date is null or (started_at at time zone $4)::date >= $2::date)
                         and ($3::date is null or (started_at at time zone $4)::date <= $3::date)`, [cur.id, from, to, process.env.TZ || "Europe/Berlin"]);
    return { ok: true, deleted: r.rowCount };
  });

  app.get("/jobs/:id/runs", async (req) => {
    const rows = (await q("select * from job_runs where job_id = $1 order by started_at desc, id desc limit 50", [String(req.params.id)])).rows;
    return { runs: rows.map(runOut) };
  });

  // ---------- query bar / preview: which items a filter selects ----------
  app.post("/query", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const kind = req.body && req.body.kind === "js" ? "js" : "query";
    if (kind === "js") requireRole(req, "admin");
    const src = typeof (req.body && req.body.filter) === "string" ? req.body.filter : "";
    const items = await selectItems(kind, src);
    return { count: items.length, ids: items.map((v) => v.id), items: items.slice(0, 200).map((v) => ({ id: v.id, num: v.num, title: v.title, due: v.due, overdue: v.overdue, status: v.status })) };
  });
}
