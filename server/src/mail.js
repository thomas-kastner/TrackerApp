// Outgoing mail. Admins set the mail server in Settings → Mail (settings key "mail"); the password is stored
// encrypted (AES-256-GCM, key from APP_SECRET) and never sent back to the page. Without it, SMTP_* from .env apply.
import crypto from "node:crypto";
import nodemailer from "nodemailer";
import { config } from "./config.js";
import { q } from "./db.js";

const KEY = crypto.createHash("sha256").update("trackerapp-mail:" + config.appSecret).digest();

export function encrypt(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const data = Buffer.concat([c.update(String(text), "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), data.toString("base64")].join(":");
}
export function decrypt(blob) {
  const [v, iv, tag, data] = String(blob || "").split(":");
  if (v !== "v1") return "";
  const d = crypto.createDecipheriv("aes-256-gcm", KEY, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
}

export const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/;

async function stored() {
  const row = (await q("select value from settings where key = 'mail'")).rows[0];
  return row && row.value && row.value.host ? row.value : null;
}

// What the Mail tab shows (never the password)
export async function mailView() {
  const s = await stored();
  if (s) return { source: "settings", host: s.host, port: s.port, secure: !!s.secure, user: s.user || "", from: s.from || "", hasPassword: !!s.pass };
  if (config.smtp) return { source: "env", host: config.smtp.host, port: config.smtp.port, secure: config.smtp.secure, user: config.smtp.user, from: config.smtp.from, hasPassword: !!config.smtp.pass };
  return { source: "none", host: "", port: 587, secure: false, user: "", from: "", hasPassword: false };
}

export async function saveMail(b, userId) {
  const cur = (await stored()) || {};
  const host = String(b.host || "").trim().slice(0, 200);
  if (!host) {   // empty host: remove the settings (fall back to .env)
    await q("delete from settings where key = 'mail'");
    return;
  }
  if (!/^[A-Za-z0-9.-]+$/.test(host)) throw Object.assign(new Error("Enter a host name such as smtp.example.com"), { statusCode: 400, code: "bad_host" });
  const port = Math.floor(+b.port || 0);
  if (port < 1 || port > 65535) throw Object.assign(new Error("Enter a port between 1 and 65535"), { statusCode: 400, code: "bad_port" });
  const from = String(b.from || "").trim().slice(0, 200);
  const addr = (from.match(/<([^>]+)>/) || [null, from])[1].trim();
  if (!EMAIL_RE.test(addr)) throw Object.assign(new Error("Enter a sender address, e.g. TrackerApp <tracker@example.com>"), { statusCode: 400, code: "bad_from" });
  const value = { host, port, secure: !!b.secure, user: String(b.user || "").trim().slice(0, 200), from,
    pass: b.clearPassword ? "" : typeof b.password === "string" && b.password ? encrypt(b.password.slice(0, 500)) : cur.pass || "" };
  await q(`insert into settings (key, value, updated_by) values ('mail', $1, $2)
           on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [JSON.stringify(value), userId || null]);
}

// A nodemailer transport for the current settings, or null when no mail server is set up
export async function transport() {
  const s = await stored();
  let o = null;
  if (s) {
    let pass = "";
    try { pass = s.pass ? decrypt(s.pass) : ""; } catch { throw Object.assign(new Error("The saved mail password can't be read (APP_SECRET changed?). Enter it again in Settings → Mail."), { code: "mail_password" }); }
    o = { host: s.host, port: s.port, secure: !!s.secure, user: s.user, pass, from: s.from };
  } else if (config.smtp) o = config.smtp;
  if (!o) return null;
  const t = nodemailer.createTransport({
    host: o.host, port: o.port, secure: o.secure, auth: o.user ? { user: o.user, pass: o.pass } : undefined,
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
  });
  return { send: (msg) => t.sendMail({ from: o.from, ...msg }), from: o.from };
}
