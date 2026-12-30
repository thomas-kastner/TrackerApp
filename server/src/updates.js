// New Keycloak versions (Admins): what runs, what is available, and the request to upgrade.
// The upgrade itself is done by the container "updater"; the two only share the folder /updates.
import fs from "node:fs/promises";
import { config } from "./config.js";

const err = (statusCode, code, message) => Object.assign(new Error(message || code), { statusCode, code });
const VER = /^\d+\.\d+\.\d+$/;
const DIR = config.updatesDir;
const read = async (f) => { try { return (await fs.readFile(`${DIR}/${f}`, "utf8")).trim(); } catch (_) { return ""; } };
export const newer = (a, b) => {
  if (!VER.test(a) || !VER.test(b)) return false;
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

// The newest release that the image "latest" really contains (the image follows the release by a day or two)
let known = { version: "", at: 0, tried: 0 };
async function latest(force) {
  const age = Date.now() - known.at;
  if ((age < 12 * 3600e3 && !force) || Date.now() - known.tried < (force ? 30e3 : 600e3)) return known;
  known.tried = Date.now();
  const json = (url) => fetch(url, { signal: AbortSignal.timeout(8000), headers: { "User-Agent": "update-check" } }).then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json(); });
  const digest = async (tag) => ((await json(`https://quay.io/api/v1/repository/keycloak/keycloak/tag/?onlyActiveTags=true&specificTag=${tag}`)).tags[0] || {}).manifest_digest;
  try {
    const rel = await json("https://api.github.com/repos/keycloak/keycloak/releases?per_page=30");
    const top = await digest("latest");
    const list = rel.filter((r) => !r.prerelease && !r.draft && VER.test(r.tag_name)).map((r) => r.tag_name).sort((a, b) => (newer(a, b) ? -1 : 1));
    for (const v of list.slice(0, 4)) if (top && (await digest(v)) === top) { known = { version: v, at: Date.now(), tried: known.tried }; break; }
  } catch (_) { /* offline or refused: keep what is known */ }
  return known;
}

async function view(force) {
  const current = await read("current");
  let alive = false; try { alive = Date.now() - (await fs.stat(`${DIR}/current`)).mtimeMs < 180e3; } catch (_) {}
  let run = null; try { run = JSON.parse(await read("status.json")); } catch (_) {}
  const running = !!run && run.state === "running";
  let requested = false; try { await fs.stat(`${DIR}/request`); requested = true; } catch (_) {}
  const l = await latest(force && !running);
  const pinned = config.keycloakVersion && config.keycloakVersion !== "latest" ? config.keycloakVersion : "";
  return { current, latest: l.version, checkedAt: l.at || null, available: newer(l.version, current), pinned, updater: alive || running, requested, run };
}

export async function updateRoutes(app, { requireRole }) {
  app.get("/updates", async (req) => { requireRole(req, "admin"); return view(req.query.refresh === "1"); });
  app.post("/updates/keycloak", async (req) => {
    requireRole(req, "admin");
    const v = await view(false);
    if (!v.updater) throw err(503, "no_updater", "The updater is not running");
    if (v.requested || (v.run && v.run.state === "running")) throw err(409, "running", "An upgrade is already running");
    if (v.pinned) throw err(409, "pinned", "The version is fixed in .env");
    if (!v.available) throw err(409, "up_to_date", "No newer version");
    await fs.writeFile(`${DIR}/request`, "upgrade\n", { flag: "wx" }).catch(() => { throw err(409, "running", "An upgrade is already running"); });
    req.log.info({ by: req.user.id, from: v.current, to: v.latest }, "keycloak upgrade requested");
    return { ok: true };
  });
}
