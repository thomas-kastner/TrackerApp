// Due dates and repeat rules. Same rules as in the page (trackerapp.html), so server and browser agree.
//
// rep = { f: "day"|"week"|"month"|"year", i: every N, t: "HH:MM" or "", from: "YYYY-MM-DD", until: "YYYY-MM-DD" or "",
//         days: [0-6] (week), by: "day"|"nth" (month/year), d: 1-31 or -1 (last day), nth: 1-4 or 5 (last), dow: 0-6, m: 0-11 (year) }

const p2 = (n) => String(n).padStart(2, "0");
export const TIME_RE = /^\d{2}:\d{2}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const ymd = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
export const parseYmd = (v) => { const [y, m, d] = v.split("-").map(Number); return new Date(y, m - 1, d); };
// Without a time an item is due at the end of its day
export const atTime = (d, t) => {
  const x = new Date(d);
  if (t) { const [h, m] = t.split(":").map(Number); x.setHours(h, m, 0, 0); } else x.setHours(23, 59, 59, 999);
  return x;
};

export function cleanRep(r) {
  if (!r || typeof r !== "object") return null;
  const t = TIME_RE.test(r.t || "") ? r.t : "";
  const dowc = (v) => Math.min(6, Math.max(0, Math.floor(+v || 0)));
  // rules saved by the first version (week / mnth / mday) map onto the generic form
  if (r.k === "week") r = { f: "week", i: r.n, days: [r.dow], from: r.from };
  else if (r.k === "mnth") r = { f: "month", i: 1, by: "nth", nth: r.nth, dow: r.dow };
  else if (r.k === "mday") r = { f: "month", i: 1, by: "day", d: r.d };
  if (!["day", "week", "month", "year"].includes(r.f)) return null;
  const out = {
    f: r.f, i: Math.min(99, Math.max(1, Math.floor(+r.i || 1))), t,
    from: DATE_RE.test(r.from || "") ? r.from : "", until: DATE_RE.test(r.until || "") ? r.until : "",
  };
  if (r.f === "week") out.days = [...new Set((Array.isArray(r.days) ? r.days : []).map(dowc))].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  if (r.f === "month" || r.f === "year") {
    out.by = r.by === "nth" ? "nth" : "day";
    if (out.by === "day") out.d = +r.d === -1 ? -1 : Math.min(31, Math.max(1, Math.floor(+r.d || 1)));
    else { out.nth = Math.min(5, Math.max(1, Math.floor(+r.nth || 1))); out.dow = dowc(r.dow); }
    if (r.f === "year") out.m = Math.min(11, Math.max(0, Math.floor(+r.m || 0)));
  }
  return out;
}

const mondayOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
const monthLen = (y, m) => new Date(y, m + 1, 0).getDate();
function nthDow(y, m, nth, dow) {
  if (nth === 5) { const last = monthLen(y, m), ld = new Date(y, m, last).getDay(); return new Date(y, m, last - ((ld - dow + 7) % 7)); }
  const fd = new Date(y, m, 1).getDay();
  return new Date(y, m, 1 + ((dow - fd + 7) % 7) + (nth - 1) * 7);
}

// Next occurrence at or after `from` (default now). One date: that date. Open end or finished rule: null.
export function nextDue(it, from) {
  const now = from || new Date();
  if (!it.rep) return it.due ? atTime(parseYmd(it.due), it.dueTime) : null;
  const r = it.rep, start = r.from ? parseYmd(r.from) : null, end = r.until ? atTime(parseYmd(r.until), "") : null;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()), base = start || today, ref = today < base ? base : today;
  const ok = (d) => { if (start && d < start) return null; const at = atTime(d, r.t); if (end && at > end) return false; return at >= now ? at : null; };
  const align = (k) => k - (((k % r.i) + r.i) % r.i);
  const dayIn = (y, m) => (r.by === "nth" ? nthDow(y, m, r.nth, r.dow) : new Date(y, m, r.d === -1 ? monthLen(y, m) : Math.min(r.d, monthLen(y, m))));
  const tryAll = (cands) => { for (const d of cands) { const x = ok(d); if (x === false) return false; if (x) return x; } return null; };
  for (let n = 0; n < 4; n++) {
    let x;
    if (r.f === "day") { const k = align(Math.round((ref - base) / 864e5)) + n * r.i; x = tryAll([new Date(base.getFullYear(), base.getMonth(), base.getDate() + k)]); }
    else if (r.f === "week") {
      const a = mondayOf(base), w = align(Math.round((mondayOf(ref) - a) / 6048e5)) + n * r.i, days = r.days && r.days.length ? r.days : [base.getDay()];
      x = tryAll(days.map((dw) => new Date(a.getFullYear(), a.getMonth(), a.getDate() + w * 7 + ((dw + 6) % 7))));
    } else if (r.f === "month") {
      const b = base.getFullYear() * 12 + base.getMonth(), mm = b + align(ref.getFullYear() * 12 + ref.getMonth() - b) + n * r.i;
      x = tryAll([dayIn(Math.floor(mm / 12), mm % 12)]);
    } else { const yy = base.getFullYear() + align(ref.getFullYear() - base.getFullYear()) + n * r.i; x = tryAll([dayIn(yy, r.m)]); }
    if (x === false) return null;
    if (x) return x;
  }
  return null;
}
