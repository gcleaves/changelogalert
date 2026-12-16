import type { FooterLink } from "../extensions.js";
import { escapeHtml, html, trustedHtml, type SafeHtml } from "./html.js";
import type { Project } from "../repo/projects.js";
import type { PublicEntry } from "../repo/entries.js";
import type { Labels } from "../content/style.js";

/**
 * The public changelog page and RSS feed: a project's live updates, for anyone.
 * No scripts. Styles are inline, allowed by the response's CSP nonce; every
 * colour comes from the validated theme. Entry HTML went through the sanitizer
 * when it was saved.
 */

/** What a page shows and looks like: a project's, or a collection's (whose updates name their project). */
export interface PageSource extends Pick<Project, "name" | "theme" | "labels"> { showProject?: boolean }

const HEX = /^#[0-9a-f]{6}$/i;
const hex = (v: string, d: string) => (HEX.test(v) ? v : d);

function css(p: PageSource): string {
  const t = p.theme;
  const accent = hex(t.accentColor, "#4f46e5");
  const light = `--bg:${hex(t.backgroundColor, "#ffffff")};--text:${hex(t.textColor, "#111827")};`;
  const dark = `--bg:${hex(t.darkBackgroundColor, "#111827")};--text:${hex(t.darkTextColor, "#f3f4f6")};`;
  const cats = `--cat-new:${hex(t.catNewColor, accent)};--cat-improvement:${hex(t.catImprovementColor, "#0284c7")};--cat-fix:${hex(t.catFixColor, "#059669")};--cat-announcement:${hex(t.catAnnouncementColor, "#d97706")};`;
  const scheme = t.colorScheme === "dark" ? `:root{${dark}}` : t.colorScheme === "auto" ? `:root{${light}}@media (prefers-color-scheme: dark){:root{${dark}}}` : `:root{${light}}`;
  return `${scheme}:root{--accent:${accent};${cats}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:720px;margin:0 auto;padding:48px 20px 64px}
a{color:var(--accent)}
header{display:flex;align-items:baseline;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:32px}
h1{font-size:28px;line-height:1.2;margin:0}
.rss{font-size:14px}
article{padding:24px 0;border-top:1px solid color-mix(in srgb,var(--text) 14%,transparent)}
.meta{display:flex;align-items:center;gap:10px;font-size:13px;color:color-mix(in srgb,var(--text) 60%,transparent);margin-bottom:6px}
.cat{font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;padding:2px 8px;border-radius:999px;color:var(--c);background:color-mix(in srgb,var(--c) 14%,transparent)}
.cat-new{--c:var(--cat-new)}.cat-improvement{--c:var(--cat-improvement)}.cat-fix{--c:var(--cat-fix)}.cat-announcement{--c:var(--cat-announcement)}
.pin{color:var(--accent);font-weight:600}
.project{font-weight:600;color:var(--text)}
h2{font-size:20px;line-height:1.3;margin:0 0 6px}
h2 a{color:inherit;text-decoration:none}
h2 a:hover{text-decoration:underline}
.summary{margin:0 0 8px;color:color-mix(in srgb,var(--text) 75%,transparent)}
.body img{max-width:100%;height:auto}
.body pre{overflow-x:auto;padding:12px;border-radius:8px;background:color-mix(in srgb,var(--text) 6%,transparent)}
.body table{border-collapse:collapse;margin:8px 0}
.body th,.body td{border:1px solid color-mix(in srgb,var(--text) 16%,transparent);padding:4px 10px;text-align:left}
.body blockquote{margin:8px 0;padding-left:12px;border-left:3px solid color-mix(in srgb,var(--text) 20%,transparent)}
.cta{display:inline-block;margin-top:8px;padding:8px 14px;border-radius:8px;background:var(--accent);color:#fff;font-weight:600;font-size:14px;text-decoration:none}
nav.pages{display:flex;justify-content:space-between;margin-top:32px;font-size:15px}
.back{display:inline-block;margin-bottom:24px;font-size:14px}
.empty{color:color-mix(in srgb,var(--text) 60%,transparent)}
footer.site{margin-top:48px;padding-top:16px;border-top:1px solid color-mix(in srgb,var(--text) 12%,transparent);font-size:13px;display:flex;gap:16px}
footer.site a{color:color-mix(in srgb,var(--text) 60%,transparent)}`;
}

const dateText = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
/** Only links that work outside the host app: a path ("/settings") means a page of the app, not of this site. */
const absolute = (url: string | null) => (url && /^https?:\/\//i.test(url) ? url : null);

function articleEl(p: PageSource, base: string, e: PublicEntry, full: boolean): SafeHtml {
  const labels = p.labels;
  const cta = absolute(e.cta_url);
  const link = `${base}/${e.id}`;
  return html`<article id="update-${e.id}">
  <div class="meta">
    ${p.showProject ? html`<span class="project">${e.project_name}</span>` : ""}
    <span class="cat cat-${e.category}">${labels[`cat_${e.category}` as keyof Labels]}</span>
    <time datetime="${new Date(e.published_at).toISOString()}">${dateText(e.published_at)}</time>
    ${e.pinned ? html`<span class="pin">${labels.pinned}</span>` : ""}
  </div>
  ${full ? html`<h1>${e.title}</h1>` : html`<h2><a href="${link}">${e.title}</a></h2>`}
  ${e.summary ? html`<p class="summary">${e.summary}</p>` : ""}
  <div class="body">${trustedHtml(e.body_html)}</div>
  ${cta ? html`<a class="cta" href="${cta}" rel="noopener">${e.cta_label || labels.learnMore}</a>` : ""}
</article>`;
}

function footer(links: FooterLink[] | undefined): SafeHtml | string {
  return links?.length ? html`<footer class="site">${links.map((l) => html`<a href="${l.href}" rel="noopener nofollow">${l.label}</a>`)}</footer>` : "";
}

function shell(o: { p: PageSource; nonce: string; title: string; description: string; canonical: string; rss: string; body: SafeHtml; ogType: string; footer?: FooterLink[] }): string {
  return `<!DOCTYPE html>${html`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${o.title}</title>
<meta name="description" content="${o.description}">
<link rel="canonical" href="${o.canonical}">
<link rel="alternate" type="application/rss+xml" title="${o.p.name}: ${o.p.labels.title}" href="${o.rss}">
<meta property="og:type" content="${o.ogType}">
<meta property="og:title" content="${o.title}">
<meta property="og:description" content="${o.description}">
<meta property="og:url" content="${o.canonical}">
<style nonce="${o.nonce}">${trustedHtml(css(o.p))}</style>
</head>
<body><main>${o.body}${footer(o.footer)}</main></body>
</html>`}`;
}

export function publicListPage(o: { project: PageSource; base: string; nonce: string; entries: PublicEntry[]; page: number; pages: number; footer?: FooterLink[] }): string {
  const p = o.project;
  const title = `${p.labels.title}: ${p.name}`;
  const pageUrl = (n: number) => (n <= 1 ? o.base : `${o.base}?page=${n}`);
  const body = html`
<header><h1>${title}</h1><a class="rss" href="${o.base}/rss.xml">RSS</a></header>
${o.entries.length ? o.entries.map((e) => articleEl(p, o.base, e, false)) : html`<p class="empty">${p.labels.empty}</p>`}
${o.pages > 1 ? html`<nav class="pages" aria-label="Pages">
  <span>${o.page > 1 ? html`<a href="${pageUrl(o.page - 1)}" rel="prev">← Newer</a>` : ""}</span>
  <span>${o.page < o.pages ? html`<a href="${pageUrl(o.page + 1)}" rel="next">Older →</a>` : ""}</span>
</nav>` : ""}`;
  return shell({ p, nonce: o.nonce, title, description: `${p.labels.title}: the latest updates to ${p.name}.`, canonical: pageUrl(o.page), rss: `${o.base}/rss.xml`, body, ogType: "website", footer: o.footer });
}

export function publicEntryPage(o: { project: PageSource; base: string; nonce: string; entry: PublicEntry; footer?: FooterLink[] }): string {
  const p = o.project;
  const e = o.entry;
  const body = html`<a class="back" href="${o.base}">← ${p.labels.allUpdates}</a>${articleEl(p, o.base, e, true)}`;
  return shell({ p, nonce: o.nonce, title: `${e.title} · ${p.name}`, description: e.summary || e.title, canonical: `${o.base}/${e.id}`, rss: `${o.base}/rss.xml`, body, ogType: "article", footer: o.footer });
}

/** XML text: escapeHtml covers &, <, >, quotes; RSS readers take the entity forms. Control characters are dropped. */
const x = (s: string) => escapeHtml(s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ""));

/** RSS 2.0, newest first. Descriptions carry the update's sanitized HTML, escaped. */
export function rssFeed(o: { project: PageSource; base: string; entries: PublicEntry[] }): string {
  const p = o.project;
  const items = o.entries.map((e) => {
    const link = `${o.base}/${e.id}`;
    const cta = absolute(e.cta_url);
    const description = `${e.summary ? `<p>${escapeHtml(e.summary)}</p>` : ""}${e.body_html}${cta ? `<p><a href="${escapeHtml(cta)}">${escapeHtml(e.cta_label || p.labels.learnMore)}</a></p>` : ""}`;
    return `  <item>
    <title>${x(p.showProject ? `${e.project_name}: ${e.title}` : e.title)}</title>
    <link>${x(link)}</link>
    <guid isPermaLink="true">${x(link)}</guid>
    <pubDate>${new Date(e.published_at).toUTCString()}</pubDate>
    <category>${x(p.labels[`cat_${e.category}` as keyof Labels])}</category>${p.showProject ? `\n    <category>${x(e.project_name)}</category>` : ""}
    <description>${x(description)}</description>
  </item>`;
  }).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
  <title>${x(`${p.labels.title}: ${p.name}`)}</title>
  <link>${x(o.base)}</link>
  <description>${x(`The latest updates to ${p.name}.`)}</description>
  <atom:link href="${x(`${o.base}/rss.xml`)}" rel="self" type="application/rss+xml"/>
${o.entries[0] ? `  <lastBuildDate>${new Date(o.entries[0].published_at).toUTCString()}</lastBuildDate>\n` : ""}${items}
</channel>
</rss>
`;
}
