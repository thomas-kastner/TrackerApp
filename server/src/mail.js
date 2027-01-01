// Outgoing mail. Admins set the mail server in Settings → Mail (settings key "mail"); secrets (SMTP password,
// OAuth client secret and refresh token) are stored encrypted (AES-256-GCM, key from APP_SECRET) and never sent
// back to the page. Without settings, SMTP_* from .env apply.
//
// Sign-in to the mail server: "password" (user + password) or "oauth2" (Microsoft: Outlook.com / Microsoft 365,
// SMTP with XOAUTH2). For OAuth2 an Admin registers an app in Microsoft Entra, enters its client ID and secret,
// then clicks "Connect with Microsoft" once; the refresh token kept from that sign-in fetches access tokens.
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
const err = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const unseal = (blob, what) => {
  try { return blob ? decrypt(blob) : ""; }
  catch { throw err(500, "mail_secret", `The saved ${what} can't be read (APP_SECRET changed?). Enter it again in Settings → Mail.`); }
};

export const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/;
export const OAUTH_CALLBACK = "/api/mail/oauth/callback";
const TENANT_RE = /^[A-Za-z0-9.-]{1,100}$/;
const GUID_RE = /^[0-9a-fA-F-]{36}$/;
const MS_SCOPE = "offline_access openid email https://outlook.office.com/SMTP.Send";
// Outlook appointments are written into the connected account's calendar with Microsoft Graph. The sign-in asks
// for both; a token is always for one of them (Microsoft refuses scopes of two services in one token request).
// Items with the choice "task" become Microsoft To Do tasks (Tasks.ReadWrite).
export const GRAPH_SCOPE = "offline_access https://graph.microsoft.com/Calendars.ReadWrite";
export const TASKS_SCOPE = "offline_access https://graph.microsoft.com/Tasks.ReadWrite";
const SIGNIN_SCOPE = MS_SCOPE + " https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/Tasks.ReadWrite";
// The second account only gets appointments and tasks, no mail, so it asks for nothing else (not even openid: a company
// that approved exactly these permissions would otherwise have to approve again)
const WORK_SCOPE = "offline_access https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/Tasks.ReadWrite";
const msUrl = (tenant, path) => `https://login.microsoftonline.com/${encodeURIComponent(tenant || "consumers")}/oauth2/v2.0/${path}`;

async function stored() {
  const row = (await q("select value from settings where key = 'mail'")).rows[0];
  return row && row.value && row.value.host ? row.value : null;
}
async function store(value, userId) {
  await q(`insert into settings (key, value, updated_by) values ('mail', $1, $2)
           on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [JSON.stringify(value), userId || null]);
}

// ---------- second Microsoft account (settings key "work") ----------
// Items assigned to its address get their appointment / task there; all others stay with the account of the mail settings.
// { address, tenant, clientId, secret, refresh, account, connectedAt, calendar, tasks, off }
async function storedWork() {
  const row = (await q("select value from settings where key = 'work'")).rows[0];
  return (row && row.value) || null;
}
async function storeWork(value, userId) {
  await q(`insert into settings (key, value, updated_by) values ('work', $1, $2)
           on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [JSON.stringify(value), userId || null]);
}
export async function workView() {
  const w = (await storedWork()) || {};
  return { address: w.address || "", account: w.account || "", tenant: w.tenant || "", clientId: w.clientId || "", hasSecret: !!w.secret, connected: !!w.refresh,
    connectedAt: w.connectedAt || null, calendar: !!(w.refresh && w.calendar), tasks: !!(w.refresh && w.tasks) };
}
// For the sync: the addresses whose items go there. Once connected this stays so until the account is removed: an
// expired sign-in is an error to fix, not a reason to move everything to the other account.
export async function workInfo() {
  const w = await storedWork();
  if (!w || !w.account || w.off) return null;
  return { address: w.address, addresses: [...new Set([w.address, w.account].filter(Boolean))], calendar: !!(w.refresh && w.calendar), tasks: !!(w.refresh && w.tasks) };
}
export async function saveWork(b, userId) {
  const cur = (await storedWork()) || {};
  const address = String(b.address || "").trim().toLowerCase().slice(0, 200), tenant = String(b.tenant || "").trim(), clientId = String(b.clientId || "").trim();
  if (!EMAIL_RE.test(address)) throw err(400, "bad_address", "Enter the address whose items go to this account");
  if (!GUID_RE.test(clientId)) throw err(400, "bad_client_id", "Enter the application (client) ID of the app registration, e.g. 1a2b3c4d-…");
  if (!TENANT_RE.test(tenant)) throw err(400, "bad_tenant", "Tenant: the company domain (example.com) or the tenant ID");
  const main = await stored();
  if (main && main.oauth && main.oauth.account === address) throw err(400, "same_account", "This address already belongs to the account of the mail settings");
  const secret = typeof b.secret === "string" && b.secret.trim() ? encrypt(b.secret.trim().slice(0, 500)) : cur.secret || "";
  if (!secret) throw err(400, "no_client_secret", "Enter the client secret of the app registration");
  const same = cur.clientId === clientId && cur.tenant === tenant;
  await storeWork({ ...cur, address, tenant, clientId, secret, refresh: same ? cur.refresh || "" : "" }, userId);
  delete graphCache["work:calendar"]; delete graphCache["work:tasks"];
}
export async function setWorkOff(off) { const w = await storedWork(); if (w) await storeWork({ ...w, off: !!off }); }
export async function removeWork() {
  await q("delete from settings where key = 'work'");
  delete graphCache["work:calendar"]; delete graphCache["work:tasks"];
}

// What the Mail tab shows (never a secret)
export async function mailView() {
  const s = await stored();
  if (s) {
    const o = s.oauth || {};
    return { source: "settings", host: s.host, port: s.port, secure: !!s.secure, user: s.user || "", from: s.from || "", hasPassword: !!s.pass,
      auth: s.auth === "oauth2" ? "oauth2" : "password",
      oauth: { tenant: o.tenant || "consumers", clientId: o.clientId || "", hasSecret: !!o.secret, connected: !!o.refresh, account: o.account || "", connectedAt: o.connectedAt || null, calendar: !!(o.refresh && o.calendar), tasks: !!(o.refresh && o.tasks) },
      redirectUri: config.publicUrl + OAUTH_CALLBACK };
  }
  const empty = { auth: "password", oauth: { tenant: "consumers", clientId: "", hasSecret: false, connected: false, account: "", connectedAt: null }, redirectUri: config.publicUrl + OAUTH_CALLBACK };
  if (config.smtp) return { source: "env", host: config.smtp.host, port: config.smtp.port, secure: config.smtp.secure, user: config.smtp.user, from: config.smtp.from, hasPassword: !!config.smtp.pass, ...empty };
  return { source: "none", host: "", port: 587, secure: false, user: "", from: "", hasPassword: false, ...empty };
}

export async function saveMail(b, userId) {
  const cur = (await stored()) || {};
  const host = String(b.host || "").trim().slice(0, 200);
  if (!host) {   // empty host: remove the settings (fall back to .env)
    await q("delete from settings where key = 'mail'");
    tokenCache = null;
    return;
  }
  if (!/^[A-Za-z0-9.-]+$/.test(host)) throw err(400, "bad_host", "Enter a host name such as smtp.example.com");
  const port = Math.floor(+b.port || 0);
  if (port < 1 || port > 65535) throw err(400, "bad_port", "Enter a port between 1 and 65535");
  const from = String(b.from || "").trim().slice(0, 200);
  const addr = (from.match(/<([^>]+)>/) || [null, from])[1].trim();
  if (!EMAIL_RE.test(addr)) throw err(400, "bad_from", "Enter a sender address, e.g. TrackerApp <tracker@example.com>");
  const auth = b.auth === "oauth2" ? "oauth2" : "password";
  const co = cur.oauth || {};
  let oauth = co;
  if (auth === "oauth2") {
    const tenant = String(b.oauthTenant || "consumers").trim() || "consumers";
    const clientId = String(b.oauthClientId || "").trim();
    if (!TENANT_RE.test(tenant)) throw err(400, "bad_tenant", "Tenant: consumers (personal accounts), organizations, common or your tenant ID");
    if (!GUID_RE.test(clientId)) throw err(400, "bad_client_id", "Enter the application (client) ID of the app registration, e.g. 1a2b3c4d-…");
    const secret = typeof b.oauthClientSecret === "string" && b.oauthClientSecret ? encrypt(b.oauthClientSecret.slice(0, 500)) : co.secret || "";
    if (!secret) throw err(400, "no_client_secret", "Enter the client secret of the app registration");
    // another app or tenant: the old sign-in no longer fits
    const same = co.clientId === clientId && (co.tenant || "consumers") === tenant;
    oauth = { tenant, clientId, secret, refresh: same ? co.refresh || "" : "", account: same ? co.account || "" : "", connectedAt: same ? co.connectedAt || null : null, calendar: same ? !!co.calendar : false, tasks: same ? !!co.tasks : false };
  }
  const value = { host, port, secure: !!b.secure, user: String(b.user || "").trim().slice(0, 200), from, auth, oauth,
    pass: b.clearPassword ? "" : typeof b.password === "string" && b.password ? encrypt(b.password.slice(0, 500)) : cur.pass || "" };
  await store(value, userId);
  tokenCache = null;
}

// ---------- OAuth2 (Microsoft) ----------
const pending = new Map();   // state -> { verifier, userId, at }
const b64url = (buf) => buf.toString("base64url");

// Address of the Microsoft sign-in page for "Connect with Microsoft"
// (which = "work": of the second account)
export async function oauthStartUrl(userId, which = "main") {
  const work = which === "work", s = work ? { auth: "oauth2", oauth: await storedWork() } : await stored();
  if (!s || s.auth !== "oauth2" || !s.oauth || !s.oauth.clientId) throw err(409, "oauth_not_set", "Save the OAuth2 settings (client ID and secret) first");
  for (const [k, v] of pending) if (Date.now() - v.at > 10 * 60e3) pending.delete(k);
  const state = b64url(crypto.randomBytes(24)), verifier = b64url(crypto.randomBytes(48));
  pending.set(state, { verifier, userId, which, at: Date.now() });
  const u = new URL(msUrl(s.oauth.tenant, "authorize"));
  u.search = new URLSearchParams({
    client_id: s.oauth.clientId, response_type: "code", redirect_uri: config.publicUrl + OAUTH_CALLBACK, response_mode: "query",
    scope: work ? WORK_SCOPE : SIGNIN_SCOPE, state, prompt: "select_account",
    code_challenge: b64url(crypto.createHash("sha256").update(verifier).digest()), code_challenge_method: "S256",
  }).toString();
  return u.toString();
}

async function tokenRequest(o, params, scope = MS_SCOPE) {
  const r = await fetch(msUrl(o.tenant, "token"), {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: o.clientId, client_secret: unseal(o.secret, "client secret"), scope, ...params }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = String(data.error_description || data.error || "HTTP " + r.status).split("\r\n")[0].slice(0, 300);
    throw err(502, data.error === "invalid_grant" ? "oauth_expired" : "oauth_failed", "Microsoft: " + msg);
  }
  return data;
}
const idClaims = (idToken) => { try { return JSON.parse(Buffer.from(String(idToken).split(".")[1], "base64url").toString("utf8")); } catch { return {}; } };

// Which account a sign-in on its way back belongs to
export const oauthWhich = (state) => (pending.get(String(state || "")) || {}).which || "main";

async function workCallback(query, st, userId) {
  const w = await storedWork();
  if (!w) throw err(409, "oauth_not_set", "The second account was removed meanwhile");
  const tok = await tokenRequest(w, { grant_type: "authorization_code", code: String(query.code || ""), redirect_uri: config.publicUrl + OAUTH_CALLBACK, code_verifier: st.verifier }, WORK_SCOPE);
  if (!tok.refresh_token) throw err(502, "oauth_failed", "Microsoft returned no refresh token (offline_access missing?)");
  const scope = String(tok.scope || "").toLowerCase(), calendar = scope.includes("calendars.readwrite"), tasks = scope.includes("tasks.readwrite");
  if (!calendar && !tasks) throw err(502, "oauth_failed", "Microsoft granted neither Calendars.ReadWrite nor Tasks.ReadWrite");
  // whose mailbox is it? The owner of the calendar tells, without a further permission
  let account = w.address;
  if (calendar) {
    const r = await fetch("https://graph.microsoft.com/v1.0/me/calendar?$select=owner", { headers: { Authorization: "Bearer " + tok.access_token }, signal: AbortSignal.timeout(20000) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw err(502, "oauth_failed", "Microsoft Graph " + r.status + ": " + String((d.error && d.error.message) || r.statusText).slice(0, 200));
    account = String((d.owner && d.owner.address) || w.address).toLowerCase();
  }
  const main = await stored();
  if (main && main.oauth && main.oauth.account === account) throw err(409, "same_account", `You signed in as ${account}, the account of the mail settings. Sign in with the other account.`);
  if (w.account && w.account !== account) throw err(409, "other_account", `Connected so far: ${w.account}, now signed in: ${account}. Remove the second account first to use another one.`);
  await storeWork({ ...w, refresh: encrypt(tok.refresh_token), account, connectedAt: Date.now(), calendar, tasks, off: false }, userId);
  delete graphCache["work:calendar"]; delete graphCache["work:tasks"];
  return account;
}

// Microsoft sends the browser back here with ?code&state (or ?error)
export async function oauthCallback(query, userId) {
  const st = pending.get(String(query.state || ""));
  pending.delete(String(query.state || ""));
  if (query.error) throw err(400, "oauth_denied", String(query.error_description || query.error).slice(0, 300));
  if (!st || Date.now() - st.at > 10 * 60e3) throw err(400, "oauth_state", "The sign-in took too long or was started elsewhere. Click Connect with Microsoft again.");
  if (st.userId !== userId) throw err(403, "oauth_state", "The sign-in was started by someone else");
  if (st.which === "work") return workCallback(query, st, userId);
  const s = await stored();
  if (!s || s.auth !== "oauth2") throw err(409, "oauth_not_set", "OAuth2 is no longer selected in Settings → Mail");
  const tok = await tokenRequest(s.oauth, { grant_type: "authorization_code", code: String(query.code || ""), redirect_uri: config.publicUrl + OAUTH_CALLBACK, code_verifier: st.verifier });
  if (!tok.refresh_token) throw err(502, "oauth_failed", "Microsoft returned no refresh token (offline_access missing?)");
  const c = idClaims(tok.id_token);
  const account = String(c.email || c.preferred_username || "").toLowerCase();
  s.oauth = { ...s.oauth, refresh: encrypt(tok.refresh_token), account, connectedAt: Date.now(), calendar: false, tasks: false };
  // were the calendar and the To Do permissions granted too? (Calendars.ReadWrite / Tasks.ReadWrite in the app registration)
  const granted = async (scope, word) => {
    try { const g = await tokenRequest(s.oauth, { grant_type: "refresh_token", refresh_token: tok.refresh_token }, scope); return String(g.scope || "").toLowerCase().includes(word); }
    catch (_) { return false; }
  };
  s.oauth.calendar = await granted(GRAPH_SCOPE, "calendars.readwrite");
  s.oauth.tasks = await granted(TASKS_SCOPE, "tasks.readwrite");
  if (EMAIL_RE.test(account)) {
    s.user = account;
    // Microsoft only sends as the signed-in account: keep the display name, use its address
    const name = (s.from.match(/^(.*?)\s*</) || [null, ""])[1].trim();
    s.from = name ? `${name} <${account}>` : account;
  }
  await store(s, userId);
  tokenCache = { key: s.oauth.clientId + s.oauth.refresh, token: tok.access_token, until: Date.now() + (Math.max(60, +tok.expires_in || 3600) - 60) * 1000 };
  return account;
}

let tokenCache = null;   // { key, token, until }
async function accessToken(s) {
  const key = s.oauth.clientId + s.oauth.refresh;
  if (tokenCache && tokenCache.key === key && tokenCache.until > Date.now()) return tokenCache.token;
  if (!s.oauth.refresh) throw err(409, "oauth_not_connected", "Mail sign-in with Microsoft is not connected yet (Settings → Mail → Connect with Microsoft)");
  let tok;
  try { tok = await tokenRequest(s.oauth, { grant_type: "refresh_token", refresh_token: unseal(s.oauth.refresh, "Microsoft sign-in") }); }
  catch (e) {
    if (e.code === "oauth_expired") e.message = "The Microsoft sign-in for mail has expired or was revoked. Connect again in Settings → Mail. (" + e.message + ")";
    throw e;
  }
  // Microsoft may hand out a new refresh token: keep it
  if (tok.refresh_token) {
    s.oauth.refresh = encrypt(tok.refresh_token);
    await store(s);
  }
  tokenCache = { key: s.oauth.clientId + s.oauth.refresh, token: tok.access_token, until: Date.now() + (Math.max(60, +tok.expires_in || 3600) - 60) * 1000 };
  return tok.access_token;
}

// An access token for Microsoft Graph (the calendar of the account connected under Settings → Mail)
const graphCache = {};
// kind "calendar" (appointments) or "tasks" (To Do)
// account "main" (mail settings) or "work" (second account)
export async function graphToken(kind = "calendar", account = "main") {
  const tasks = kind === "tasks";
  if (account === "work") return workToken(tasks ? "tasks" : "calendar");
  const s = await stored();
  if (!s || s.auth !== "oauth2" || !s.oauth || !s.oauth.refresh) throw err(409, "graph_not_connected", "Outlook-Termine brauchen die Anmeldung mit Microsoft (Einstellungen → Mail → OAuth2, Mit Microsoft verbinden) / Outlook appointments need the Microsoft sign-in (Settings → Mail)");
  // the sign-in from before the calendar version (or one without consent) carries no calendar permission
  if (tasks && !s.oauth.tasks) throw err(409, "graph_not_connected", "Kein Zugriff auf Microsoft To Do: In der App-Registrierung Tasks.ReadWrite (Microsoft Graph, delegiert) hinzufügen, dann Einstellungen → Mail → „Neu verbinden“ / no To Do access: add Tasks.ReadWrite, then Connect again");
  if (!tasks && !s.oauth.calendar) {
    const when = s.oauth.connectedAt ? new Date(s.oauth.connectedAt).toLocaleDateString("de-DE", { timeZone: "Europe/Berlin" }) : "?";
    throw err(409, "graph_not_connected", `Kein Kalender-Zugriff: Die Microsoft-Anmeldung stammt vom ${when}, vor der Kalender-Umstellung. In der App-Registrierung Calendars.ReadWrite (Microsoft Graph, delegiert) hinzufügen, dann Einstellungen → Mail → „Neu verbinden“ / no calendar access: add Calendars.ReadWrite, then Settings → Mail → Connect again`);
  }
  const key = s.oauth.clientId + s.oauth.refresh, hit = graphCache[kind];
  if (hit && hit.key === key && hit.until > Date.now()) return hit.token;
  let tok;
  try { tok = await tokenRequest(s.oauth, { grant_type: "refresh_token", refresh_token: unseal(s.oauth.refresh, "Microsoft sign-in") }, tasks ? TASKS_SCOPE : GRAPH_SCOPE); }
  catch (e) {
    e.message = (tasks ? "To-Do-Zugriff fehlt oder ist abgelaufen: Tasks.ReadWrite prüfen, dann neu mit Microsoft verbinden / To Do access missing or expired. (" + e.message + ")" : "") || "Kalender-Zugriff fehlt oder ist abgelaufen: in der App-Registrierung Calendars.ReadWrite hinzufügen, dann unter Einstellungen → Mail neu mit Microsoft verbinden / calendar access missing or expired. (" + e.message + ")";
    throw e;
  }
  if (tok.refresh_token) { s.oauth.refresh = encrypt(tok.refresh_token); await store(s); }
  graphCache[kind] = { key: s.oauth.clientId + s.oauth.refresh, token: tok.access_token, until: Date.now() + (Math.max(60, +tok.expires_in || 3600) - 60) * 1000 };
  return tok.access_token;
}

async function workToken(kind) {
  const w = await storedWork(), again = " (Einstellungen → Mail → Zweites Konto → Neu verbinden / Settings → Mail → Second account → Connect again)";
  if (!w || !w.refresh) throw err(409, "graph_not_connected", "nicht verbunden / not connected" + again);
  if (!w[kind]) throw err(409, "graph_not_connected", (kind === "tasks" ? "Tasks.ReadWrite" : "Calendars.ReadWrite") + " fehlt / missing" + again);
  const id = "work:" + kind, hit = graphCache[id];
  if (hit && hit.until > Date.now()) return hit.token;
  let tok;
  try { tok = await tokenRequest(w, { grant_type: "refresh_token", refresh_token: unseal(w.refresh, "Microsoft sign-in") }, kind === "tasks" ? TASKS_SCOPE : GRAPH_SCOPE); }
  catch (e) { e.message += again; throw e; }
  // only the token field, so settings saved meanwhile are kept
  if (tok.refresh_token) await q("update settings set value = jsonb_set(value, '{refresh}', to_jsonb($1::text)) where key = 'work' and value->>'refresh' = $2", [encrypt(tok.refresh_token), w.refresh]);
  graphCache[id] = { token: tok.access_token, until: Date.now() + (Math.max(60, +tok.expires_in || 3600) - 60) * 1000 };
  return tok.access_token;
}

// Every mail subject reads "[TrackerApp] - details"; a name already in front ("TrackerApp: ...") is not repeated.
// Invitations (icalEvent) keep the plain title, because it becomes the title of the appointment.
const TAG = "[TrackerApp] - ";
export const tagged = (subject) => TAG + String(subject || "").replace(/^\s*(\[TrackerApp\]|TrackerApp(?=\s*[:–-]))\s*[:–-]?\s*/i, "");

// A nodemailer transport for the current settings, or null when no mail server is set up
export async function transport() {
  const s = await stored();
  let o = null, auth;
  if (s) {
    o = { host: s.host, port: s.port, secure: !!s.secure, from: s.from };
    if (s.auth === "oauth2") auth = { type: "OAuth2", user: (s.oauth && s.oauth.account) || s.user, accessToken: await accessToken(s) };
    else if (s.user) auth = { user: s.user, pass: unseal(s.pass, "mail password") };
  } else if (config.smtp) {
    o = config.smtp;
    if (o.user) auth = { user: o.user, pass: o.pass };
  }
  if (!o) return null;
  const t = nodemailer.createTransport({ host: o.host, port: o.port, secure: o.secure, auth, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000 });
  return { send: (msg) => queued(() => sendWithRetry(t, { from: o.from, ...msg, ...(msg.icalEvent || msg.raw ? {} : { subject: tagged(msg.subject) }) })), from: o.from };
}

// One mail at a time: Outlook.com and others allow only few connections at once ("432 4.3.2 Concurrent
// connections limit exceeded"), and two jobs or a job and a test mail can start together.
let sendQueue = Promise.resolve();
export function queued(fn) {
  const run = sendQueue.then(fn, fn);
  sendQueue = run.catch(() => {});
  return run;
}
// A temporary refusal (4xx: too many connections, try later, server busy) is tried again after a pause
const RETRY_WAIT = [20000, 60000];
export const isTemporary = (e) => {
  const c = +(e && e.responseCode);
  return (c >= 400 && c < 500) || /\b4\.\d+\.\d+\b|concurrent connections|try again later/i.test(String((e && e.message) || ""));
};
export async function sendWithRetry(t, msg) {
  for (let n = 0; ; n++) {
    try { return await t.sendMail(msg); }
    catch (e) {
      if (n >= RETRY_WAIT.length || !isTemporary(e)) throw e;
      await new Promise((r) => setTimeout(r, RETRY_WAIT[n]));
    }
  }
}
