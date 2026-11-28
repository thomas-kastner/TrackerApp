import fs from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { config } from "./config.js";

// DATE columns stay "YYYY-MM-DD" strings (no time zone shifts)
pg.types.setTypeParser(1082, (v) => v);

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
export const q = (text, params) => pool.query(text, params);

export async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    const r = await fn(c);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// Plain SQL migrations from ./migrations, each applied once, in name order
export async function migrate(dir) {
  const c = await pool.connect();
  try {
    await c.query("select pg_advisory_lock(727274)");
    await c.query("create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())");
    const done = new Set((await c.query("select name from schema_migrations")).rows.map((r) => r.name));
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = await fs.readFile(path.join(dir, f), "utf8");
      await c.query("begin");
      try {
        await c.query(sql);
        await c.query("insert into schema_migrations (name) values ($1)", [f]);
        await c.query("commit");
      } catch (e) {
        await c.query("rollback");
        throw new Error(`Migration ${f} failed: ${e.message}`);
      }
      console.log(`migration applied: ${f}`);
    }
  } finally {
    await c.query("select pg_advisory_unlock(727274)").catch(() => {});
    c.release();
  }
}

// Live updates: every change is announced on a Postgres channel, so several app containers stay in step
export const notify = (topic) => q("select pg_notify('trackerapp', $1)", [JSON.stringify({ topic })]).catch(() => {});

export function listen(onMessage, log) {
  const start = async () => {
    const c = new pg.Client({ connectionString: config.databaseUrl });
    c.on("notification", (m) => { try { onMessage(JSON.parse(m.payload)); } catch (_) {} });
    c.on("error", (err) => {
      log.warn({ err: err.message }, "notification listener lost, reconnecting");
      c.end().catch(() => {});
      setTimeout(start, 3000);
    });
    try {
      await c.connect();
      await c.query("listen trackerapp");
    } catch (err) {
      log.warn({ err: err.message }, "notification listener could not start, retrying");
      c.end().catch(() => {});
      setTimeout(start, 3000);
    }
  };
  start();
}
