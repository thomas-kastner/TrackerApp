// Import the "Everything" JSON export (Settings → Export) into the server database.
//
//   docker compose exec app node src/import.js /import/trackerapp-backup-YYYY-MM-DD.json [--replace]
//
// Without --replace, records that already exist (same id) are kept and only new ones are added.
// The page's own export holds no files. An export that lists "files" (see docs/BETRIEB.md) brings
// them along; attachments whose file is neither listed nor on this server are left out, and counted.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { q, tx, pool, migrate } from "./db.js";
import { cleanNotesHtml } from "./sanitize.js";
import { cleanRep, DATE_RE, TIME_RE } from "./schedule.js";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const replace = args.includes("--replace");
if (!file) { console.error("Usage: node src/import.js <export.json> [--replace]"); process.exit(2); }

const str = (v, max) => (typeof v === "string" ? v : "").slice(0, max);
const STATUSES = ["open", "backlog", "started", "doing", "done"], PRIOS = ["vhigh", "high", "med", "low"];
const ts = (ms) => new Date(+ms > 0 ? +ms : Date.now());

await migrate(new URL("../migrations", import.meta.url).pathname);
const data = JSON.parse(await fs.readFile(file, "utf8"));
const stats = { items: 0, log: 0, categories: 0, companies: 0, cards: 0, files: 0, unusedFiles: 0, droppedAttachments: 0, missingImages: 0 };

// Files exported next to the JSON ("files": [{id, file, type, size, sha256}]) keep their id,
// so attachments and screenshots in the notes keep working. Files no item uses are skipped.
if (Array.isArray(data.files) && data.files.length) {
  const used = new Set();
  for (const it of Array.isArray(data.items) ? data.items : []) {
    for (const a of Array.isArray(it.attachments) ? it.attachments : []) used.add(str(a && a.id, 32));
    for (const m of String(it.notesHtml || "").matchAll(/data-asset="([a-f0-9]{32})"/g)) used.add(m[1]);
  }
  const names = new Map();
  for (const it of Array.isArray(data.items) ? data.items : []) for (const a of Array.isArray(it.attachments) ? it.attachments : []) names.set(a.id, str(a.name, 200));
  const baseDir = path.dirname(path.resolve(file)), filesDir = process.env.FILES_DIR || "/data/files";
  for (const f of data.files) {
    const id = str(f && f.id, 32);
    if (!/^[a-f0-9]{32}$/.test(id) || typeof f.file !== "string" || f.file.includes("..")) continue;
    if (!used.has(id)) { stats.unusedFiles++; continue; }
    const buf = await fs.readFile(path.join(baseDir, f.file));
    if (f.sha256 && crypto.createHash("sha256").update(buf).digest("hex") !== f.sha256) throw new Error(`Checksum mismatch for ${f.file}`);
    await fs.writeFile(path.join(filesDir, id), buf, { mode: 0o640 });
    const r = await q("insert into files (id, name, mime, size) values ($1, $2, $3, $4) on conflict do nothing",
      [id, names.get(id) || path.basename(f.file), str(f.type, 100) || "application/octet-stream", buf.length]);
    stats.files += r.rowCount;
  }
}
const known = new Set((await q("select id from files")).rows.map((r) => r.id));

await tx(async (c) => {
  if (replace) {
    await c.query("delete from change_log"); await c.query("delete from items"); await c.query("delete from categories");
    await c.query("delete from settings where key in ('companies', 'cards')");
  }
  for (const cat of Array.isArray(data.categories) ? data.categories : []) {
    const id = str(cat.id, 80).replace(/[^A-Za-z0-9_-]/g, "-") || "cat-" + Math.random().toString(36).slice(2, 8), name = str(cat.name, 60).trim();
    if (!name) continue;
    const r = await c.query("insert into categories (id, name, sort, title) values ($1, $2, $3, $4) on conflict do nothing",
      [id, name, Math.floor(+cat.order || 999), str(cat.title, 60).trim()]);
    stats.categories += r.rowCount;
  }
  if (Array.isArray(data.companies)) {
    const list = [...new Set(data.companies.map((x) => str(x, 60).trim()).filter(Boolean))];
    await c.query(`insert into settings (key, value) values ('companies', $1) on conflict (key) do ${replace ? "update set value = excluded.value" : "nothing"}`, [JSON.stringify({ list })]);
    stats.companies = list.length;
  }
  if (Array.isArray(data.cards)) {
    const list = data.cards.map((cd, n) => ({ id: str(cd.id, 80), title: str(cd.title, 60).trim(), order: n + 1, cats: Array.isArray(cd.cats) ? cd.cats.map((x) => str(x, 80)).filter(Boolean) : [] })).filter((cd) => cd.id && cd.title);
    await c.query(`insert into settings (key, value) values ('cards', $1) on conflict (key) do ${replace ? "update set value = excluded.value" : "nothing"}`, [JSON.stringify({ list })]);
    stats.cards = list.length;
  }
  for (const it of Array.isArray(data.items) ? data.items : []) {
    const id = str(it.id, 80);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) continue;
    const atts = (Array.isArray(it.attachments) ? it.attachments : []).filter((a) => known.has(str(a && a.id, 32)));
    stats.droppedAttachments += (Array.isArray(it.attachments) ? it.attachments.length : 0) - atts.length;
    const html = cleanNotesHtml(it.notesHtml || "");
    stats.missingImages += [...html.matchAll(/data-asset="([a-f0-9]{32})"/g)].filter((m) => !known.has(m[1])).length;
    const rep = cleanRep(it.rep);
    const r = await c.query(`insert into items (id, title, status, prio, company, category, due, due_time, rep, notes, notes_html, attachments, created_at, updated_at)
                             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) on conflict do nothing`, [
      id, str(it.title, 200).trim() || "(untitled)", STATUSES.includes(it.status) ? it.status : "open", PRIOS.includes(it.prio) ? it.prio : "med",
      str(it.company, 60), str(it.category, 60), !rep && DATE_RE.test(it.due || "") ? it.due : null, !rep && TIME_RE.test(it.dueTime || "") ? it.dueTime : "",
      rep ? JSON.stringify(rep) : null, str(it.notes, 20000), html,
      JSON.stringify(atts.map((a) => ({ id: a.id, name: str(a.name, 200), size: +a.size || 0, type: str(a.type, 100) }))), ts(it.createdAt), ts(it.updatedAt),
    ]);
    stats.items += r.rowCount;
  }
  for (const l of Array.isArray(data.log) ? data.log : []) {
    const action = ["created", "updated", "status", "deleted"].includes(l.action) ? l.action : "updated";
    const changes = (Array.isArray(l.changes) ? l.changes : []).slice(0, 10).map((ch) => ({ field: str(ch.field, 20), from: str(ch.from, 600), to: str(ch.to, 600) }));
    await c.query("insert into change_log (at, action, item_id, item_title, by_user, changes) values ($1, $2, $3, $4, $5, $6)",
      [ts(l.at), action, str(l.itemId, 80), str(l.itemTitle, 200), str(l.by, 200) || null, JSON.stringify(changes)]);
    stats.log++;
  }
});
await q("select pg_notify('trackerapp', $1)", [JSON.stringify({ topic: "" })]);
console.log("Import finished:", JSON.stringify(stats));
if (stats.droppedAttachments || stats.missingImages) console.log("Attachments and screenshots are not part of the export file; re-attach them where needed.");
await pool.end();
