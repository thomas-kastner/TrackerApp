// Attachments and screenshots: checked, optionally virus-scanned, stored on the files volume.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { config } from "./config.js";
import { q, notify } from "./db.js";

// Every file type the tracker knows. Admins choose which of them may be attached (Settings → File types,
// settings key "fileTypes"); "on" is the choice before anyone has saved one. magic: the first bytes the file must start with.
const ZIP = [[0x50, 0x4b, 0x03, 0x04]], OLE = [[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]];
export const CATALOG = [
  { ext: "png", mime: "image/png", group: "image", on: true, magic: [[0x89, 0x50, 0x4e, 0x47]] },
  { ext: "jpg", mime: "image/jpeg", group: "image", on: true, magic: [[0xff, 0xd8, 0xff]] },
  { ext: "jpeg", mime: "image/jpeg", group: "image", on: true, magic: [[0xff, 0xd8, 0xff]] },
  { ext: "gif", mime: "image/gif", group: "image", on: true, magic: [[0x47, 0x49, 0x46, 0x38]] },
  { ext: "webp", mime: "image/webp", group: "image", on: true, magic: [[0x52, 0x49, 0x46, 0x46]] },
  { ext: "svg", mime: "image/svg+xml", group: "image", on: true },
  { ext: "pdf", mime: "application/pdf", group: "pdf", on: true, magic: [[0x25, 0x50, 0x44, 0x46]] },
  { ext: "mp4", mime: "video/mp4", group: "video", on: true },
  { ext: "webm", mime: "video/webm", group: "video", on: true, magic: [[0x1a, 0x45, 0xdf, 0xa3]] },
  { ext: "mov", mime: "video/quicktime", group: "video", on: false },
  { ext: "txt", mime: "text/plain", group: "text", on: true },
  { ext: "csv", mime: "text/csv", group: "text", on: true },
  { ext: "md", mime: "text/markdown", group: "text", on: true },
  { ext: "json", mime: "application/json", group: "text", on: true },
  { ext: "log", mime: "text/plain", group: "text", on: true },
  { ext: "ps1", mime: "text/plain", group: "text", on: true },
  { ext: "psm1", mime: "text/plain", group: "text", on: true },
  { ext: "xml", mime: "text/plain", group: "text", on: true },
  { ext: "ini", mime: "text/plain", group: "text", on: true },
  { ext: "rtf", mime: "application/rtf", group: "text", on: false, magic: [[0x7b, 0x5c, 0x72, 0x74, 0x66]] },
  { ext: "xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", group: "office", on: true, magic: ZIP },
  { ext: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", group: "office", on: true, magic: ZIP },
  { ext: "pptx", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", group: "office", on: true, magic: ZIP },
  { ext: "vsdx", mime: "application/vnd.ms-visio.drawing.main+xml", group: "office", on: false, magic: ZIP },
  { ext: "odt", mime: "application/vnd.oasis.opendocument.text", group: "office", on: false, magic: ZIP },
  { ext: "ods", mime: "application/vnd.oasis.opendocument.spreadsheet", group: "office", on: false, magic: ZIP },
  { ext: "odp", mime: "application/vnd.oasis.opendocument.presentation", group: "office", on: false, magic: ZIP },
  { ext: "xls", mime: "application/vnd.ms-excel", group: "officeOld", on: false, magic: OLE },
  { ext: "doc", mime: "application/msword", group: "officeOld", on: false, magic: OLE },
  { ext: "ppt", mime: "application/vnd.ms-powerpoint", group: "officeOld", on: false, magic: OLE },
  { ext: "xlsm", mime: "application/vnd.ms-excel.sheet.macroEnabled.12", group: "macro", on: false, magic: ZIP },
  { ext: "docm", mime: "application/vnd.ms-word.document.macroEnabled.12", group: "macro", on: false, magic: ZIP },
  { ext: "pptm", mime: "application/vnd.ms-powerpoint.presentation.macroEnabled.12", group: "macro", on: false, magic: ZIP },
  { ext: "msg", mime: "application/vnd.ms-outlook", group: "mail", on: true, magic: OLE },
  { ext: "eml", mime: "message/rfc822", group: "mail", on: true },
  { ext: "ics", mime: "text/calendar", group: "mail", on: false },
  { ext: "zip", mime: "application/zip", group: "archive", on: false, magic: [[0x50, 0x4b, 0x03, 0x04], [0x50, 0x4b, 0x05, 0x06]] },
  { ext: "7z", mime: "application/x-7z-compressed", group: "archive", on: false, magic: [[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]] },
];
const BY_EXT = new Map(CATALOG.map((t) => [t.ext, t]));
// Own extensions are stored as application/octet-stream, without a content check, and are always downloaded.
// Programs, scripts that run on a double-click and web pages can never be added.
export const BLOCKED_EXT = new Set(("exe com bat cmd msi msp msc scr pif cpl dll sys drv ocx jar js jse vbs vbe wsf wsh wsc hta lnk url reg inf " +
  "scf ps1xml psc1 ps2 ps2xml psd1 application appref-ms gadget vb cab iso img vhd vhdx html htm xhtml shtml mht mhtml xht svgz " +
  "php asp aspx jsp cgi sh bash py pyw pl rb apk app dmg pkg deb rpm chm hlp").split(" "));
export const EXT_RE = /^[a-z0-9]{1,10}$/;

export function cleanFileTypes(body) {
  const on = Array.isArray(body && body.on) ? [...new Set(body.on.map((x) => String(x).toLowerCase()))].filter((x) => BY_EXT.has(x)) : null;
  const rawCustom = Array.isArray(body && body.custom) ? body.custom : typeof (body && body.custom) === "string" ? body.custom.split(/[\s,;]+/) : [];
  const custom = [...new Set(rawCustom.map((x) => String(x).trim().toLowerCase().replace(/^\*?\./, "")).filter(Boolean))].slice(0, 50);
  const bad = custom.filter((x) => !EXT_RE.test(x) || BLOCKED_EXT.has(x));
  if (!on) throw err(400, "bad_request");
  if (bad.length) throw err(400, "blocked_ext", "These extensions can't be allowed: " + bad.join(", "));
  return { on, custom: custom.filter((x) => !BY_EXT.has(x)) };
}
let cache = null;   // { on: [...], custom: [...] }
export async function loadFileTypes() {
  if (cache) return cache;
  const row = (await q("select value from settings where key = 'fileTypes'")).rows[0];
  const v = row && row.value;
  cache = v && Array.isArray(v.on)
    ? { on: v.on.filter((x) => BY_EXT.has(x)), custom: (v.custom || []).filter((x) => EXT_RE.test(x) && !BLOCKED_EXT.has(x) && !BY_EXT.has(x)) }
    : { on: CATALOG.filter((t) => t.on).map((t) => t.ext), custom: [] };
  return cache;
}
export const forgetFileTypes = () => { cache = null; };
// ext → content type of everything that may be attached now (the page gets this as fileTypes)
export async function allowedTypes() {
  const ft = await loadFileTypes();
  return Object.fromEntries([...ft.on.map((x) => [x, BY_EXT.get(x).mime]), ...ft.custom.map((x) => [x, "application/octet-stream"])]);
}
const startsWith = (buf, sig) => sig.every((b, i) => buf[i] === b);
const err = (statusCode, code, message) => Object.assign(new Error(message || code), { statusCode, code });
const fileOf = (id) => path.join(config.filesDir, id);
export const readBlob = (id) => fsp.readFile(fileOf(id));

// clamd INSTREAM protocol
function clamScan(buf) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(config.clamav.port, config.clamav.host);
    let out = "";
    sock.setTimeout(60000, () => { sock.destroy(); reject(new Error("virus scan timed out")); });
    sock.on("error", reject);
    sock.on("data", (d) => { out += d.toString(); });
    sock.on("end", () => resolve(out.replace(/\0/g, "").trim()));
    sock.on("connect", () => {
      sock.write("zINSTREAM\0");
      for (let i = 0; i < buf.length; i += 65536) {
        const chunk = buf.subarray(i, i + 65536), len = Buffer.alloc(4);
        len.writeUInt32BE(chunk.length); sock.write(len); sock.write(chunk);
      }
      sock.write(Buffer.alloc(4));
    });
  });
}

export async function filesRoutes(app, { requireRole }) {
  await fsp.mkdir(config.filesDir, { recursive: true });

  app.post("/files", async (req, reply) => {
    requireRole(req, "member");
    const part = await req.file();
    if (!part) throw err(400, "no_file");
    const name = String(part.filename || "file").replace(/[\r\n"\\/]/g, "_").slice(0, 200) || "file";
    const ext = (name.split(".").pop() || "").toLowerCase();
    const allowed = await allowedTypes();
    // by extension; a file without a known extension may still go by the browser's content type
    const mime = allowed[ext] || (part.mimetype !== "application/octet-stream" && Object.values(allowed).includes(part.mimetype) ? part.mimetype : "");
    if (!mime) throw err(415, "unsupported_type");
    const def = allowed[ext] ? BY_EXT.get(ext) : CATALOG.find((t) => t.mime === mime && allowed[t.ext]);
    let buf;
    try { buf = await part.toBuffer(); } catch (_) { throw err(413, "too_large"); }
    if (part.file.truncated || buf.length > config.maxUploadMb * 1048576) throw err(413, "too_large");
    if (!buf.length) throw err(400, "empty_file");
    if (def && def.magic && !def.magic.some((sig) => startsWith(buf, sig))) throw err(415, "unsupported_type", "content does not match the file type");
    if (mime === "video/mp4" && buf.subarray(4, 8).toString("latin1") !== "ftyp") throw err(415, "unsupported_type");
    if (config.clamav) {
      const res = await clamScan(buf).catch((e) => { req.log.error({ err: e.message }, "virus scan failed"); throw err(503, "scan_failed"); });
      if (!/OK$/.test(res)) { req.log.warn({ res, name }, "upload rejected by virus scan"); throw err(422, "infected"); }
    }
    const id = crypto.randomBytes(16).toString("hex");
    await fsp.writeFile(fileOf(id), buf, { mode: 0o640 });
    await q("insert into files (id, name, mime, size, uploaded_by) values ($1, $2, $3, $4, $5)", [id, name, mime, buf.length, req.user.id]);
    return reply.code(201).send({ id, sizeBytes: buf.length, contentType: mime, url: "/_blob/" + id });
  });

  // ----- which file types may be attached (Admins) -----
  app.get("/settings/filetypes", async (req) => {
    requireRole(req, "admin");
    const ft = await loadFileTypes();
    return { catalog: CATALOG.map(({ ext, mime, group, on }) => ({ ext, mime, group, default: on })), on: ft.on, custom: ft.custom };
  });
  app.put("/settings/filetypes", async (req) => {
    requireRole(req, "admin");
    const v = cleanFileTypes(req.body);
    await q(`insert into settings (key, value, updated_by) values ('fileTypes', $1, $2)
             on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [JSON.stringify(v), req.user.id]);
    forgetFileTypes(); notify("config");
    return { ok: true, ...v };
  });
}

// Download: signed-in people only; files can never run code on the tracker's address
export function blobRoute(app) {
  app.get("/_blob/:id", async (req, reply) => {
    const id = String(req.params.id || "");
    if (!/^[a-f0-9]{32}$/.test(id)) return reply.code(404).send({ code: "not_found" });
    const row = (await q("select name, mime, size from files where id = $1", [id])).rows[0];
    if (!row || !fs.existsSync(fileOf(id))) return reply.code(404).send({ code: "not_found" });
    const inline = /^(image\/(png|jpeg|gif|webp)|application\/pdf|video\/)/.test(row.mime);
    reply
      .header("Content-Type", row.mime)
      .header("Content-Length", row.size)
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox")
      .header("Cache-Control", "private, max-age=3600")
      .header("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.name)}`);
    return reply.send(fs.createReadStream(fileOf(id)));
  });
}

// Files no item refers to any more (removed attachments, abandoned uploads) go after nine days (drafts in the browser may still need them for seven)
export async function removeOrphanFiles(log) {
  const r = await q(`delete from files f
     where f.uploaded_at < now() - interval '9 days'
       and not exists (select 1 from items i where i.attachments @> jsonb_build_array(jsonb_build_object('id', f.id)) or position(f.id in i.notes_html) > 0)
     returning id`);
  for (const { id } of r.rows) await fsp.rm(fileOf(id), { force: true });
  if (r.rows.length) log.info({ n: r.rows.length }, "orphan files removed");
}
