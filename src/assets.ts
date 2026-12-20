import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", fileURLToPath(import.meta.url).includes(`${path.sep}dist${path.sep}`) ? ".." : "");
export const PUBLIC_DIR = path.join(ROOT, "public");

const versions = new Map<string, string>();

/**
 * A served file's URL with a hash of its contents ("/assets/admin.js?v=3f9c…").
 * A proxy may make browsers cache files for hours whatever the app's headers
 * say (Cloudflare's Browser Cache TTL), so after an upgrade a page could run
 * the old script or icon; a new hash is a new URL. Hashed once per process: the
 * files only change with a new build. A missing file (assets not built) gets no tag.
 */
export type AssetPath = "/assets/admin.js" | "/assets/admin.css" | "/widget.js" | "/favicon.ico" | "/favicon.svg" | "/apple-touch-icon.png" | "/og-image.png";

export function assetUrl(url: AssetPath): string {
  let v = versions.get(url);
  if (v === undefined) {
    try {
      v = createHash("sha256").update(readFileSync(path.join(PUBLIC_DIR, path.basename(url)))).digest("hex").slice(0, 12);
    } catch {
      v = "";
    }
    versions.set(url, v);
  }
  return v ? `${url}?v=${v}` : url;
}
