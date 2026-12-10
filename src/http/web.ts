import type { FastifyInstance } from "fastify";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { param } from "./request.js";

const markdownBundle = new URL(
  "./browser/markdown-it.esm.min.mjs",
  import.meta.resolve("markdown-it"),
);

export function registerWebRoutes(
  app: FastifyInstance,
  web: string,
) {
  for (const path of ["/", "/dot/:slug", "/dot/:slug/:taskID"]) {
    app.get(path, async (_request, reply) =>
      reply
        .type("text/html; charset=utf-8")
        .send(await readFile(resolve(web, "index.html"))),
    );
  }
  app.get("/observability", async (_request, reply) =>
    reply.type("text/html; charset=utf-8").send(await readFile(resolve(web, "observability.html"))),
  );
  app.get("/assets/*", async (request, reply) => {
    const file = param(request, "*");
    if (!/^(?:(?:core|view)\/(?:[\w-]+\/)*)?[\w-]+\.(?:js|css)$/.test(file))
      throw new Error("NOT_FOUND");
    const type = file.endsWith(".css")
      ? "text/css; charset=utf-8"
      : "text/javascript; charset=utf-8";
    reply.header("Cache-Control", "no-cache");
    if (file === "markdown.js") return reply.type(type).send(await readFile(markdownBundle));

    try {
      const root = await realpath(web);
      const path = await realpath(resolve(root, file));
      const inside = relative(root, path);
      if (isAbsolute(inside) || inside === ".." || inside.startsWith(".." + sep) ||
          !(await stat(path)).isFile())
        throw new Error("NOT_FOUND");
      return reply.type(type).send(await readFile(path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") throw new Error("NOT_FOUND");
      throw error;
    }
  });
}
