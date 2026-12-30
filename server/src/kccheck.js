// Does TrackerApp work with the running Keycloak? Used by the updater after an upgrade: exit code 0 = yes.
import { config } from "./config.js";
const { internalIssuer, issuer, clientId, clientSecret } = config.oidc, base = internalIssuer || issuer;
const get = (url, opt = {}) => fetch(url, { signal: AbortSignal.timeout(20000), ...opt });
const must = (ok, what) => { if (!ok) throw new Error(what); };
try {
  const meta = await get(base + "/.well-known/openid-configuration").then((r) => r.json());
  must(meta.issuer === issuer, "issuer " + meta.issuer);
  const pub = new URL(config.publicUrl);
  const page = await get(base + "/protocol/openid-connect/auth?" + new URLSearchParams({ client_id: clientId, response_type: "code", scope: "openid profile email",
    redirect_uri: config.publicUrl + "/auth/callback", code_challenge: "a".repeat(43), code_challenge_method: "S256" }),
    { redirect: "manual", headers: { "x-forwarded-proto": pub.protocol.slice(0, -1), "x-forwarded-host": pub.host } });
  must(page.status === 200 && /type="?password/.test(await page.text()), "sign-in page " + page.status);
  const ask = (scope) => get(base + "/protocol/openid-connect/token", { method: "POST", body: new URLSearchParams({ grant_type: "client_credentials", ...scope, client_id: clientId, client_secret: clientSecret }) });
  let t = await ask({ scope: "kc-admin-api" });
  if (t.status === 400) t = await ask({});   // before 26.8.2
  const tok = await t.json();
  const users = await get(base.replace("/realms/", "/admin/realms/") + "/users?max=1", { headers: { Authorization: "Bearer " + tok.access_token } });
  must(users.status === 200, "accounts " + users.status);
  console.log("Keycloak check passed");
  process.exit(0);
} catch (e) { console.error("Keycloak check failed:", e.message); process.exit(1); }
