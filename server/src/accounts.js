// Settings → Users (Admins): the sign-in accounts, kept in Keycloak and managed through its admin API with the
// service account of the client "trackerapp" (rights: manage-users, view-users in this realm only).
// A new account always needs a first password, and a new or changed mail address must be confirmed at the next sign-in.
import { config } from "./config.js";
import { q } from "./db.js";
import { EMAIL_RE } from "./mail.js";
import { closeUser } from "./events.js";

const err = (statusCode, code, message) => Object.assign(new Error(message || code), { statusCode, code });
const text = (v, max) => (typeof v === "string" ? v : "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
const ID_RE = /^[0-9a-f-]{36}$/;
const USER_RE = /^[a-z0-9][a-z0-9._@-]{1,99}$/;
const MIN_PW = 12;

const realmUrl = () => config.oidc.internalIssuer || config.oidc.issuer;
let tok = null;
async function token() {
  if (tok && tok.until > Date.now()) return tok.value;
  const ask = (scope) => fetch(realmUrl() + "/protocol/openid-connect/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({ grant_type: "client_credentials", ...scope, client_id: config.oidc.clientId, client_secret: config.oidc.clientSecret }),
  });
  let r = await ask({ scope: "kc-admin-api" });   // required since Keycloak 26.8.2, unknown before
  if (r.status === 400) r = await ask({});
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw err(503, "kc_setup", "Keycloak is not set up for this yet: run keycloak/setup.sh");
  tok = { value: d.access_token, until: Date.now() + (d.expires_in - 30) * 1000 };
  return tok.value;
}
async function kc(method, path, body) {
  let r;
  try {
    r = await fetch(realmUrl().replace("/realms/", "/admin/realms/") + path, {
      method, signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Bearer " + (await token()), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) { if (e.statusCode) throw e; throw err(503, "kc_down", "Keycloak does not answer"); }
  if (r.status === 401 || r.status === 403) { tok = null; throw err(503, "kc_setup", "Keycloak is not set up for this yet: run keycloak/setup.sh"); }
  const t = await r.text();
  let d = null; try { d = t ? JSON.parse(t) : null; } catch (_) {}
  if (r.status === 404) throw err(404, "not_found");
  if (r.status === 409) throw err(409, /email/i.test((d && d.errorMessage) || "") ? "email_used" : "username_used", (d && d.errorMessage) || "");
  if (!r.ok) {
    const m = (d && (d.errorMessage || d.error_description || d.error)) || "";
    throw err(400, /passwor[dt]/i.test(m) ? "bad_password" : "kc_refused", m);
  }
  return d;
}

function clean(b, isNew) {
  const a = { username: text(b && b.username, 100).toLowerCase(), email: text(b && b.email, 320).toLowerCase(), firstName: text(b && b.firstName, 100), lastName: text(b && b.lastName, 100) };
  const password = typeof (b && b.password) === "string" ? b.password : "";
  if (isNew && !USER_RE.test(a.username)) throw err(400, "bad_username");
  if (!EMAIL_RE.test(a.email)) throw err(400, "bad_email");
  if (!a.firstName || !a.lastName) throw err(400, "name_missing");
  if (isNew && !password) throw err(400, "password_missing");
  if (password && (password.length < MIN_PW || password.length > 200)) throw err(400, "bad_password");
  return { a, password };
}

export async function accountRoutes(app, { requireRole }) {
  app.get("/accounts", async (req) => {
    requireRole(req, "admin");
    const list = await kc("GET", "/users?max=500&briefRepresentation=true");
    const out = [];
    for (let i = 0; i < list.length; i += 10) {
      out.push(...await Promise.all(list.slice(i, i + 10).map(async (u) => ({
        id: u.id, username: u.username, email: u.email || "", firstName: u.firstName || "", lastName: u.lastName || "", enabled: !!u.enabled, verified: !!u.emailVerified,
        hasPassword: (await kc("GET", `/users/${u.id}/credentials`)).some((c) => c.type === "password"),
      }))));
    }
    return { minPassword: MIN_PW, list: out.sort((x, y) => x.username.localeCompare(y.username)) };
  });

  app.post("/accounts", async (req) => {
    requireRole(req, "admin");
    const { a, password } = clean(req.body, true);
    // account and password in one step: Keycloak creates nothing when it refuses the password
    await kc("POST", "/users", { ...a, enabled: true, emailVerified: false, requiredActions: ["VERIFY_EMAIL", ...(req.body.mfa === true ? ["CONFIGURE_TOTP"] : [])],
      credentials: [{ type: "password", value: password, temporary: true }] });
    req.log.info({ by: req.user.id, username: a.username }, "account created");
    return { ok: true };
  });

  app.put("/accounts/:id", async (req) => {
    requireRole(req, "admin");
    const id = String(req.params.id);
    if (!ID_RE.test(id)) throw err(404, "not_found");
    const { a, password } = clean(req.body, false);
    const u = await kc("GET", "/users/" + id);
    const hasPassword = (await kc("GET", `/users/${id}/credentials`)).some((c) => c.type === "password");
    if (!hasPassword && !password) throw err(400, "password_missing");
    const newMail = (u.email || "").toLowerCase() !== a.email;
    if (password) await kc("PUT", `/users/${id}/reset-password`, { type: "password", value: password, temporary: true });
    const actions = new Set((await kc("GET", "/users/" + id)).requiredActions || []);
    if (newMail) actions.add("VERIFY_EMAIL");
    await kc("PUT", "/users/" + id, { ...u, email: a.email, firstName: a.firstName, lastName: a.lastName, emailVerified: newMail ? false : u.emailVerified, requiredActions: [...actions] });
    if (newMail || password) {   // signed out everywhere: the next sign-in asks for the confirmation or the new password
      await kc("POST", `/users/${id}/logout`);
      await q("delete from sessions where user_id = $1", [id]);
      closeUser(id);
    }
    req.log.info({ by: req.user.id, id, newMail, newPassword: !!password }, "account changed");
    return { ok: true, signedOut: newMail || !!password };
  });
}
