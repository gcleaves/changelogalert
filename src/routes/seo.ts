import path from "node:path";
import { Router, type Response } from "express";
import { PUBLIC_DIR } from "../assets.js";
import type { DB } from "../db.js";
import type { FeedRepo } from "../repo/entries.js";
import { tenantRepos } from "../repo/index.js";
import type { Tenant } from "../repo/tenants.js";
import { escapeHtml } from "../views/html.js";

/** A page for the sitemap: a path on this site, and when it last changed (ms), if known. */
export interface SitemapPage {
  path: string;
  lastmod?: number;
}

/** Most URLs one sitemap file may list. */
const SITEMAP_MAX = 50_000;
/** Update pages listed per public changelog. */
const ENTRIES_PER_PAGE_LIST = 1000;

/** The site's icons and share image, served at the root as browsers and crawlers look for them there. */
const ROOT_FILES: Record<string, string> = {
  "/favicon.ico": "image/x-icon",
  "/favicon.svg": "image/svg+xml",
  "/apple-touch-icon.png": "image/png",
  "/og-image.png": "image/png",
};

/**
 * The public changelog pages of the operator's own tenant: each project's
 * (in each of its languages) with its updates, and each collection's. Other
 * tenants' pages aren't listed: their owners decide where to link them from,
 * and a site's sitemap shouldn't vouch for what its customers publish.
 */
export function publicChangelogPages(db: DB, feed: FeedRepo, tenant: Tenant, prefix: string): SitemapPage[] {
  const repos = tenantRepos(db, tenant);
  const out: SitemapPage[] = [];
  for (const p of repos.projects.list()) {
    if (!p.publicPage) continue;
    const base = `${prefix}/changelog/${p.slug}`;
    const { entries } = feed.publicList(p.id, ENTRIES_PER_PAGE_LIST, 0, { pinnedFirst: false });
    const lastmod = entries[0]?.published_at;
    out.push({ path: base, lastmod });
    for (const l of p.languages) out.push({ path: `${base}?lang=${encodeURIComponent(l)}`, lastmod });
    for (const e of entries) out.push({ path: `${base}/${e.id}`, lastmod: e.published_at });
  }
  for (const c of repos.collections.list()) {
    if (!c.publicPage || !c.projectIds.length) continue;
    const { entries } = feed.publicList(c.projectIds, 1, 0, { pinnedFirst: false });
    out.push({ path: `${prefix}/changelog/${c.slug}`, lastmod: entries[0]?.published_at });
  }
  return out;
}

export function sitemapXml(publicUrl: string, pages: SitemapPage[]): string {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const p of pages) {
    if (!p.path.startsWith("/") || p.path.startsWith("//")) continue;
    const loc = `${publicUrl}${p.path}`;
    if (seen.has(loc)) continue;
    seen.add(loc);
    const lastmod = p.lastmod && Number.isFinite(p.lastmod) ? `<lastmod>${new Date(p.lastmod).toISOString().slice(0, 10)}</lastmod>` : "";
    urls.push(`  <url><loc>${escapeHtml(loc)}</loc>${lastmod}</url>`);
    if (urls.length >= SITEMAP_MAX) break;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join("\n")}
</urlset>
`;
}

/**
 * robots.txt, sitemap.xml, the icons and the share image. Dashboards and
 * sign-in pages aren't disallowed here: they send `X-Robots-Tag: noindex`
 * instead, which crawlers only see if they may fetch them.
 */
export function seoRoutes(d: { publicUrl: string; noindex?: boolean; pages: () => SitemapPage[] }): Router {
  const r = Router();
  const cacheable = (res: Response, seconds: number) => res.setHeader("Cache-Control", `public, max-age=${seconds}`);

  r.get("/robots.txt", (_req, res) => {
    cacheable(res, 3600);
    res.type("text/plain").send(d.noindex
      ? "User-agent: *\nDisallow: /\n"
      : `User-agent: *\nAllow: /\n\nSitemap: ${d.publicUrl}/sitemap.xml\n`);
  });

  r.get("/sitemap.xml", (_req, res) => {
    cacheable(res, 3600);
    res.type("application/xml; charset=utf-8").send(sitemapXml(d.publicUrl, d.pages()));
  });

  for (const [file, type] of Object.entries(ROOT_FILES)) {
    r.get(file, (_req, res) => {
      cacheable(res, 86400);
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.type(type).sendFile(path.join(PUBLIC_DIR, file.slice(1)));
    });
  }
  return r;
}
