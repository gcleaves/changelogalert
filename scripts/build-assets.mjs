import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";

const watch = process.argv.includes("--watch");
await mkdir("public", { recursive: true });

const common = { bundle: true, minify: true, sourcemap: true, format: "iife", target: ["es2020", "safari15"], legalComments: "none", logLevel: "info" };

await Promise.all([
  // The widget runs inside other people's apps: it's MIT licensed (widget/LICENSE), and says so.
  build({ ...common, entryPoints: ["widget/src/index.ts"], outfile: "public/widget.js", banner: { js: "/*! Changelog Alert widget | MIT License */" } }),
  build({ ...common, entryPoints: ["admin-assets/admin.ts"], outfile: "public/admin.js" }),
  copyFile("admin-assets/admin.css", "public/admin.css"),
]);
if (watch) console.log("(watch not implemented; re-run on change)");
