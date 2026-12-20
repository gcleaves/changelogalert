import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const watch = process.argv.includes("--watch");
await mkdir("public", { recursive: true });

const common = { bundle: true, minify: true, sourcemap: true, format: "iife", target: ["es2020", "safari15"], legalComments: "none", logLevel: "info" };

await Promise.all([
  // The widget runs inside other people's apps: it's MIT licensed (widget/LICENSE), and says so.
  build({ ...common, entryPoints: ["widget/src/index.ts"], outfile: "public/widget.js", banner: { js: "/*! Changelog Alert widget | MIT License */" } }),
  build({ ...common, entryPoints: ["admin-assets/admin.ts"], outfile: "public/admin.js" }),
  // The icon's URL carries a hash of the file, so browsers fetch a new icon at once.
  Promise.all([readFile("admin-assets/admin.css", "utf8"), readFile("public/favicon.svg")]).then(([css, icon]) =>
    writeFile("public/admin.css", css.replaceAll('url("/favicon.svg")', `url("/favicon.svg?v=${createHash("sha256").update(icon).digest("hex").slice(0, 12)}")`))),
]);
if (watch) console.log("(watch not implemented; re-run on change)");
