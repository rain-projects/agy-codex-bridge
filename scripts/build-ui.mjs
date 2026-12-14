import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, "..");
const SRC_DIR = join(ROOT_DIR, "ui", "src");
const OUT_HTML = join(ROOT_DIR, "ui", "inspector.html");
const NODE_MODULES_DIR = process.env.BUILD_NODE_MODULES
  ? resolve(process.env.BUILD_NODE_MODULES)
  : join(ROOT_DIR, "node_modules");

const req = createRequire(join(NODE_MODULES_DIR, "_resolver.js"));
const { build } = req("esbuild");

const result = await build({
  entryPoints: [join(SRC_DIR, "app.mjs")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
  nodePaths: [NODE_MODULES_DIR],
});

const jsBundle = result.outputFiles[0].text.replace(
  /<\/script>/gi,
  "<\\/script>"
);
const cssText = await fs.readFile(join(SRC_DIR, "styles.css"), "utf8");

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Codex Inspector</title>
<style>
${cssText}
</style>
</head>
<body class="mode-inline">
<div id="app" class="app-root"></div>
<div id="toast" class="toast" role="status" aria-live="polite"></div>
<script>
${jsBundle}
</script>
</body>
</html>
`;

await fs.writeFile(OUT_HTML, html, "utf8");
console.log(`Built ${OUT_HTML} (${Buffer.byteLength(html, "utf8")} bytes)`);
