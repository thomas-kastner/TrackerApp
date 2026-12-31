// Small SMTP server for Keycloak, reachable only inside the Docker network: Keycloak hands over its mails
// (confirm the mail address, forgot password) and they go out through the mail server of Settings → Mail.
// That way OAuth2 mailboxes (Outlook.com) work too, which Keycloak itself can't use.
import crypto from "node:crypto";
import { SMTPServer } from "smtp-server";
import { config } from "./config.js";
import { transport, tagged } from "./mail.js";

export const RELAY_USER = "keycloak";
const same = (a, b) => crypto.timingSafeEqual(crypto.createHash("sha256").update(String(a)).digest(), crypto.createHash("sha256").update(String(b)).digest());
const refuse = (text) => Object.assign(new Error(text), { responseCode: 451 });

// The sender must be the mailbox of the mail server, otherwise it refuses the mail; the subject gets the same start as all mails
export function withSender(raw, from) {
  const text = raw.toString("latin1"), end = text.search(/\r?\n\r?\n/);
  const head = (end < 0 ? text : text.slice(0, end)).replace(/^(from|sender|return-path):.*(\r?\n[ \t].*)*(\r?\n|$)/gim, "")
    .replace(/^subject:[ \t]*(.*)$/im, (m, s) => "Subject: " + tagged(s));
  const name = /^[\x20-\x7e]*$/.test(from) ? from : from.replace(/^[^<]*/, "TrackerApp ");
  return Buffer.from(`From: ${name}\r\n${head}${end < 0 ? "" : text.slice(end)}`, "latin1");
}

async function forward(raw, to, log) {
  const t = await transport();
  if (!t) throw refuse("No mail server in TrackerApp, Settings, Mail");
  const addr = (/<([^<>]+)>/.exec(t.from) || [, t.from])[1].trim();
  const sent = t.send({ envelope: { from: addr, to }, raw: withSender(raw, t.from) })
    .then(() => log.info({ n: to.length }, "sign-in mail sent"));
  sent.catch((e) => log.error({ err: String((e && e.message) || e) }, "sign-in mail failed"));
  // Keycloak waits 10 seconds at most; a slower mail stays queued here
  await Promise.race([sent, new Promise((r) => setTimeout(r, 8000).unref())]);
}

export function startRelay(log, port = config.relayPort) {
  if (!port) return null;
  const server = new SMTPServer({
    name: "trackerapp", banner: "TrackerApp", disabledCommands: ["STARTTLS"], allowInsecureAuth: true, authOptional: false,
    size: 1048576, maxClients: 10, socketTimeout: 60000, logger: false,
    onAuth(auth, session, cb) {
      if (auth.username === RELAY_USER && same(auth.password || "", config.oidc.clientSecret)) cb(null, { user: RELAY_USER });
      else cb(new Error("Wrong user or password"));
    },
    onRcptTo(address, session, cb) { cb(session.envelope.rcptTo.length >= 5 ? new Error("Too many recipients") : null); },
    onData(stream, session, cb) {
      const parts = [];
      stream.on("data", (d) => parts.push(d));
      stream.on("end", () => {
        if (stream.sizeExceeded) return cb(Object.assign(new Error("Too large"), { responseCode: 552 }));
        forward(Buffer.concat(parts), session.envelope.rcptTo.map((r) => r.address), log).then(() => cb(null, "Accepted"), (e) => cb(refuse(String((e && e.message) || e).slice(0, 200))));
      });
    },
  });
  server.on("error", (e) => log.warn({ err: e.message }, "mail relay"));
  server.listen(port, "0.0.0.0");
  return server;
}
