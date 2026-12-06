import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Store } from "../infra/db.js";
import { param } from "./request.js";

export function registerTaskEventRoutes(
  app: FastifyInstance,
  store: Store,
) {
  const streams = new Set<() => void>();
  app.addHook("preClose", async () => {
    for (const close of streams) close();
  });

  app.get("/api/tasks/:id/events", async (request) => {
    const task = store.task(param(request));
    return store.events(task.id, cursor(request));
  });
  app.get("/api/tasks/:id/stream", async (request, reply) => {
    const task = store.task(param(request));
    let after = cursor(request);
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    reply.raw.write(": connected\n\n");
    const timer = setInterval(() => {
      if (reply.raw.writableNeedDrain) return;
      for (const event of store.events(task.id, after)) {
        const more = reply.raw.write(
          "id: " + event.sequence + "\ndata: " + JSON.stringify(event) + "\n\n",
        );
        after = event.sequence;
        if (!more) break;
      }
    }, 150);
    const heartbeat = setInterval(() => {
      if (!reply.raw.writableNeedDrain) reply.raw.write(": heartbeat\n\n");
    }, 15_000);
    const close = () => {
      clearInterval(timer);
      clearInterval(heartbeat);
      streams.delete(close);
      reply.raw.end();
    };
    streams.add(close);
    reply.raw.once("close", close);
  });
}

function cursor(request: FastifyRequest) {
  const value = Number(
    request.headers["last-event-id"] ??
      (request.query as { after?: string }).after ??
      0,
  );
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("INVALID_CURSOR");
  return value;
}
