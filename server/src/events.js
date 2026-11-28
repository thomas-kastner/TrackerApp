// Live updates to the browsers (Server-Sent Events). The page reloads the named part when told.
const clients = new Set();

export function eventsRoute(app) {
  app.get("/events", async (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    const c = { res, user: req.user.id };
    clients.add(c);
    req.raw.on("close", () => clients.delete(c));
  });
}

export function broadcast(msg) {
  const line = `event: change\ndata: ${JSON.stringify({ topic: msg.topic || "" })}\n\n`;
  for (const c of clients) c.res.write(line);
}

// a removed person's open pages stop getting updates
export function closeUser(userId) {
  for (const c of clients) if (c.user === userId) { c.res.end(); clients.delete(c); }
}

setInterval(() => { for (const c of clients) c.res.write(": ping\n\n"); }, 25000).unref();
