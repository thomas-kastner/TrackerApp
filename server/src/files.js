// Attachments and screenshots: checked, optionally virus-scanned, stored on the files volume.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { config } from "./config.js";
import { q } from "./db.js";

export const TYPES = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  pdf: "application/pdf", mp4: "video/mp4", webm: "video/webm", csv: "text/csv", md: "text/markdown", json: "application/json",
  txt: "text/plain", log: "text/plain", ps1: "text/plain", psm1: "text/plain", xml: "text/plain", ini: "text/plain",
  // Office files without macros (the macro formats .xlsm/.docm/.pptm stay out) and Outlook mails
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", msg: "application/vnd.ms-outlook", eml: "message/rfc822",
};
// first bytes each type must start with
const MAGIC = {
  "image/png": [[0x89, 0x50, 0x4e, 0x47]],
  "image/jpeg": [[0xff, 0xd8, 0xff]],
  "image/gif": [[0x47, 0x49, 0x46, 0x38]],
  "image/webp": [[0x52, 0x49, 0x46, 0x46]],
  "application/pdf": [[0x25, 0x50, 0x44, 0x46]],
  "video/webm": [[0x1a, 0x45, 0xdf, 0xa3]],
  // Office Open XML files are zip archives; Outlook .msg is an OLE compound file
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [[0x50, 0x4b, 0x03, 0x04]],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [[0x50, 0x4b, 0x03, 0x04]],
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": [[0x50, 0x4b, 0x03, 0x04]],
  "application/vnd.ms-outlook": [[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]],
};
const startsWith = (buf, sig) => sig.every((b, i) => buf[i] === b);
const err = (statusCode, code, message) => Object.assign(new Error(message || code), { statusCode, code });
const fileOf = (id) => path.join(config.filesDir, id);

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
    const mime = TYPES[ext] || (Object.values(TYPES).includes(part.mimetype) ? part.mimetype : "");
    if (!mime) throw err(415, "unsupported_type");
    let buf;
    try { buf = await part.toBuffer(); } catch (_) { throw err(413, "too_large"); }
    if (part.file.truncated || buf.length > config.maxUploadMb * 1048576) throw err(413, "too_large");
    if (!buf.length) throw err(400, "empty_file");
    if (MAGIC[mime] && !MAGIC[mime].some((sig) => startsWith(buf, sig))) throw err(415, "unsupported_type", "content does not match the file type");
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

// Files no item refers to any more (removed attachments, abandoned uploads) go after two days
export async function removeOrphanFiles(log) {
  const r = await q(`delete from files f
     where f.uploaded_at < now() - interval '2 days'
       and not exists (select 1 from items i where i.attachments @> jsonb_build_array(jsonb_build_object('id', f.id)) or position(f.id in i.notes_html) > 0)
     returning id`);
  for (const { id } of r.rows) await fsp.rm(fileOf(id), { force: true });
  if (r.rows.length) log.info({ n: r.rows.length }, "orphan files removed");
}
