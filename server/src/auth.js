// Sign-in through Keycloak (OpenID Connect, authorization code flow with PKCE).
// The browser never sees a token: the server keeps the session and gives the browser an HttpOnly cookie.
import crypto from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { config, secureCookies, COOKIE } from "./config.js";
import { q, tx } from "./db.js";

let meta = null, jwks = null, metaAt = 0;
async function discovery() {
  if (meta && Date.now() - metaAt < 3600e3) return meta;
  const base = config.oidc.internalIssuer || config.oidc.issuer;
  const r = await fetch(base + "/.well-known/openid-configuration");
  if (!r.ok) throw new Error(`OIDC discovery failed (${r.status})`);
  meta = await r.json(); metaAt = Date.now();
  jwks = createRemoteJWKSet(new URL(meta.jwks_uri));
  return meta;
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest();
export const hashSid = (sid) => sha256(sid).toString("hex");
// only same-site paths, never back into /auth
const safeNext = (n) => (typeof n === "string" && /^\/(?!\/)[^\s\\]{0,500}$/.test(n) && !n.startsWith("/auth/") ? n : "/");

// Keycloak administration, list of the TrackerApp accounts (Settings → Users); Keycloak asks for its own admin sign-in
export const usersUrl = () => {
  const [base, realm] = config.oidc.issuer.split("/realms/");
  return `${base}/admin/master/console/#/${realm}/users`;
};
export const accountUrl = () => `${config.oidc.issuer}/account/account-security/signing-in`;

function plainPage(title, text, linkHref, linkText) {
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;background:#e7f0f5;color:#0b2038;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}main{background:#fff;border-radius:12px;padding:28px 32px;max-width:440px}a{color:#0b7a74}</style>
<main><h1>${esc(title)}</h1><p>${esc(text)}</p>${linkHref ? `<p><a href="${esc(linkHref)}">${esc(linkText)}</a></p>` : ""}</main>`;
}

async function upsertUser(p) {
  const id = String(p.sub);
  const username = String(p.preferred_username || "").slice(0, 200);
  const name = String(p.name || [p.given_name, p.family_name].filter(Boolean).join(" ") || username).slice(0, 200);
  const email = String(p.email || "").slice(0, 320);
  return tx(async (c) => {
    await c.query("select pg_advisory_xact_lock(727275)");
    const found = (await c.query("select * from users where id = $1", [id])).rows[0];
    if (found) {
      return (await c.query("update users set username = $2, name = $3, email = $4, last_seen = now() where id = $1 returning *", [id, username, name, email])).rows[0];
    }
    // First person in: BOOTSTRAP_ADMIN if set, otherwise whoever signs in first while there is no Admin yet
    const admins = +(await c.query("select count(*)::int as n from users where role = 'admin' and active")).rows[0].n;
    const isFirstAdmin = config.bootstrapAdmin ? username.toLowerCase() === config.bootstrapAdmin : admins === 0;
    const role = isFirstAdmin ? "admin" : config.defaultRole;
    return (await c.query("insert into users (id, username, name, email, role) values ($1, $2, $3, $4, $5) returning *", [id, username, name, email, role])).rows[0];
  });
}

// The signed-in person for this request, or null
export async function loadSession(req) {
  const sid = req.cookies && req.cookies[COOKIE];
  if (!sid || sid.length > 100) return null;
  const r = await q(
    `select s.id_hash, s.last_used, u.id, u.username, u.name, u.email, u.role
       from sessions s join users u on u.id = s.user_id
      where s.id_hash = $1 and s.expires_at > now() and u.active
        and s.last_used > now() - make_interval(mins => $2::int)`,
    [hashSid(sid), Math.round(config.sessionIdleMinutes)],
  );
  const row = r.rows[0];
  if (!row) return null;
  if (Date.now() - new Date(row.last_used).getTime() > 60e3) {
    q("update sessions set last_used = now() where id_hash = $1", [row.id_hash]).catch(() => {});
    q("update users set last_seen = now() where id = $1", [row.id]).catch(() => {});
  }
  return { id: row.id, username: row.username, name: row.name, email: row.email, role: row.role };
}

export function authRoutes(app) {
  const limit = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

  app.get("/auth/login", limit, async (req, reply) => {
    const m = await discovery();
    const state = b64url(crypto.randomBytes(24)), nonce = b64url(crypto.randomBytes(24)), verifier = b64url(crypto.randomBytes(48));
    await q("insert into auth_states (state, verifier, nonce, next) values ($1, $2, $3, $4)", [state, verifier, nonce, safeNext(req.query.next)]);
    const u = new URL(m.authorization_endpoint);
    u.search = new URLSearchParams({
      client_id: config.oidc.clientId, response_type: "code", scope: "openid profile email",
      redirect_uri: config.publicUrl + "/auth/callback", state, nonce,
      code_challenge: b64url(sha256(verifier)), code_challenge_method: "S256",
    }).toString();
    return reply.redirect(u.toString());
  });

  app.get("/auth/callback", limit, async (req, reply) => {
    const { code, state, error } = req.query || {};
    if (error) return reply.code(400).type("text/html").send(plainPage("Sign-in cancelled", "Anmeldung abgebrochen.", "/auth/login", "Try again / Erneut anmelden"));
    const st = (await q("delete from auth_states where state = $1 and created_at > now() - interval '10 minutes' returning *", [String(state || "").slice(0, 100)])).rows[0];
    if (!st || !code) return reply.redirect("/auth/login");
    const m = await discovery();
    const r = await fetch(m.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", code: String(code), redirect_uri: config.publicUrl + "/auth/callback",
        code_verifier: st.verifier, client_id: config.oidc.clientId, client_secret: config.oidc.clientSecret,
      }),
    });
    if (!r.ok) {
      req.log.warn({ status: r.status, body: (await r.text()).slice(0, 500) }, "token exchange failed");
      return reply.code(502).type("text/html").send(plainPage("Sign-in failed", "Die Anmeldung ist fehlgeschlagen.", "/auth/login", "Try again / Erneut anmelden"));
    }
    const tok = await r.json();
    const { payload } = await jwtVerify(tok.id_token, jwks, { issuer: config.oidc.issuer, audience: config.oidc.clientId });
    if (payload.nonce !== st.nonce) return reply.redirect("/auth/login");
    const user = await upsertUser(payload);
    if (!user.active) {
      return reply.code(403).type("text/html").send(plainPage("No access", "Your access to the tracker was removed. / Ihr Zugang zum Tracker wurde entfernt.", "/auth/logout", "Sign out / Abmelden"));
    }
    const sid = b64url(crypto.randomBytes(32));
    await q("insert into sessions (id_hash, user_id, id_token, expires_at) values ($1, $2, $3, now() + make_interval(hours => $4::int))",
      [hashSid(sid), user.id, tok.id_token, Math.round(config.sessionHours)]);
    reply.setCookie(COOKIE, sid, { path: "/", httpOnly: true, sameSite: "lax", secure: secureCookies, maxAge: Math.round(config.sessionHours * 3600) });
    return reply.redirect(st.next || "/");
  });

  app.get("/auth/logout", async (req, reply) => {
    const sid = req.cookies && req.cookies[COOKIE];
    let idToken = null;
    if (sid) idToken = ((await q("delete from sessions where id_hash = $1 returning id_token", [hashSid(sid)])).rows[0] || {}).id_token || null;
    reply.clearCookie(COOKIE, { path: "/", secure: secureCookies, httpOnly: true, sameSite: "lax" });
    const m = await discovery().catch(() => null);
    if (m && m.end_session_endpoint) {
      const u = new URL(m.end_session_endpoint);
      u.search = new URLSearchParams({ client_id: config.oidc.clientId, post_logout_redirect_uri: config.publicUrl + "/", ...(idToken ? { id_token_hint: idToken } : {}) }).toString();
      return reply.redirect(u.toString());
    }
    return reply.redirect("/");
  });
}
