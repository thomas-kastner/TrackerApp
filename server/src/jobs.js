// Background work: reminder mails, change log retention, clean-up of sessions and unused files
import { pollTasks } from "./calendar.js";
import { config } from "./config.js";
import { q, pool } from "./db.js";
import { loadStatuses, closedIds } from "./statuses.js";
import { itemOut } from "./api.js";
import { nextDue, ymd } from "./schedule.js";
import { removeOrphanFiles } from "./files.js";
import { transport } from "./mail.js";
import { tickJobs } from "./jobrunner.js";

const p2 = (n) => String(n).padStart(2, "0");
const hhmm = (d) => `${p2(d.getHours())}:${p2(d.getMinutes())}`;

async function sendReminders(log) {
  const mailer = await transport();   // mail server from Settings → Mail, else SMTP_* from .env
  if (!mailer) return;
  const now = new Date(), leadMs = config.reminderLeadMinutes * 60e3;
  // Reminders go to the person who created the item; items in a closed status (like Done) get none
  const closed = closedIds((await loadStatuses(pool)).list);
  const rows = (await q(`select i.*, u.email, u.name as uname, p.prefs
                           from items i
                           join users u on u.id = i.created_by and u.active and u.email <> ''
                           left join user_prefs p on p.user_id = u.id
                          where not (i.status = any($1::text[])) and (i.due is not null or i.rep is not null)`, [closed])).rows;
  for (const row of rows) {
    const prefs = row.prefs || {}, display = prefs.display || {};
    if (display.noReminders === true) continue;
    const it = itemOut(row);
    const at = nextDue(it, new Date(now.getTime() - 5 * 60e3));
    if (!at || at < now) continue;
    const time = it.rep ? it.rep.t : it.dueTime;
    // with a time: shortly before; without one: in the morning of the day
    const remindAt = time ? new Date(at.getTime() - leadMs) : new Date(at.getFullYear(), at.getMonth(), at.getDate(), config.reminderMorningHour, 0, 0);
    if (now < remindAt) continue;
    const ins = await q("insert into reminders_sent (item_id, occurrence) values ($1, $2) on conflict do nothing returning item_id", [it.id, at]);
    if (!ins.rowCount) continue;
    const de = display.lang === "de";
    const when = ymd(at) + (time ? " " + hhmm(at) : "");
    const subject = de ? `Erinnerung: ${it.title} – fällig ${when}` : `Reminder: ${it.title} – due ${when}`;
    const text = (de
      ? `Hallo ${row.uname || ""},\n\nder Eintrag „${it.title}“ ist fällig am ${when}.\n\nIm Tracker öffnen: ${config.publicUrl}/\n\nSie können diese Erinnerungen unter Einstellungen → Meine Anzeige abschalten.`
      : `Hello ${row.uname || ""},\n\nthe item "${it.title}" is due on ${when}.\n\nOpen the tracker: ${config.publicUrl}/\n\nYou can turn these reminders off in Settings → My display.`);
    try {
      await mailer.send({ to: row.email, subject, text });
      log.info({ item: it.id, when }, "reminder sent");
    } catch (e) {
      await q("delete from reminders_sent where item_id = $1 and occurrence = $2", [it.id, at]);   // try again next round
      log.warn({ err: e.message, item: it.id }, "reminder mail failed");
    }
  }
}

async function housekeeping(log) {
  await q("delete from sessions where expires_at < now() or last_used < now() - make_interval(mins => $1::int)", [Math.round(config.sessionIdleMinutes)]);
  await q("delete from auth_states where created_at < now() - interval '1 day'");
  await q("delete from reminders_sent where sent_at < now() - interval '400 days'");
  if (config.logRetentionDays > 0) {
    const r = await q("delete from change_log where at < now() - make_interval(days => $1::int)", [Math.round(config.logRetentionDays)]);
    if (r.rowCount) log.info({ n: r.rowCount, days: config.logRetentionDays }, "old change log entries removed");
  }
  await removeOrphanFiles(log);
}

export function startJobs(log) {
  const safe = (name, fn) => () => fn().catch((e) => log.error({ err: e.message }, `${name} failed`));
  const run = safe("reminders", () => sendReminders(log));
  setTimeout(run, 30e3).unref();
  setInterval(run, 5 * 60e3).unref();
  // scheduled jobs (Settings → Jobs): checked every minute
  const tick = safe("jobs", () => tickJobs(log));
  setTimeout(tick, 20e3).unref();
  setInterval(tick, 60e3).unref();
  // tasks ticked off in Microsoft To Do close their items
  const todo = safe("To Do check", () => pollTasks(log));
  setTimeout(todo, 45e3).unref();
  setInterval(todo, 2 * 60e3).unref();
  const hk = safe("housekeeping", () => housekeeping(log));
  setTimeout(hk, 60e3).unref();
  setInterval(hk, 60 * 60e3).unref();
}
