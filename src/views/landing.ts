import { createHash } from "node:crypto";
import { assetUrl } from "../assets.js";
import type { FooterLink, LandingExtras } from "../extensions.js";
import { escapeHtml } from "./html.js";
import { ICON_LINKS, ICON_URL, OG_IMAGE_PATH } from "./head.js";

/**
 * The public landing page at / (multitenant mode): what the service does. No
 * cookies and no tenant data, except this app's own changelog (DASHBOARD_CHANGELOG),
 * shown with our own widget for anonymous visitors. Its one stylesheet is allowed
 * by hash; the only script is /widget.js.
 */

const CSS = `:root{--bg:#f6f7f9;--card:#fff;--text:#111827;--muted:#6b7280;--border:#e5e7eb;--accent:#155eef;--accent-fill:#155eef;--accent-soft:#e8f0ff;--new:#155eef;--imp:#0284c7;--fix:#059669;--ann:#d97706}
@media (prefers-color-scheme:dark){:root{--bg:#0b0d12;--card:#151821;--text:#e5e7eb;--muted:#9ca3af;--border:#262a35;--accent:#4d8bff;--accent-fill:#1769ff;--accent-soft:#132443}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent)}
.wrap{max-width:1080px;margin:0 auto;padding:0 24px}
.top{display:flex;align-items:center;justify-content:space-between;padding:20px 0}
.nav{display:flex;align-items:center;gap:18px;font-size:15px}
.nav a{color:var(--muted);text-decoration:none}
.nav a:hover{color:var(--text)}
.whats-new{font:inherit;font-size:15px;font-weight:600;color:var(--accent);background:var(--accent-soft);border:0;border-radius:999px;padding:7px 14px;cursor:pointer}
.whats-new:hover{filter:brightness(.97)}
.whats-new:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.brand{display:flex;align-items:center;gap:8px;font-weight:700;font-size:17px}
.mark{width:26px;height:26px;background:url("${ICON_URL}") center/contain no-repeat}
.hero{display:grid;grid-template-columns:1.1fr .9fr;gap:56px;align-items:center;padding:56px 0 72px}
.eyebrow{display:inline-block;font-size:13px;font-weight:600;color:var(--accent);background:var(--accent-soft);padding:4px 10px;border-radius:999px;margin-bottom:18px}
h1{font-size:clamp(34px,5vw,52px);line-height:1.08;letter-spacing:-.02em;margin:0 0 20px}
.lead{font-size:19px;color:var(--muted);margin:0 0 28px;max-width:34em}
.points{list-style:none;padding:0;margin:0;display:grid;gap:8px;color:var(--muted);font-size:15px}
.points li::before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--accent);margin-right:10px;vertical-align:2px}
.panel{background:var(--card);border:1px solid var(--border);border-radius:16px;box-shadow:0 24px 60px -20px rgba(17,24,39,.25);overflow:hidden}
.panel-head{display:flex;justify-content:space-between;align-items:center;padding:16px 18px;border-bottom:1px solid var(--border);font-weight:700}
.panel-head span{font-size:13px;font-weight:600;color:var(--accent)}
.chips{display:flex;gap:6px;padding:12px 18px 4px}
.chip{font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid var(--border);color:var(--muted)}
.chip.on{background:var(--accent-fill);border-color:var(--accent-fill);color:#fff}
.item{padding:14px 18px;border-bottom:1px solid var(--border)}
.item:last-child{border-bottom:0}
.item.unread{background:linear-gradient(90deg,var(--accent-soft),transparent 70%)}
.meta{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--muted);margin-bottom:3px}
.dot{width:7px;height:7px;border-radius:50%;background:var(--accent)}
.proj{font-weight:600;color:var(--text)}
.cat{font-size:10px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;padding:1px 7px;border-radius:999px;color:var(--c);background:color-mix(in srgb,var(--c) 14%,transparent)}
.c-new{--c:var(--new)}.c-imp{--c:var(--imp)}.c-fix{--c:var(--fix)}.c-ann{--c:var(--ann)}
.item b{display:block;font-size:15px}
.item p{margin:2px 0 0;font-size:13px;color:var(--muted)}
.launcher{display:flex;justify-content:flex-end;margin-top:16px}
.launcher span{display:inline-flex;align-items:center;gap:8px;background:var(--accent-fill);color:#fff;font-size:14px;font-weight:600;padding:9px 16px;border-radius:999px;box-shadow:0 8px 24px -8px var(--accent)}
.launcher i{font-style:normal;background:#ffb000;color:#14213d;font-size:11px;font-weight:700;border-radius:999px;padding:0 6px}
section{padding:64px 0;border-top:1px solid var(--border)}
h2{font-size:30px;line-height:1.2;letter-spacing:-.01em;margin:0 0 10px}
.sub{color:var(--muted);margin:0 0 36px;max-width:40em}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}
.card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:22px}
.card h3{font-size:17px;margin:0 0 6px}
.card p{margin:0;font-size:15px;color:var(--muted)}
.steps{counter-reset:s;display:grid;grid-template-columns:repeat(3,1fr);gap:20px}
.step{counter-increment:s}
.step::before{content:counter(s);display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:50%;background:var(--accent-soft);color:var(--accent);font-weight:700;margin-bottom:12px}
.step h3{font-size:17px;margin:0 0 6px}
.step p{margin:0;color:var(--muted);font-size:15px}
pre{margin:32px 0 0;background:#111827;color:#e5e7eb;border-radius:12px;padding:20px;overflow-x:auto;font:13.5px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}
pre .k{color:#93b8ff}pre .s{color:#86efac}
.variants{display:flex;flex-wrap:wrap;gap:10px;margin-top:8px}
.variants span{background:var(--card);border:1px solid var(--border);border-radius:999px;padding:6px 14px;font-size:14px}
.trust{display:grid;grid-template-columns:repeat(2,1fr);gap:14px 40px;list-style:none;padding:0;margin:0}
.trust li{padding-left:28px;position:relative;color:var(--muted);font-size:15px}
.trust li::before{content:"✓";position:absolute;left:0;color:var(--fix);font-weight:700}
.trust b{color:var(--text)}
.actions{display:flex;flex-wrap:wrap;gap:12px;margin:28px 0 0}
.btn{display:inline-block;font-size:16px;font-weight:600;padding:11px 20px;border-radius:10px;text-decoration:none;color:var(--text);background:var(--card);border:1px solid var(--border)}
.btn:hover{filter:brightness(.97)}
.btn.primary{color:#fff;background:var(--accent-fill);border-color:var(--accent-fill)}
.grid.four{grid-template-columns:repeat(4,1fr)}
.card .price{font-size:28px;font-weight:700;color:var(--text);margin:4px 0 8px}
.card .price small{font-size:14px;font-weight:400;color:var(--muted)}
footer{border-top:1px solid var(--border);padding:28px 0 40px;color:var(--muted);font-size:14px}
footer .links{display:flex;flex-wrap:wrap;gap:6px 18px;margin-top:8px}
footer .links a{color:var(--muted)}
.brand,.nav a,.whats-new{white-space:nowrap}
@media (max-width:480px){.wrap{padding:0 16px}.changelog-link{display:none}.nav{gap:12px}.brand{font-size:15px}.whats-new{padding:6px 12px}}
@media (max-width:600px){.top{flex-wrap:wrap;gap:12px 16px;padding:16px 0}.nav{margin-left:auto;flex-wrap:wrap;justify-content:flex-end;row-gap:8px}}
@media (max-width:860px){.hero{grid-template-columns:1fr;gap:40px;padding:32px 0 56px}.grid,.grid.four,.steps{grid-template-columns:1fr}.trust{grid-template-columns:1fr}}`;

const STYLE_HASH = `'sha256-${createHash("sha256").update(CSS).digest("base64")}'`;

/** For the response: this page's stylesheet and, with our changelog, the widget (same origin). */
export function landingCsp(widget: boolean): string {
  return [
    "default-src 'none'", `style-src ${STYLE_HASH}`,
    ...(widget ? ["script-src 'self'", "connect-src 'self'", "img-src 'self' https: data:"] : ["img-src 'self'"]),
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ].join("; ");
}

/** This app's own changelog: its project's public key, and its public page if published. */
export interface LandingWidget { publicKey: string; publicPage?: string }

const FEATURES: [string, string][] = [
  ["Five ways to show it", "A floating launcher, a badge on your own button, a toast, a top banner or an inline feed. One script tag, styled to match your app, light or dark."],
  ["Unread counts that follow people", "Each user sees what's new to them. Sign the user id on your server and read state follows them across devices."],
  ["The right updates for each user", "Give an update an audience, such as “plan is pro” or “role one of admin, owner”, and only users who match see it."],
  ["Several products, one widget", "Collections bring several changelogs into one list, with a tag and a filter for each product and one unread count."],
  ["A public page and RSS", "Every project can publish a changelog page with RSS, for customers who aren't signed in, and for search engines."],
  ["Slack, Teams and Discord", "Post each update to your team or community as it goes live, or to any endpoint as signed JSON."],
  ["Write with Markdown", "Images, tables, code, a button to the new feature, scheduling, pinning, end dates, and drafts until you're ready."],
  ["Know what landed", "See how many people saw each update, opened it and clicked through, without tracking anything else."],
  ["Works with AI assistants and CI", "Connect Claude over MCP, or call the REST API from CI and scripts, to draft, publish and export your updates."],
];

/** Paths on this site (not protocol-relative), https: and mailto:; at most `max`. */
const safeLinks = (links: FooterLink[] | undefined, max: number): FooterLink[] =>
  (links ?? []).filter((l) => /^(\/(?![/\\])|https:\/\/|mailto:)/i.test(l.href) && l.label.trim() !== "").slice(0, max);
const link = (l: FooterLink, cls?: string) => `<a${cls ? ` class="${cls}"` : ""} href="${escapeHtml(l.href)}">${escapeHtml(l.label)}</a>`;

export function landingPage(publicUrl: string, widget?: LandingWidget, extras: LandingExtras = {}): string {
  const nav = safeLinks(extras.nav, 4).map((l) => link(l)).join("");
  const actions = safeLinks(extras.actions, 3).map((l, i) => link(l, i === 0 ? "btn primary" : "btn")).join("");
  const footerLinks = safeLinks(extras.footer, 8).map((l) => link(l)).join("");
  const features = FEATURES.map(([h, p]) => `<div class="card"><h3>${h}</h3><p>${p}</p></div>`).join("\n");
  const origin = publicUrl.replace(/[<>"&]/g, "");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Changelog Alert: tell your users what's new, inside your app</title>
<meta name="description" content="Changelog Alert shows your product updates inside your app: unread badges, toasts, banners and a changelog feed, aimed at the right users.">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Changelog Alert">
<meta property="og:title" content="Changelog Alert">
<meta property="og:description" content="Tell your users what's new, inside your app.">
<meta property="og:url" content="${origin}/">
<meta property="og:image" content="${origin}${OG_IMAGE_PATH}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="canonical" href="${origin}/">
${ICON_LINKS}
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
<header class="top"><div class="brand"><span class="mark" aria-hidden="true"></span>Changelog Alert</div>
<nav class="nav" aria-label="Site">${widget?.publicPage ? `<a class="changelog-link" href="${escapeHtml(widget.publicPage)}">Changelog</a>` : ""}${widget ? `<button type="button" class="whats-new" id="whats-new">What's new</button>` : ""}${nav}<a href="/login">Sign in</a></nav></header>

<main>
<div class="hero">
  <div>
    <span class="eyebrow">In-app changelog and announcements</span>
    <h1>Tell your users what's new, right where they work.</h1>
    <p class="lead">Changelog Alert puts your product updates inside your app: an unread badge, a toast or a banner when something ships, and the full changelog one click away. Your team writes the update once; every user sees it the next time they open the app.</p>
    <ul class="points">
      <li>One script tag, no cookies, works under a strict Content Security Policy</li>
      <li>Updates aimed at the users they matter to</li>
      <li>A dashboard for your team, with sign-in through your own identity provider</li>
    </ul>${actions ? `
    <div class="actions">${actions}</div>` : ""}
  </div>
  <div aria-hidden="true">
    <div class="panel">
      <div class="panel-head">What's new <span>Mark all as read</span></div>
      <div class="chips"><span class="chip on">All updates</span><span class="chip">Web app</span><span class="chip">API</span></div>
      <div class="item unread"><div class="meta"><span class="dot"></span><span class="proj">Web app</span><span class="cat c-new">New</span>Today</div><b>Dark mode is here</b><p>Switch themes from your profile menu.</p></div>
      <div class="item unread"><div class="meta"><span class="dot"></span><span class="proj">API</span><span class="cat c-imp">Improved</span>Yesterday</div><b>Rate limits doubled</b><p>Every plan now gets twice the requests.</p></div>
      <div class="item"><div class="meta"><span class="proj">Web app</span><span class="cat c-fix">Fixed</span>3 days ago</div><b>No more duplicate emails</b><p>Reports are sent once, even after edits.</p></div>
    </div>
    <div class="launcher"><span>What's new <i>2</i></span></div>
  </div>
</div>

<section>
  <h2>Everything a changelog needs, and nothing it doesn't</h2>
  <p class="sub">Announce features, improvements and fixes where people will actually see them, then keep a record they can come back to.</p>
  <div class="grid">
${features}
  </div>
</section>

<section>
  <h2>How it works</h2>
  <p class="sub">Up and running in a few minutes, with no changes to your backend unless you want verified users.</p>
  <div class="steps">
    <div class="step"><h3>Create a project</h3><p>Pick colours, texts and how unread updates are shown. Say which of your sites may load it.</p></div>
    <div class="step"><h3>Add the script</h3><p>Paste one tag into your app. Optionally pass the signed-in user, and attributes like their plan or role.</p></div>
    <div class="step"><h3>Publish updates</h3><p>Write in the dashboard, or ask your AI assistant. Users see them at once, or at the time you schedule.</p></div>
  </div>
<pre><span class="k">&lt;script</span> src=<span class="s">"${origin}/widget.js"</span>
        data-project=<span class="s">"pk_…"</span> data-variant=<span class="s">"launcher"</span> defer<span class="k">&gt;&lt;/script&gt;</span></pre>
  <div class="variants"><span>launcher</span><span>badge</span><span>toast</span><span>banner</span><span>inline</span></div>
</section>

<section>
  <h2>Built to be safe to embed</h2>
  <p class="sub">The widget runs inside your product, so it is held to the same standard.</p>
  <ul class="trust">
    <li><b>No cookies.</b> For visitors you haven't identified, the widget keeps an anonymous id in local storage, and it records only which updates people saw.</li>
    <li><b>Strict CSP friendly.</b> No inline scripts or styles; isolated in a Shadow DOM so it can't clash with your CSS.</li>
    <li><b>Verified users.</b> An HMAC from your server proves who the user is, and that their attributes are really theirs.</li>
    <li><b>Allowed origins.</b> Each project only loads on the sites you list.</li>
    <li><b>Separate workspaces.</b> Each organisation has its own projects, admins, sign-in settings and audit log.</li>
    <li><b>Your identity provider.</b> Admins sign in with Google, Microsoft Entra, Keycloak or any OpenID Connect provider.</li>
  </ul>
</section>
${extras.sections?.value ?? ""}
</main>

<footer>Changelog Alert. Have a workspace? <a href="/login">Sign in</a>.${footerLinks ? `<div class="links">${footerLinks}</div>` : ""}</footer>
</div>${widget ? `
<script src="${escapeHtml(assetUrl("/widget.js"))}" data-project="${escapeHtml(widget.publicKey)}" data-variant="badge" data-target="#whats-new" defer></script>` : ""}
</body>
</html>`;
}
