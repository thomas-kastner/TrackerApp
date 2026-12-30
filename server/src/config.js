// All settings come from environment variables (see .env.example)
const env = process.env;

function need(key) {
  const v = env[key];
  if (!v) throw new Error(`Missing environment variable ${key}`);
  return v;
}
const num = (v, d) => (v === undefined || v === "" || Number.isNaN(+v) ? d : +v);

const publicUrl = need("PUBLIC_URL").replace(/\/+$/, "");

export const config = {
  port: num(env.PORT, 3000),
  publicUrl,
  databaseUrl: need("DATABASE_URL"),
  oidc: {
    issuer: (env.OIDC_ISSUER || `${publicUrl}/kc/realms/trackerapp`).replace(/\/+$/, ""),   // as the browser sees it
    internalIssuer: (env.OIDC_INTERNAL_ISSUER || "").replace(/\/+$/, ""),                 // inside the Docker network
    clientId: env.OIDC_CLIENT_ID || "trackerapp",
    clientSecret: need("OIDC_CLIENT_SECRET"),
  },
  sessionHours: num(env.SESSION_HOURS, 12),
  sessionIdleMinutes: num(env.SESSION_IDLE_MINUTES, 120),
  defaultRole: ["member", "readonly"].includes(env.DEFAULT_ROLE) ? env.DEFAULT_ROLE : "member",
  bootstrapAdmin: (env.BOOTSTRAP_ADMIN || "").trim().toLowerCase(),
  filesDir: env.FILES_DIR || "/data/files",
  maxUploadMb: num(env.MAX_UPLOAD_MB, 20),
  clamav: env.CLAMAV_HOST ? { host: env.CLAMAV_HOST, port: num(env.CLAMAV_PORT, 3310) } : null,
  logRetentionDays: num(env.LOG_RETENTION_DAYS, 0),
  smtp: env.SMTP_HOST
    ? { host: env.SMTP_HOST, port: num(env.SMTP_PORT, 587), secure: env.SMTP_SECURE === "true", user: env.SMTP_USER || "", pass: env.SMTP_PASS || "", from: env.SMTP_FROM || "" }
    : null,
  updatesDir: env.UPDATES_DIR || "/updates",
  keycloakVersion: env.KEYCLOAK_VERSION || "",
  relayPort: num(env.MAIL_RELAY_PORT, 2525),   // mails of Keycloak, inside the Docker network only (0 = off)
  reminderLeadMinutes: num(env.REMINDER_LEAD_MINUTES, 60),
  reminderMorningHour: num(env.REMINDER_MORNING_HOUR, 8),
  htmlPath: env.HTML_PATH || new URL("../public/trackerapp.html", import.meta.url).pathname,
  logLevel: env.LOG_LEVEL || "info",
  // Key for secrets the app stores itself (the SMTP password from Settings → Mail). Falls back to the OIDC secret.
  appSecret: env.APP_SECRET || need("OIDC_CLIENT_SECRET"),
  appSecretSet: !!env.APP_SECRET,
};

export const secureCookies = publicUrl.startsWith("https://");
export const COOKIE = secureCookies ? "__Host-ta_sid" : "ta_sid";
