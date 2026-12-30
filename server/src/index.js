import Fastify from "fastify";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import { config } from "./config.js";
import { q, migrate, listen, pool } from "./db.js";
import { authRoutes, loadSession } from "./auth.js";
import { apiRoutes } from "./api.js";
import { blobRoute } from "./files.js";
import { broadcast } from "./events.js";
import { pageRoutes } from "./page.js";
import { startJobs } from "./jobs.js";
import { startRelay } from "./mailrelay.js";

const app = Fastify({ logger: { level: config.logLevel }, trustProxy: true, bodyLimit: 2 * 1048576 });

await migrate(new URL("../migrations", import.meta.url).pathname);

await app.register(cookie);
await app.register(helmet, { contentSecurityPolicy: false, crossOriginEmbedderPolicy: false, hsts: config.publicUrl.startsWith("https://") ? { maxAge: 31536000 } : false });
await app.register(rateLimit, { max: 600, timeWindow: "1 minute" });
await app.register(multipart, { limits: { fileSize: config.maxUploadMb * 1048576, files: 1, fields: 5 } });

app.setErrorHandler((error, req, reply) => {
  const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
  if (status >= 500) req.log.error({ err: error }, "request failed");
  reply.code(status).send({ code: error.code && typeof error.code === "string" ? error.code : status === 500 ? "server_error" : "bad_request", message: status === 500 ? "" : error.message });
});

// who is signed in, for the API and file downloads
app.addHook("preHandler", async (req) => {
  if (req.url.startsWith("/api/") || req.url.startsWith("/_blob/")) req.user = await loadSession(req);
});

app.get("/healthz", async () => { await q("select 1"); return { ok: true }; });

authRoutes(app);
await pageRoutes(app);
await app.register(apiRoutes, { prefix: "/api" });
app.register(async (scope) => {
  scope.addHook("preHandler", async (req, reply) => { if (!req.user) return reply.code(401).send({ code: "signed_out" }); });
  blobRoute(scope);
});

listen(broadcast, app.log);
startJobs(app.log);
startRelay(app.log);

const stop = async () => { await app.close().catch(() => {}); await pool.end().catch(() => {}); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

await app.listen({ host: "0.0.0.0", port: config.port });
