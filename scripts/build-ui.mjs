import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "dist");

fs.mkdirSync(outDir, { recursive: true });

const cssText = fs.readFileSync(path.join(rootDir, "src", "ui", "styles.css"), "utf8");
const bundled = await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "ui", "app.js")],
  bundle: true,
  minify: true,
  format: "iife",
  platform: "browser",
  write: false,
});

const jsCode = bundled.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const html = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Context Monitor</title>
  <style>${cssText}</style>
</head>
<body>
  <div id="root"></div>
  <script>${jsCode}</script>
</body>
</html>
`;

const outPath = path.join(outDir, "app.html");
fs.writeFileSync(outPath, html, "utf8");
console.log(`Built ${outPath} (${Buffer.byteLength(html, "utf8")} bytes)`);
