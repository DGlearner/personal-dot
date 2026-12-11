import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);
const showcase = new URL("showcase/", root);
const assets = new URL("assets/", showcase);
await mkdir(assets, { recursive: true });

await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ["scripts/showcase-replay.mjs"],
  outfile: fileURLToPath(new URL("replay.js", assets)),
  bundle: true,
  minify: true,
  target: ["es2020"],
  format: "iife",
  plugins: [{
    name: "workbench-markdown",
    setup(builder) {
      builder.onResolve({ filter: /^\/assets\/markdown\.js$/ }, () => ({
        path: fileURLToPath(new URL("./browser/markdown-it.esm.min.mjs", import.meta.resolve("markdown-it"))),
      }));
    },
  }],
});

await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ["web/styles.css"],
  outfile: fileURLToPath(new URL("workbench.css", assets)),
  bundle: false,
  minify: true,
});

await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ["web/observability.css"],
  outfile: fileURLToPath(new URL("observability.css", assets)),
  bundle: false,
  minify: true,
});

const shortHash = async (url) =>
  createHash("sha256").update(await readFile(url)).digest("hex").slice(0, 8);

const [workbenchHash, obsHash, stylesHash, replayHash] = await Promise.all([
  shortHash(new URL("workbench.css", assets)),
  shortHash(new URL("observability.css", assets)),
  shortHash(new URL("styles.css", showcase)),
  shortHash(new URL("replay.js", assets)),
]);

const indexUrl = new URL("index.html", showcase);
let html = await readFile(indexUrl, "utf8");
for (const [pattern, replacement] of [
  [/(\.\/assets\/workbench\.css)(?:\?v=[\w-]+)?/, `$1?v=${workbenchHash}`],
  [/(\.\/assets\/observability\.css)(?:\?v=[\w-]+)?/, `$1?v=${obsHash}`],
  [/(\.\/styles\.css)(?:\?v=[\w-]+)?/, `$1?v=${stylesHash}`],
  [/(\.\/assets\/replay\.js)(?:\?v=[\w-]+)?/, `$1?v=${replayHash}`],
]) {
  if (!pattern.test(html)) throw new Error(`Missing showcase asset reference: ${pattern}`);
  html = html.replace(pattern, replacement);
}
await writeFile(indexUrl, html, "utf8");
