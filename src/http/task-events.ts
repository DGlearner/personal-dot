import type { FastifyInstance, FastifyRequest } from "fastify";
import { taskEventPageSize, type Store } from "../infra/db.js";
import { param } from "./request.js";

const maxStreams = 64;

export function registerTaskEventRoutes(
  app: FastifyInstance,
  store: Store,
) {
  const streams = new Set<() => void>();
  app.addHook("preClose", async () => {
    for (const close of [...streams]) close();
  });

  app.get("/api/tasks/:id/events", async (request) => {
    const task = store.task(param(request));
    return store.events(task.id, cursor(request));
  });
  app.get("/api/tasks/:id/stream", async (request, reply) => {
    const task = store.task(param(request));
    let after = cursor(request);
    if (streams.size >= maxStreams) throw new Error("STREAM_LIMIT_REACHED");
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    });
    let scheduled: ReturnType<typeof setImmediate> | undefined;
    let closed = false;
    let unsubscribe: () => void = () => {};
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      if (scheduled) clearImmediate(scheduled);
      reply.raw.off("drain", wake);
      reply.raw.off("error", close);
      request.raw.off("close", close);
      if (heartbeat) clearInterval(heartbeat);
      streams.delete(close);
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
    };
    function wake() {
      if (closed || scheduled || reply.raw.writableNeedDrain) return;
      scheduled = setImmediate(pump);
    }
    function pump() {
      scheduled = undefined;
      if (closed || reply.raw.destroyed || reply.raw.writableEnded || reply.raw.writableNeedDrain) return;
      try {
        const page = store.events(task.id, after);
        for (const event of page) {
          if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
            close();
            return;
          }
          const more = reply.raw.write(
            "id: " + event.sequence + "\ndata: " + JSON.stringify(event) + "\n\n",
          );
          after = event.sequence;
          if (!more) return;
        }
        if (page.length === taskEventPageSize) wake();
      } catch {
        close();
      }
    }
    streams.add(close);
    reply.raw.once("close", close);
    reply.raw.once("error", close);
    request.raw.once("close", close);
    if (request.raw.destroyed || reply.raw.destroyed || reply.raw.closed) {
      close();
      return;
    }
    unsubscribe = store.subscribeTask(task.id, wake);
    reply.raw.on("drain", wake);
    heartbeat = setInterval(() => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
        close();
        return;
      }
      if (!reply.raw.writableNeedDrain) reply.raw.write(": heartbeat\n\n");
    }, 15_000).unref();
    reply.raw.write(": connected\n\n");
    wake();
  });
}

function cursor(request: FastifyRequest) {
  const header = request.headers["last-event-id"];
  const raw = (typeof header === "string" && header.trim() ? header.trim() : undefined) ??
    (request.query as { after?: unknown }).after;
  if (raw === undefined) return 0;
  if (typeof raw !== "string" || !/^\d+$/.test(raw))
    throw new Error("INVALID_CURSOR");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("INVALID_CURSOR");
  return value;
}
