// The tracker page itself: the same trackerapp.html as the claude.ai version, with
// self-hosted fonts, a marker that switches it to server mode, and a strict Content-Security-Policy.
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import { config } from "./config.js";
import { loadSession } from "./auth.js";

const require = createRequire(import.meta.url);
const pkgDir = (name) => path.dirname(require.resolve(`${name}/package.json`));

function buildPage() {
  // LF only: browsers turn CRLF into LF before checking the script hash, so a CRLF copy would be blocked
  let html = fs.readFileSync(config.htmlPath, "utf8").replace(/\r\n?/g, "\n");
  // no font requests to Google: the fonts come from this server (privacy, GDPR)
  html = html.replace(/<link[^>]+fonts\.(googleapis|gstatic)\.com[^>]*>\s*/g, "");
  html = html.replace("<title>", '<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta name="trackerapp-server" content="1">\n<link rel="stylesheet" href="/fonts/fonts.css">\n<title>');
  if (!/^\s*<!doctype/i.test(html)) html = "<!doctype html>\n" + html;
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${crypto.createHash("sha256").update(m[1]).digest("base64")}'`);
  const csp = [
    "default-src 'self'", `script-src 'self' ${hashes.join(" ")}`, "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "font-src 'self'", "connect-src 'self'", "media-src 'self' blob:",
    "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join("; ");
  return { html, csp };
}

const FONTS_CSS = ["archivo/400.css", "archivo/600.css", "archivo/700.css", "ibm-plex-mono/500.css"].map((f) => `@import url("/fonts/${f}");`).join("\n");

export async function pageRoutes(app) {
  const page = buildPage();
  await app.register(fastifyStatic, { root: pkgDir("@fontsource/archivo"), prefix: "/fonts/archivo/", decorateReply: false, maxAge: "30d", immutable: true });
  await app.register(fastifyStatic, { root: pkgDir("@fontsource/ibm-plex-mono"), prefix: "/fonts/ibm-plex-mono/", decorateReply: false, maxAge: "30d", immutable: true });
  app.get("/fonts/fonts.css", async (_req, reply) => reply.type("text/css; charset=utf-8").header("Cache-Control", "public, max-age=86400").send(FONTS_CSS));

  // The page answers at /, /trackerapp and /trackerapp.html; after sign-in you come back to the address you opened
  const showPage = async (req, reply) => {
    const user = await loadSession(req);
    if (!user) {
      // keep a direct item link (?item=10003) through the sign-in; other parameters are dropped
      const [path, query] = req.url.split("?");
      const item = new URLSearchParams(query || "").get("item");
      return reply.redirect("/auth/login?next=" + encodeURIComponent(path + (item && /^\d{1,6}$/.test(item) ? "?item=" + item : "")));
    }
    return reply.header("Content-Security-Policy", page.csp).header("Cache-Control", "no-store").type("text/html; charset=utf-8").send(page.html);
  };
  for (const p of ["/", "/trackerapp", "/trackerapp.html"]) app.get(p, showPage);
}
