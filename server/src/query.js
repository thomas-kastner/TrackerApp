// Selecting items for jobs and for the query bar: a small filter language (read-only, safe for every role)
// and JavaScript in a sandbox (Admins). Both work on the same plain view of an item.
//
// Filter language (English or German words, case does not matter):
//   overdue and prio >= high
//   status in (open, backlog) and category = "Research" and due <= today+7
//   not closed and (company = smarterSec or title ~ "SAP") sort by due, prio desc limit 20
// Fields:  num title notes status prio company category assigned due created updated attachments
// Flags:   overdue open closed repeating private checklist outlook (also as sort keys: flagged items first;
//          also written as flag = ja / nein, yes / no, true / false, 1 / 0)
// Compare: = != < <= > >= ~ (contains) !~ (does not contain) in (a, b)   Values: "text", 12, 2026-12-24, today, today+3, none
import { getQuickJS, shouldInterruptAfterDeadline } from "quickjs-emscripten";
import { q, pool } from "./db.js";
import { itemOut } from "./api.js";
import { loadStatuses } from "./statuses.js";
import { nextDue, ymd } from "./schedule.js";

const PRIO_ORDER = ["asap", "vhigh", "high", "med", "low"];
export const PRIO_NAME = { asap: ["ASAP", "ASAP"], vhigh: ["Very high", "Sehr hoch"], high: ["High", "Hoch"], med: ["Medium", "Mittel"], low: ["Low", "Niedrig"] };
const PRIO_ALIAS = {
  asap: "asap", vhigh: "vhigh", veryhigh: "vhigh", "very high": "vhigh", "sehr hoch": "vhigh", sehrhoch: "vhigh",
  high: "high", hoch: "high", med: "med", medium: "med", mittel: "med", low: "low", niedrig: "low",
};

const qerr = (msg) => Object.assign(new Error(msg), { statusCode: 400, code: "bad_query" });

// ---------- the view every filter and script sees ----------
export async function itemViews() {
  const [rows, st] = await Promise.all([q("select * from items order by num"), loadStatuses(pool)]);
  const now = new Date(), byId = new Map(st.list.map((x) => [x.id, x]));
  return { statuses: st.list, views: rows.rows.map((r) => {
    const it = itemOut(r), s = byId.get(it.status), closed = !!(s && s.closed), n = nextDue(it, now);   // one date: that date; repeat rule: the next one
    return {
      id: it.id, num: it.num, title: it.title, notes: it.notes, status: it.status,
      statusName: s ? s.en : it.status, statusNameDe: s ? s.de || s.en : it.status, closed,
      prio: it.prio, prioRank: PRIO_ORDER.indexOf(it.prio), prioName: (PRIO_NAME[it.prio] || [it.prio])[0], prioNameDe: (PRIO_NAME[it.prio] || [, it.prio])[1],
      company: it.company, category: it.category, assigned: it.assigned, private: !!it.private, outlook: !!it.outlook,
      due: n ? ymd(n) : null, dueTime: it.rep ? it.rep.t || "" : it.dueTime || "", repeating: !!it.rep, checklist: !!it.checklist,
      overdue: !closed && !it.rep && !!it.due && nextDue(it, new Date(0)) < now,
      created: ymd(new Date(it.createdAt)), updated: ymd(new Date(it.updatedAt)), attachments: it.attachments.length,
    };
  }) };
}

// ---------- filter language ----------
const FIELDS = {
  num: "num", nr: "num", "nr.": "num", no: "num", "no.": "num", nummer: "num", number: "num",   // also as the column is titled (Nr., No.)
  title: "title", betreff: "title", subject: "title", notes: "notes", notizen: "notes",
  status: "status", prio: "prio", priority: "prio", "priorität": "prio", prioritaet: "prio",
  company: "company", firma: "company", category: "category", kategorie: "category",
  assigned: "assigned", zugewiesen: "assigned",
  due: "due", "fällig": "due", faellig: "due", created: "created", angelegt: "created", updated: "updated", changed: "updated", "geändert": "updated", geaendert: "updated",
  attachments: "attachments", "anhänge": "attachments", anhaenge: "attachments",
};
const FLAGS = { overdue: "overdue", "überfällig": "overdue", ueberfaellig: "overdue", open: "open", offen: "open", closed: "closed", abgeschlossen: "closed", repeating: "repeating", wiederkehrend: "repeating", private: "private", privat: "private", checklist: "checklist", checkliste: "checklist", outlook: "outlook" };
const FLAG_SET = new Set(Object.values(FLAGS));
const KW = { and: "and", und: "and", or: "or", oder: "or", not: "not", nicht: "not", in: "in", sort: "sort", sortiere: "sort", by: "by", nach: "by", asc: "asc", auf: "asc", aufsteigend: "asc", desc: "desc", ab: "desc", absteigend: "desc", limit: "limit", max: "limit", none: "none", leer: "none" };

function lex(src) {
  const out = [];
  const re = /\s+|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\d{4}-\d{2}-\d{2})|((?:today|heute)(?:\s*[+-]\s*\d+)?)|(-?\d+(?:\.\d+)?)|(!=|<>|<=|>=|==|!~|[=<>~(),])|([A-Za-zÄÖÜäöüß_][\wÄÖÜäöüß.-]*)/giy;
  let m;
  while (re.lastIndex < src.length) {
    const at = re.lastIndex;
    if (!(m = re.exec(src))) throw qerr(`Unexpected "${src.slice(at, at + 12)}" at position ${at + 1}`);
    if (m[1]) out.push({ t: "val", v: m[1].slice(1, -1).replace(/\\(.)/g, "$1"), at });
    else if (m[2]) out.push({ t: "val", v: m[2], date: true, at });
    else if (m[3]) { const k = m[3].replace(/\s+/g, "").toLowerCase().replace("heute", "today"), d = new Date(); d.setDate(d.getDate() + (+(k.slice(5)) || 0)); out.push({ t: "val", v: ymd(d), date: true, at }); }
    else if (m[4]) out.push({ t: "num", v: +m[4], at });
    else if (m[5]) out.push({ t: "op", v: m[5] === "==" ? "=" : m[5] === "<>" ? "!=" : m[5], at });
    else if (m[6]) { const w = m[6].toLowerCase(); out.push(KW[w] ? { t: "kw", v: KW[w], at } : { t: "word", v: m[6], at }); }
  }
  return out;
}

export function parseQuery(src) {
  if (String(src).length > 4000) throw qerr("The query is too long");
  const toks = lex(String(src));
  let p = 0;
  const peek = () => toks[p], next = () => toks[p++];
  const isKw = (v) => peek() && peek().t === "kw" && peek().v === v;
  const isOp = (v) => peek() && peek().t === "op" && peek().v === v;
  const where = () => (peek() ? ` at position ${peek().at + 1}` : " at the end");
  const value = () => {
    const t = next();
    if (!t) throw qerr("A value is missing at the end");
    if (t.t === "val" || t.t === "num") return t.v;
    if (t.t === "word") return t.v;
    if (t.t === "kw" && t.v === "none") return null;
    // multi-word names without quotes, e.g. sehr hoch
    throw qerr(`Expected a value${where()}`);
  };
  const primary = () => {
    const t = peek();
    if (!t) throw qerr("The condition is incomplete");
    if (isOp("(")) { next(); const e = orExpr(); if (!isOp(")")) throw qerr(`Missing ")"${where()}`); next(); return e; }
    if (t.t === "word") {
      const w = t.v.toLowerCase(), t0 = t;
      if (FIELDS[w]) {
        next(); const field = FIELDS[w];
        if (isKw("in")) {
          next(); if (!isOp("(")) throw qerr(`Expected "(" after in${where()}`); next();
          const vals = [value()];
          while (isOp(",")) { next(); vals.push(value()); }
          if (!isOp(")")) throw qerr(`Missing ")"${where()}`); next();
          return { k: "in", field, vals };
        }
        const o = next();
        if (!o || o.t !== "op" || !["=", "!=", "<", "<=", ">", ">=", "~", "!~"].includes(o.v)) throw qerr(`Expected = != < <= > >= ~ !~ or in after ${t.v}`);
        let v = value();
        // allow two-word priority names: prio = sehr hoch / very high
        if (field === "prio" && peek() && peek().t === "word" && PRIO_ALIAS[(v + " " + peek().v).toLowerCase()]) v = v + " " + next().v;
        return { k: "cmp", field, op: o.v, v };
      }
      if (FLAGS[w]) {
        next(); const flag = { k: "flag", f: FLAGS[w] };
        // also as a comparison: outlook = ja / yes / true / 1, privat != nein …
        if (isOp("=") || isOp("!=")) {
          const o = next().v, t = next(), b = t ? String(t.v).toLowerCase() : "";
          const yes = ["ja", "yes", "true", "wahr", "1", "x", "✓"].includes(b), no = ["nein", "no", "false", "falsch", "0"].includes(b) || (t && t.t === "kw" && t.v === "none");
          if (!yes && !no) throw qerr(`${t0.v} is a box: write ${t0.v}, not ${t0.v}, or ${t0.v} = ja / nein (yes / no)`);
          return yes === (o === "=") ? flag : { k: "not", e: flag };
        }
        return flag;
      }
      throw qerr(`Unknown field "${t.v}". Fields: num title notes status prio company category assigned due created updated attachments; flags: overdue open closed repeating private checklist outlook`);
    }
    throw qerr(`Unexpected "${t.v}"${where()}`);
  };
  const notExpr = () => (isKw("not") ? (next(), { k: "not", e: notExpr() }) : primary());
  const andExpr = () => { let e = notExpr(); while (isKw("and")) { next(); e = { k: "and", a: e, b: notExpr() }; } return e; };
  const orExpr = () => { let e = andExpr(); while (isKw("or")) { next(); e = { k: "or", a: e, b: andExpr() }; } return e; };
  let expr = null;
  if (peek() && !isKw("sort") && !isKw("limit")) expr = orExpr();
  const sort = [];
  if (isKw("sort")) {
    next(); if (isKw("by")) next();
    do {
      if (sort.length) next();
      const t = next(); const f = t && t.t === "word" && (FIELDS[t.v.toLowerCase()] || FLAGS[t.v.toLowerCase()]);   // flags too: "sort by overdue" puts overdue items first
      if (!f) throw qerr(`Expected a field or flag (overdue, private, …) to sort by${where()}`);
      let dir = 1; if (isKw("asc")) next(); else if (isKw("desc")) { next(); dir = -1; }
      sort.push({ f, dir });
    } while (isOp(","));
  }
  let limit = 0;
  if (isKw("limit")) { next(); const t = next(); if (!t || t.t !== "num" || t.v < 1) throw qerr("limit needs a number"); limit = Math.min(10000, Math.floor(t.v)); }
  if (peek()) throw qerr(`Unexpected "${peek().v}"${where()} (missing and / or?)`);
  return { expr, sort, limit };
}

function evalQuery(ast, views, statuses) {
  const statusIds = (v) => {
    const s = String(v).toLowerCase();
    return statuses.filter((x) => x.id.toLowerCase() === s || x.en.toLowerCase() === s || (x.de || "").toLowerCase() === s).map((x) => x.id);
  };
  const prioRank = (v) => { const k = PRIO_ALIAS[String(v).toLowerCase()]; if (!k) throw qerr(`Unknown priority "${v}" (asap, very high, high, medium, low)`); return PRIO_ORDER.indexOf(k); };
  const num = (v, field) => { const n = +v; if (v === null || Number.isNaN(n)) throw qerr(`${field} needs a number`); return n; };
  const cmp = (a, op, b) => (op === "=" ? a === b : op === "!=" ? a !== b : op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b);
  // check values once, so a typo is reported even when no item would reach it
  const prep = (e) => {
    if (!e) return;
    if (e.k === "and" || e.k === "or") { prep(e.a); prep(e.b); }
    else if (e.k === "not") prep(e.e);
    else if (e.k === "cmp" || e.k === "in") {
      const vals = e.k === "in" ? e.vals : [e.v];
      if (e.field === "status") { e.ids = vals.flatMap((v) => { const ids = statusIds(v); if (!ids.length) throw qerr(`Unknown status "${v}"`); return ids; }); if (!["=", "!=", undefined].includes(e.op) && e.k === "cmp") throw qerr("status only works with = != or in"); }
      if (e.field === "prio") e.ranks = vals.map(prioRank);
      if (["num", "attachments"].includes(e.field)) e.nums = vals.map((v) => num(v, e.field));
      if (["due", "created", "updated"].includes(e.field)) vals.forEach((v) => { if (v !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw qerr(`${e.field} needs a date like 2026-12-24, today or today+7`); });
      if (["~", "!~"].includes(e.op) && !["title", "notes", "company", "category", "assigned"].includes(e.field)) throw qerr("~ and !~ work on title, notes, company, category and assigned");
    }
  };
  prep(ast.expr);
  const test = (e, it) => {
    if (!e) return true;
    if (e.k === "and") return test(e.a, it) && test(e.b, it);
    if (e.k === "or") return test(e.a, it) || test(e.b, it);
    if (e.k === "not") return !test(e.e, it);
    if (e.k === "flag") return e.f === "open" ? !it.closed : !!it[e.f];
    const f = e.field;
    if (e.k === "in") {
      if (f === "status") return e.ids.includes(it.status);
      if (f === "prio") return e.ranks.includes(it.prioRank);
      if (e.nums) return e.nums.includes(it[f]);
      return e.vals.some((v) => (v === null ? !it[f] : String(it[f] || "").toLowerCase() === String(v).toLowerCase()));
    }
    if (f === "status") return e.op === "!=" ? !e.ids.includes(it.status) : e.ids.includes(it.status);
    if (f === "prio") return cmp(-it.prioRank, e.op, -e.ranks[0]);   // higher priority = "more": prio >= high
    if (e.nums) return cmp(it[f], e.op, e.nums[0]);
    const a = it[f] == null || it[f] === "" ? null : String(it[f]), b = e.v === null ? null : String(e.v);
    if (b === null) return e.op === "!=" ? a !== null : e.op === "=" ? a === null : false;
    if (a === null) return e.op === "!=" || e.op === "!~";
    if (e.op === "~") return a.toLowerCase().includes(b.toLowerCase());
    if (e.op === "!~") return !a.toLowerCase().includes(b.toLowerCase());
    if (["due", "created", "updated"].includes(f)) return cmp(a, e.op, b);
    return cmp(a.toLowerCase(), e.op, b.toLowerCase());
  };
  let out = views.filter((it) => test(ast.expr, it));
  if (ast.sort.length) {
    const flag = (it, f) => (f === "open" ? !it.closed : !!it[f]);
    const key = (it, f) => (f === "prio" ? -it.prioRank : f === "status" ? statuses.findIndex((x) => x.id === it.status)
      : FLAG_SET.has(f) ? (flag(it, f) ? 0 : 1) : it[f]);   // a flag: items that have it come first (ascending)
    out.sort((a, b) => {
      for (const { f, dir } of ast.sort) {
        const x = key(a, f), y = key(b, f);
        if (x === y) continue;
        if (x == null || x === "") return 1;
        if (y == null || y === "") return -1;
        const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "de", { sensitivity: "base", numeric: true });
        if (c) return f === "prio" ? -c * dir : c * dir;
      }
      return a.num - b.num;
    });
  }
  if (ast.limit) out = out.slice(0, ast.limit);
  return out;
}

// ---------- JavaScript in a sandbox (QuickJS: no network, no files, time and memory limits) ----------
let quickjs = null;
async function runScript(code, views) {
  if (String(code).length > 20000) throw qerr("The script is too long");
  quickjs = quickjs || (await getQuickJS());
  const rt = quickjs.newRuntime();
  rt.setMemoryLimit(64 * 1024 * 1024);
  rt.setMaxStackSize(1024 * 1024);
  rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 3000));
  const vm = rt.newContext();
  try {
    const src = `JSON.stringify((function (items, today) {\n${code}\n})(${JSON.stringify(views)}, ${JSON.stringify(ymd(new Date()))}))`;
    const res = vm.evalCode(src, "job.js");
    if (res.error) {
      const e = vm.dump(res.error); res.error.dispose();
      const msg = e && typeof e === "object" ? `${e.name || "Error"}: ${e.message || ""}` : String(e);
      throw qerr(/interrupted/i.test(msg) ? "The script took longer than 3 seconds" : msg);
    }
    const out = vm.dump(res.value); res.value.dispose();
    if (out === undefined) throw qerr("The script must return a list, e.g. return items.filter(i => i.overdue)");
    const list = JSON.parse(out);
    if (!Array.isArray(list)) throw qerr("The script must return a list (array) of items, ids or numbers");
    const byId = new Map(views.map((v) => [v.id, v])), byNum = new Map(views.map((v) => [v.num, v])), seen = new Set(), picked = [];
    for (const x of list) {
      const v = x && typeof x === "object" ? byId.get(x.id) : typeof x === "number" ? byNum.get(x) : byId.get(String(x));
      if (v && !seen.has(v.id)) { seen.add(v.id); picked.push(v); }
    }
    return picked;
  } finally { vm.dispose(); rt.dispose(); }
}

// The items a filter or script selects, in its order
export async function selectItems(kind, text) {
  const { views, statuses } = await itemViews();
  if (kind === "js") return runScript(text, views);
  return evalQuery(parseQuery(text || ""), views, statuses);
}
