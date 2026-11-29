// Statuses are set up by Admins (Settings → Statuses) and stored in settings/statuses as
// {list: [{id, en, de, color, closed, row}], retired: {id: {en, de}}}. Until then the five standard ones apply.
// "closed" works like Done: never overdue, no reminders. The same rules as in the page (cleanStatusList).
export const STATUS_COLORS = ["grey", "dashed", "mint", "teal", "green", "amber", "red", "blue", "purple"];
export const DEFAULT_STATUSES = [
  { id: "open", en: "New", de: "Neu", color: "grey", closed: false, row: "New" },
  { id: "backlog", en: "Backlog", de: "Backlog", color: "dashed", closed: false, row: "Backlog" },
  { id: "started", en: "Started", de: "Begonnen", color: "mint", closed: false, row: "Started / In progress" },
  { id: "doing", en: "In progress", de: "In Arbeit", color: "teal", closed: false, row: "Started / In progress" },
  { id: "done", en: "Done", de: "Erledigt", color: "green", closed: true, row: "" },
];
export const STATUS_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

const text = (v, max) => (typeof v === "string" ? v : "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, max);

// A clean list, or null when it isn't usable (empty, or no open status left)
export function cleanStatusList(raw) {
  if (!Array.isArray(raw)) return null;
  const seen = new Set();
  const out = raw.slice(0, 30).map((x) => ({
    id: text(x && x.id, 40), en: text(x && x.en, 40), de: text(x && x.de, 40),
    color: STATUS_COLORS.includes(x && x.color) ? x.color : "grey", closed: !!(x && x.closed), row: text(x && x.row, 60),
  })).filter((x) => STATUS_ID_RE.test(x.id) && x.en && !seen.has(x.id) && seen.add(x.id));
  return out.length && out.some((x) => !x.closed) ? out : null;
}

export async function loadStatuses(db) {
  const row = (await db.query("select value from settings where key = 'statuses'")).rows[0];
  const v = (row && row.value) || {};
  return { list: cleanStatusList(v.list) || DEFAULT_STATUSES, retired: v.retired && typeof v.retired === "object" ? v.retired : {} };
}

export async function saveStatuses(db, list, retired, userId) {
  await db.query(`insert into settings (key, value, updated_by) values ('statuses', $1, $2)
                  on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
    [JSON.stringify({ list, retired }), userId || null]);
}

export const firstOpen = (list) => (list.find((x) => !x.closed) || list[0]).id;
export const closedIds = (list) => list.filter((x) => x.closed).map((x) => x.id);
