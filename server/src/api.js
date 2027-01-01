// REST API under /api. Every route needs a signed-in person; the role decides what they may change.
import { config } from "./config.js";
import { q, tx, notify, pool } from "./db.js";
import { accountUrl, usersUrl } from "./auth.js";
import { accountRoutes } from "./accounts.js";
import { updateRoutes } from "./updates.js";
import { cleanNotesHtml } from "./sanitize.js";
import { cleanRep, DATE_RE, TIME_RE } from "./schedule.js";
import { eventsRoute, closeUser } from "./events.js";
import { filesRoutes, allowedTypes, forgetFileTypes } from "./files.js";
import { jobsRoutes } from "./jobsapi.js";
import { EMAIL_RE } from "./mail.js";
import { calendarStates, syncSoon } from "./calendar.js";
import { workInfo } from "./mail.js";
import { cleanStatusList, loadStatuses, saveStatuses, firstOpen, STATUS_ID_RE } from "./statuses.js";

const RANK = { readonly: 0, member: 1, admin: 2 };
const PRIOS = ["asap", "vhigh", "high", "med", "low"];
const err = (statusCode, code, message) => Object.assign(new Error(message || code), { statusCode, code });
export function requireRole(req, role) {
  if (RANK[req.user.role] < RANK[role]) throw err(403, "forbidden", "Your role does not allow this");
}
const str = (v, max) => (typeof v === "string" ? v : "").slice(0, max);
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
// "Assigned to": mail addresses separated by ; (or , or line breaks), stored as "a@x.de; b@y.de".
// strict: an invalid address is an error; otherwise it is dropped (import)
export function cleanAssigned(v, strict) {
  const seen = new Set(), out = [], bad = [];
  for (const a of str(v, 4000).split(/[;,\r\n]+/).map((x) => x.trim()).filter(Boolean)) {
    if (!EMAIL_RE.test(a) || a.length > 200) { bad.push(a); continue; }
    if (!seen.has(a.toLowerCase())) { seen.add(a.toLowerCase()); out.push(a); }
  }
  if (strict && bad.length) throw err(400, "bad_assigned", "Not a mail address: " + bad.slice(0, 3).join("; "));
  if (strict && out.length > 20) throw err(400, "bad_assigned", "At most 20 addresses");
  return out.slice(0, 20).join("; ");
}
const cleanText = (v, max) => str(v, max).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();

// ---------- shapes the page expects ----------
export const itemOut = (r) => ({
  id: r.id, num: r.num, title: r.title, status: r.status, prio: r.prio, company: r.company, category: r.category, assigned: r.assigned || "", private: !!r.private, outlook: !!r.outlook, outlookKind: r.outlook_kind === "task" ? "task" : "event",
  due: r.due || "", dueTime: r.due_time || "", rep: r.rep || null, checklist: !!r.checklist,
  notes: r.notes, notesHtml: r.notes_html, attachments: r.attachments || [],
  createdAt: new Date(r.created_at).getTime(), updatedAt: new Date(r.updated_at).getTime(), updatedBy: r.updated_by || "",
});
const logOut = (r) => ({ id: String(r.id), at: new Date(r.at).getTime(), action: r.action, itemId: r.item_id || "", itemTitle: r.item_title, by: r.by_user || "", changes: r.changes || [] });
const catOut = (r) => ({ id: r.id, name: r.name, order: r.sort, title: r.title });
const userOut = (r) => ({ id: r.id, username: r.username, name: r.name, role: r.role, firstSeen: new Date(r.first_seen).getTime(), lastSeen: new Date(r.last_seen).getTime() });

// ---------- item checks ----------
async function cleanItemInput(b) {
  if (!b || typeof b !== "object") throw err(400, "bad_request");
  const title = cleanText(b.title, 200);
  if (!title) throw err(400, "title_required", "Enter an item subject");
  const checklist = b.checklist === true, rep = checklist ? null : cleanRep(b.rep);   // a checklist has no due date whatsoever
  const { list: statuses } = await loadStatuses(pool);
  const out = {
    title,
    status: statuses.some((x) => x.id === b.status) ? b.status : firstOpen(statuses),
    prio: PRIOS.includes(b.prio) ? b.prio : "med",
    company: cleanText(b.company, 60),
    category: cleanText(b.category, 60),
    assigned: cleanAssigned(b.assigned, true),
    private: b.private === true,
    outlook: b.outlook === true,
    outlookKind: b.outlookKind === "task" || (checklist && !b.outlookKind) ? "task" : "event",   // appointment or To Do task (default for a checklist)
    due: !rep && !checklist && DATE_RE.test(b.due || "") ? b.due : "",
    dueTime: !rep && !checklist && DATE_RE.test(b.due || "") && TIME_RE.test(b.dueTime || "") ? b.dueTime : "",
    rep,
    checklist,
    notes: str(b.notes, 20000),
    notesHtml: cleanNotesHtml(b.notesHtml),
    attachments: [],
  };
  if (out.notesHtml.length > 200000) throw err(413, "notes_too_long");
  const atts = Array.isArray(b.attachments) ? b.attachments.slice(0, 30) : [];
  const ids = atts.map((a) => str(a && a.id, 32)).filter((id) => /^[a-f0-9]{32}$/.test(id));
  if (ids.length) {
    const known = new Map((await q("select id, name, mime, size from files where id = any($1)", [ids])).rows.map((r) => [r.id, r]));
    for (const a of atts) {
      const f = known.get(str(a && a.id, 32));
      if (f) out.attachments.push({ id: f.id, name: cleanText(a.name, 200) || f.name, size: +f.size, type: f.mime });
    }
  }
  return out;
}

// What changed, for the change log. The due rule is stored as data ("§{...}") so the page can show it in each person's language.
// cleanRep fixes the key order (PostgreSQL jsonb reorders keys), so an unchanged rule compares equal
const dueKey = (x) => (x.checklist ? '§{"checklist":true}' : x.rep || x.due ? "§" + JSON.stringify({ due: x.due || "", dueTime: x.dueTime || "", rep: cleanRep(x.rep) }) : "");
const attNames = (list) => (list || []).map((a) => a.name).join(", ");
const view = (x) => ({ title: x.title, status: x.status, prio: x.prio, company: x.company, assigned: x.assigned || "", private: x.private ? "✓" : "", outlook: x.outlook ? (x.outlookKind === "task" ? "✓ To Do" : "✓") : "", category: x.category, due: dueKey(x), notes: x.notes, attachments: attNames(x.attachments) });
function diff(prev, next) {
  const N = view(next);
  if (!prev) return Object.keys(N).filter((k) => N[k] && k !== "notes").map((k) => ({ field: k, from: "", to: N[k].slice(0, 600) }));
  const P = view(prev);
  const ch = Object.keys(N).filter((k) => (P[k] || "") !== (N[k] || "")).map((k) => ({ field: k, from: (P[k] || "").slice(0, 600), to: (N[k] || "").slice(0, 600) }));
  if (!ch.some((c) => c.field === "notes") && (prev.notesHtml || "") !== (next.notesHtml || "")) ch.push({ field: "notes", from: (prev.notes || "").slice(0, 600), to: ("§fmt§" + next.notes).slice(0, 600) });
  return ch;
}

async function lastAdminGuard(c, userId) {
  const n = +(await c.query("select count(*)::int as n from users where role = 'admin' and active and id <> $1", [userId])).rows[0].n;
  if (n === 0) throw err(409, "last_admin", "The tracker needs at least one Admin");
}

export async function apiRoutes(app) {
  // every /api route: signed in, and changes only from the tracker page itself
  app.addHook("preHandler", async (req) => {
    if (!req.user) throw err(401, "signed_out");
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (req.headers["x-trackerapp"] !== "1") throw err(403, "csrf");
      const origin = req.headers.origin;
      if (origin && origin !== new URL(config.publicUrl).origin) throw err(403, "csrf");
    }
  });

  eventsRoute(app);
  await filesRoutes(app, { requireRole });
  await jobsRoutes(app, { requireRole });
  await accountRoutes(app, { requireRole });
  await updateRoutes(app, { requireRole });

  app.get("/session", async (req) => ({
    user: { id: req.user.id, username: req.user.username, name: req.user.name, email: req.user.email, role: req.user.role },
    accountUrl: accountUrl(),
    ...(req.user.role === "admin" ? { usersUrl: usersUrl() } : {}),
    maxUploadMb: config.maxUploadMb,
  }));

  // Everything the page shows, or one part of it (items | log | config | users | prefs)
  app.get("/state", async (req) => {
    const only = String(req.query.only || "");
    const want = (k) => !only || only === k;
    const out = {};
    if (want("items")) {
      const cal = await calendarStates();   // Outlook appointments: the state of the last sync per item
      out.items = (await q("select * from items order by num")).rows.map((r) => { const it = itemOut(r), c = cal.get(r.id); if (c) it.cal = c; return it; });
    }
    if (want("log")) out.log = (await q("select * from change_log order by at desc, id desc limit 1000")).rows.map(logOut);
    if (want("config")) {
      out.categories = (await q("select * from categories order by sort, name")).rows.map(catOut);
      const st = Object.fromEntries((await q("select key, value from settings where key in ('companies', 'cards')")).rows.map((r) => [r.key, r.value]));
      out.companies = st.companies ? st.companies.list : null;
      out.cards = st.cards ? st.cards.list : null;
      const sts = await loadStatuses(pool);
      out.statuses = sts.list; out.statusRetired = sts.retired;
      forgetFileTypes();   // another app instance may have changed them
      out.fileTypes = await allowedTypes();
      out.workAccount = ((await workInfo()) || {}).addresses || [];   // items assigned to these go to the second account
    }
    if (want("users")) out.users = (await q("select * from users where active order by name")).rows.map(userOut);
    if (want("prefs")) out.prefs = ((await q("select prefs from user_prefs where user_id = $1", [req.user.id])).rows[0] || {}).prefs || null;
    return out;
  });

  // ---------- items ----------
  app.put("/items/:id", async (req) => {
    requireRole(req, "member");
    const id = String(req.params.id);
    if (!ID_RE.test(id)) throw err(400, "bad_id");
    const next = await cleanItemInput(req.body);
    const saved = await tx(async (c) => {
      const row = (await c.query("select * from items where id = $1 for update", [id])).rows[0];
      const prev = row ? itemOut(row) : null;
      const changes = diff(prev, next);
      if (prev && !changes.length) return false;
      const vals = [id, next.title, next.status, next.prio, next.company, next.category, next.due || null, next.dueTime, next.rep ? JSON.stringify(next.rep) : null,
        next.notes, next.notesHtml, JSON.stringify(next.attachments), req.user.id, next.assigned, next.private, next.checklist, next.outlook, next.outlookKind];
      if (prev) {
        await c.query(`update items set title=$2, status=$3, prio=$4, company=$5, category=$6, due=$7, due_time=$8, rep=$9, notes=$10, notes_html=$11,
                         attachments=$12, updated_at=now(), updated_by=$13, assigned=$14, private=$15, checklist=$16, outlook=$17, outlook_kind=$18 where id=$1`, vals);
      } else {
        // the number is the server's: the lowest free one, so gaps from deleted items are used first
        await c.query("select pg_advisory_xact_lock(727275)");
        const num = (await c.query("select next_item_num() as n")).rows[0].n;
        if (!num) throw err(409, "numbers_full", "All item numbers (10001-99999) are in use");
        await c.query(`insert into items (id, title, status, prio, company, category, due, due_time, rep, notes, notes_html, attachments, created_by, updated_by, assigned, private, checklist, outlook, outlook_kind, num)
                       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$14,$15,$16,$17,$18,$19)`, [...vals, num]);
      }
      const action = !prev ? "created" : changes.length === 1 && changes[0].field === "status" ? "status" : "updated";
      await c.query("insert into change_log (action, item_id, item_title, by_user, changes) values ($1, $2, $3, $4, $5)", [action, id, next.title, req.user.id, JSON.stringify(changes)]);
      return true;
    });
    if (saved) { notify("items"); notify("log"); syncSoon(id, req.log); }   // Outlook appointment / To Do task follows the item
    return { ok: true, id, changed: saved };
  });

  app.delete("/items/:id", async (req) => {
    requireRole(req, "admin");
    const id = String(req.params.id);
    const gone = await tx(async (c) => {
      const row = (await c.query("delete from items where id = $1 returning id, title", [id])).rows[0];
      if (row) await c.query("insert into change_log (action, item_id, item_title, by_user, changes) values ('deleted', $1, $2, $3, '[]')", [row.id, row.title, req.user.id]);
      return !!row;
    });
    if (!gone) throw err(404, "not_found");
    notify("items"); notify("log"); syncSoon(id, req.log);
    return { ok: true };
  });

  // ---------- change log ----------
  app.post("/log/delete", async (req) => {
    requireRole(req, "admin");
    const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(String).filter((x) => /^\d{1,18}$/.test(x)).slice(0, 5000);
    if (!ids.length) return { ok: true, deleted: 0 };
    const r = await q("delete from change_log where id = any($1::bigint[])", [ids]);
    notify("log");
    return { ok: true, deleted: r.rowCount };
  });

  // ---------- categories, companies, cards (Admins) ----------
  app.put("/categories/:id", async (req) => {
    requireRole(req, "admin");
    const id = String(req.params.id);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw err(400, "bad_id");
    const name = cleanText(req.body && req.body.name, 60);
    if (!name) throw err(400, "name_required");
    const order = Math.max(0, Math.min(100000, Math.floor(+(req.body && req.body.order) || 999)));
    const title = cleanText(req.body && req.body.title, 60);
    const clash = (await q("select id from categories where lower(name) = lower($1) and id <> $2", [name, id])).rows[0];
    if (clash) throw err(409, "exists", "A category with this name already exists");
    await q(`insert into categories (id, name, sort, title) values ($1, $2, $3, $4)
             on conflict (id) do update set name = excluded.name, sort = excluded.sort, title = excluded.title`, [id, name, order, title]);
    notify("config");
    return { ok: true };
  });

  app.delete("/categories/:id", async (req) => {
    requireRole(req, "admin");
    await q("delete from categories where id = $1", [String(req.params.id)]);
    notify("config");
    return { ok: true };
  });

  app.put("/settings/companies", async (req) => {
    requireRole(req, "admin");
    const raw = Array.isArray(req.body && req.body.list) ? req.body.list : null;
    if (!raw) throw err(400, "bad_request");
    const list = [...new Set(raw.map((c) => cleanText(c, 60)).filter(Boolean))].slice(0, 500);
    await q(`insert into settings (key, value, updated_by) values ('companies', $1, $2)
             on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [JSON.stringify({ list }), req.user.id]);
    notify("config");
    return { ok: true };
  });

  app.put("/settings/cards", async (req) => {
    requireRole(req, "admin");
    const raw = Array.isArray(req.body && req.body.list) ? req.body.list : null;
    if (!raw) throw err(400, "bad_request");
    const seen = new Set();
    const list = raw.slice(0, 100).map((c, n) => ({
      id: cleanText(c && c.id, 80),
      title: cleanText(c && c.title, 60),
      order: n + 1,
      cats: Array.isArray(c && c.cats) ? [...new Set(c.cats.map((x) => cleanText(x, 80)).filter(Boolean))].slice(0, 50) : [],
    })).filter((c) => c.id && c.title && !seen.has(c.id) && seen.add(c.id));
    await q(`insert into settings (key, value, updated_by) values ('cards', $1, $2)
             on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [JSON.stringify({ list }), req.user.id]);
    notify("config");
    return { ok: true };
  });

  // ---------- statuses (Admins) ----------
  // Name, colour, closed, card row and order. A status that items still use can only go through the delete route below.
  app.put("/settings/statuses", async (req) => {
    requireRole(req, "admin");
    const list = cleanStatusList(req.body && req.body.list);
    if (!list) throw err(400, "bad_statuses", "Keep at least one open status");
    await tx(async (c) => {
      await c.query("select pg_advisory_xact_lock(727276)");
      const cur = await loadStatuses(c);
      const gone = cur.list.filter((x) => !list.some((y) => y.id === x.id));
      if (gone.length) {
        const used = (await c.query("select distinct status from items where status = any($1::text[])", [gone.map((x) => x.id)])).rows;
        if (used.length) throw err(409, "status_in_use", "Items still have this status; remove it with Move and remove");
      }
      const retired = { ...cur.retired };
      gone.forEach((x) => { retired[x.id] = { en: x.en, de: x.de }; });
      list.forEach((x) => { delete retired[x.id]; });
      await saveStatuses(c, list, retired, req.user.id);
    });
    notify("config");
    return { ok: true };
  });

  // Remove a status and move its items to another one, with a change log entry per item
  app.post("/statuses/:id/delete", async (req) => {
    requireRole(req, "admin");
    const id = String(req.params.id), to = String((req.body && req.body.to) || "");
    if (!STATUS_ID_RE.test(id)) throw err(400, "bad_id");
    const moved = await tx(async (c) => {
      await c.query("select pg_advisory_xact_lock(727276)");
      const cur = await loadStatuses(c);
      const gone = cur.list.find((x) => x.id === id);
      if (!gone) throw err(404, "not_found");
      const list = cur.list.filter((x) => x.id !== id);
      if (!list.some((x) => !x.closed)) throw err(409, "last_open_status", "Keep at least one open status");
      const rows = (await c.query("select id, title from items where status = $1 for update", [id])).rows;
      rows.forEach((r) => syncSoon(r.id, req.log));
      if (rows.length && !list.some((x) => x.id === to)) throw err(400, "bad_target", "Choose the status its items move to");
      for (const r of rows) {
        await c.query("update items set status = $2, updated_at = now(), updated_by = $3 where id = $1", [r.id, to, req.user.id]);
        await c.query("insert into change_log (action, item_id, item_title, by_user, changes) values ('status', $1, $2, $3, $4)",
          [r.id, r.title, req.user.id, JSON.stringify([{ field: "status", from: id, to }])]);
      }
      await saveStatuses(c, list, { ...cur.retired, [id]: { en: gone.en, de: gone.de } }, req.user.id);
      return rows.length;
    });
    notify("config");
    if (moved) { notify("items"); notify("log"); }
    return { ok: true, moved };
  });

  // ---------- users (Admins) ----------
  app.put("/users/:id/role", async (req) => {
    requireRole(req, "admin");
    const id = String(req.params.id), role = req.body && req.body.role;
    if (!RANK.hasOwnProperty(role)) throw err(400, "bad_role");
    if (id === req.user.id) throw err(409, "own_role", "You can't change your own role");
    await tx(async (c) => {
      const u = (await c.query("select role from users where id = $1 and active for update", [id])).rows[0];
      if (!u) throw err(404, "not_found");
      if (u.role === "admin" && role !== "admin") await lastAdminGuard(c, id);
      await c.query("update users set role = $2 where id = $1", [id, role]);
    });
    notify("users");
    return { ok: true };
  });

  app.delete("/users/:id", async (req) => {
    requireRole(req, "admin");
    const id = String(req.params.id);
    if (id === req.user.id) throw err(409, "own_account", "You can't remove yourself");
    await tx(async (c) => {
      const u = (await c.query("select role from users where id = $1 and active for update", [id])).rows[0];
      if (!u) throw err(404, "not_found");
      if (u.role === "admin") await lastAdminGuard(c, id);
      // blocked, not deleted: the change log keeps naming them, and a new sign-in is refused
      await c.query("update users set active = false where id = $1", [id]);
      await c.query("delete from sessions where user_id = $1", [id]);
    });
    closeUser(id);
    notify("users");
    return { ok: true };
  });

  // ---------- own settings (every role) ----------
  app.put("/prefs", async (req) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const json = JSON.stringify(body);
    if (json.length > 65536) throw err(413, "too_large");
    await q(`insert into user_prefs (user_id, prefs) values ($1, $2)
             on conflict (user_id) do update set prefs = excluded.prefs, updated_at = now()`, [req.user.id, json]);
    return { ok: true };
  });
}
