import { assetUrl } from "../assets.js";
import { FOLLOWING_COLORS, CATEGORIES, POSITIONS, SCHEMES, type Labels, type Theme } from "../content/style.js";
import type { Admin } from "../repo/admins.js";
import type { PendingSignIn } from "../security/signIn.js";
import { PRESET_LABELS, PRESETS, type TenantOidcSettings } from "../security/tenantOidc.js";
import { TOKEN_LIFETIMES_DAYS, type ApiToken, type TokenScope } from "../repo/apiTokens.js";
import type { AuditEvent } from "../repo/audit.js";
import type { LinkPurpose } from "../repo/userLinks.js";
import type { Entry, EntryWithStats } from "../repo/entries.js";
import { audienceSummary, readAudience } from "../content/audience.js";
import type { Project } from "../repo/projects.js";
import { html, trustedHtml, type SafeHtml } from "./html.js";
import { BUILTIN_LABELS, builtinLabels, languageName } from "../content/i18n.js";
import type { TranslationFields } from "../content/translations.js";
import { assistantPrompt, WIDGET_GUIDES, type GuideLink } from "./assistantPrompt.js";
import { csrfField, errorList, fieldAttrs, fieldError, isoTime, type FormError } from "./layout.js";
import { tenantBase, tp } from "./paths.js";

/* ---------------------------------------------------------------- auth -- */

export function loginPage(o: {
  csrf: string;
  error?: string;
  email?: string;
  notice?: string;
  /** Label of the Keycloak button; no button when undefined. */
  oidcName?: string;
  passwordLogin: boolean;
  /** Signing in again before a sensitive action; where to return to. */
  reauth?: string;
  /** Offer "Forgot your password?" (email is set up). */
  forgot?: boolean;
  /** The provider signed someone in whom we refused: its sign-out page, to switch accounts. */
  providerSignOut?: { name: string; url: string };
}): SafeHtml {
  const password = html`
  <form method="post" action="${tp(`/login`)}" class="stack">
    ${csrfField(o.csrf)}
    ${o.reauth ? html`<input type="hidden" name="reauth" value="${o.reauth}">` : ""}
    <label>Email <input type="email" name="email" value="${o.email ?? ""}" required autocomplete="username" ${o.oidcName ? "" : "autofocus"}></label>
    <label>Password <input type="password" name="password" required autocomplete="current-password"></label>
    <button type="submit" class="${o.oidcName ? "" : "primary"}">Sign in${o.oidcName ? " with password" : ""}</button>
    ${o.forgot && !o.reauth ? html`<p class="small"><a href="${tp(`/login/forgot`)}">Forgot your password?</a></p>` : ""}
  </form>`;
  return html`
<div class="card auth">
  <h1><span class="brand-mark" aria-hidden="true"></span>Sign in</h1>
  ${o.notice ? html`<div class="flash" role="status">${o.notice}</div>` : ""}
  ${o.error ? errorList([o.error]) : ""}
  ${o.providerSignOut ? providerSignOut(o.providerSignOut) : ""}
  ${o.oidcName ? html`<p><a class="button ${o.providerSignOut ? "" : "primary "}block" href="${tp(o.reauth ? `/login/oidc?reauth=${o.reauth}` : `/login/oidc`)}">Sign in with ${o.oidcName}</a></p>` : ""}
  ${o.passwordLogin && o.oidcName
    ? html`<details class="break-glass"${o.email ? html` open` : ""}><summary class="muted">Sign in with a password instead</summary>${password}</details>`
    : o.passwordLogin ? password : ""}
</div>
${tenantBase() && !o.reauth ? html`<p class="small muted center">Not your workspace? <a href="/login">Find yours</a></p>` : ""}`;
}

/**
 * After a refusal the person is still signed in at the provider, so "Sign in"
 * would bring the same account straight back: offer its sign-out page. A plain
 * link (the provider asks them to confirm, as there's no ID token hint).
 */
export function providerSignOut(o: { name: string; url: string }): SafeHtml {
  return html`<p><a class="button primary block" href="${o.url}">Sign out of ${o.name}</a></p>
  <p class="muted small">Then sign in again with an account that has access.</p>`;
}

/** Asks for an email to send a password reset link to. The answer is the same whether or not it's an admin's. */
export function forgotPage(o: { csrf: string; sent?: string; error?: string; email?: string }): SafeHtml {
  return html`
<div class="card auth">
  <h1><span class="brand-mark" aria-hidden="true"></span>Reset your password</h1>
  ${o.sent ? html`<div class="flash" role="status">If ${o.sent} is an admin's email here, we've sent it a link to choose a new password. It works once, for 72 hours.</div>
  <p><a href="${tp(`/login`)}">Back to sign in</a></p>` : html`
  ${o.error ? errorList([o.error]) : ""}
  <p class="muted">Enter your admin email and we'll send you a link to choose a new password.</p>
  <form method="post" action="${tp(`/login/forgot`)}" class="stack">
    ${csrfField(o.csrf)}
    <label>Email <input type="email" name="email" value="${o.email ?? ""}" required autocomplete="username" autofocus></label>
    <button type="submit" class="primary">Send link</button>
  </form>
  <p class="small"><a href="${tp(`/login`)}">Back to sign in</a></p>`}
</div>`;
}

/**
 * Shown after a Keycloak sign-in. Navigating on from our own page (rather than
 * redirecting) makes the browser send the SameSite=Strict session cookie.
 */
export function continuePage(to: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="refresh" content="0;url=${to}"><title>Signing in…</title><link rel="stylesheet" href="${assetUrl("/assets/admin.css")}"></head>
<body><main class="narrow"><div class="card auth"><p>Signed in. <a href="${to}">Continue to the dashboard</a>.</p></div></main></body></html>`;
}

export function setupPage(o: { csrf: string; errors?: string[]; email?: string }): SafeHtml {
  return html`
<div class="card auth">
  <h1><span class="brand-mark" aria-hidden="true"></span>Create the first admin</h1>
  <p class="muted">The setup token was printed in the server log when it started. It is single-use.</p>
  ${errorList(o.errors)}
  <form method="post" action="${tp(`/setup`)}" class="stack">
    ${csrfField(o.csrf)}
    <label>Setup token <input type="password" name="token" required autocomplete="off"></label>
    <label>Email <input type="email" name="email" value="${o.email ?? ""}" required autocomplete="username"></label>
    <label>Password <input type="password" name="password" required minlength="10" autocomplete="new-password">
      <small class="muted">At least 10 characters.</small></label>
    <button type="submit" class="primary">Create admin</button>
  </form>
</div>`;
}

/** Setting a password from an invite or reset link. Without an email, the link is invalid. */
export function welcomePage(o: { csrf: string; token: string; purpose?: LinkPurpose; email?: string; errors?: string[] }): SafeHtml {
  if (!o.email) {
    return html`
<div class="card auth">
  <h1><span class="brand-mark" aria-hidden="true"></span>Link expired</h1>
  <p>This link has expired or was already used. Ask an admin for a new one.</p>
  <p><a href="${tp(`/login`)}">Go to sign in</a></p>
</div>`;
  }
  return html`
<div class="card auth">
  <h1><span class="brand-mark" aria-hidden="true"></span>${o.purpose === "reset" ? "Reset your password" : "Welcome"}</h1>
  <p class="muted">${o.purpose === "reset"
    ? "Choose a new password. This signs you out everywhere else and revokes your API tokens."
    : "Choose a password to finish setting up your account."}</p>
  ${errorList(o.errors)}
  <form method="post" action="${tp(`/welcome/${o.token}`)}" class="stack">
    ${csrfField(o.csrf)}
    <label>Email <input type="email" name="email" value="${o.email}" readonly autocomplete="username"></label>
    <label>New password <input type="password" name="password" required minlength="10" autocomplete="new-password" autofocus>
      <small class="muted">At least 10 characters.</small></label>
    <button type="submit" class="primary">Set password and sign in</button>
  </form>
</div>`;
}

/* ------------------------------------------------------------ projects -- */

type ProjectListItem = Project & { entryCount: number; publishedCount: number };

export function projectsPage(o: { projects: ProjectListItem[]; csrf: string; errors?: string[]; values?: { name?: string; slug?: string } }): SafeHtml {
  return html`
<div class="page-head"><h1>Projects</h1><a href="${tp(`/collections`)}" class="button">Collections</a></div>
<div class="grid-2">
  <section>
    ${o.projects.length === 0
      ? html`<div class="card empty first-run">
          <p><strong>No projects yet.</strong> A project is one changelog, usually one per app. To get it into your app:</p>
          <ol>
            <li>Create a project with the form here, and write its first update.</li>
            <li>Under its <strong>Allowed origins</strong>, add your app's address, such as <code>https://app.example.com</code>.</li>
            <li>Copy the snippet from its <strong>Embed</strong> tab into your app.</li>
          </ol>
        </div>`
      : html`<ul class="project-list">${o.projects.map((p) => html`
        <li class="card">
          <a href="${tp(`/projects/${p.id}`)}" class="project-link">
            <span class="swatch" data-color="${p.theme.accentColor}"></span>
            <strong>${p.name}</strong>
            <span class="muted mono">${p.slug}</span>
          </a>
          <span class="muted">${p.publishedCount} published · ${p.entryCount - p.publishedCount} drafts</span>
        </li>`)}</ul>`}
  </section>
  <section class="card">
    <h2>New project</h2>
    ${errorList(o.errors)}
    <form method="post" action="${tp(`/projects`)}" class="stack">
      ${csrfField(o.csrf)}
      <label>Name <input name="name" required maxlength="80" value="${o.values?.name ?? ""}"></label>
      <label>Slug <input name="slug" required maxlength="48" pattern="[a-z0-9][a-z0-9\\-]{1,47}" value="${o.values?.slug ?? ""}" data-slug-from="name">
        <small class="muted">Lowercase letters, digits and hyphens.</small></label>
      <button type="submit" class="primary">Create project</button>
    </form>
  </section>
</div>`;
}

function projectHead(p: Project, tab: "entries" | "settings" | "embed"): SafeHtml {
  const t = (id: typeof tab, label: string, href: string) =>
    html`<a href="${tp(href)}" class="${tab === id ? "active" : ""}" ${tab === id ? trustedHtml('aria-current="page"') : ""}>${label}</a>`;
  return html`
<div class="page-head">
  <div>
    <a href="${tp(`/projects`)}" class="muted small">← Projects</a>
    <h1>${p.name}</h1>
  </div>
</div>
<nav class="tabs">
  ${t("entries", "Changelog", `/projects/${p.id}`)}
  ${t("settings", "Settings & style", `/projects/${p.id}/settings`)}
  ${t("embed", "Embed", `/projects/${p.id}/embed`)}
</nav>`;
}

/** An update's audience in a few words, for the list. */
function audienceLine(json: string): string {
  const a = readAudience(json);
  const text = a === "invalid" ? "no one (unreadable rules)" : audienceSummary(a);
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

function statusBadge(e: Entry): SafeHtml {
  if (e.status === "draft") return html`<span class="badge draft">Draft</span>`;
  if ((e.published_at ?? 0) > Date.now()) return html`<span class="badge scheduled">Scheduled</span>`;
  if (e.expires_at !== null && e.expires_at <= Date.now()) return html`<span class="badge draft" title="Past its “stop showing after” date">Ended</span>`;
  return html`<span class="badge live">Live</span>`;
}

/** How far a project is from showing updates in an app. */
export interface SetupState { published: boolean; origins: boolean; seen: boolean; publicPage: boolean }

/** Set up: someone has seen an update, or updates are read on the public page. */
export const isSetUp = (s: SetupState): boolean => s.seen || (s.published && s.publicPage);

/** The way from a new project to updates in an app, until it's set up. */
function setupSteps(p: Project, s: SetupState): SafeHtml {
  if (isSetUp(s)) return html``;
  const base = `/projects/${p.id}`;
  const step = (done: boolean, body: SafeHtml) => html`<li class="${done ? "done" : ""}">${body}${done ? html` <span class="step-done">Done</span>` : ""}</li>`;
  return html`<section class="card first-run" aria-label="Getting started">
  <h2>Getting started</h2>
  <ol>
    ${step(s.published, s.published
      ? html`Publish your first update. <a href="${tp(`${base}/settings#preview`)}">See it in the live preview</a>`
      : html`<a href="${tp(`${base}/entries/new`)}">Publish your first update</a>, or <a href="${tp(`${base}/import`)}">import past ones</a>. Nobody sees them until the widget is in your app.`)}
    ${step(s.origins, html`<a href="${tp(`${base}/settings#allowed-origins`)}">Add your app's address</a> under Allowed origins, so the widget may load there.`)}
    ${step(false, html`<a href="${tp(`${base}/embed`)}">Copy the snippet</a> into your app. This list goes away once someone has seen an update.`)}
  </ol>
</section>`;
}

/** After "Published.", while the project isn't set up: the next step. */
export function publishedNext(p: Project, s: SetupState): SafeHtml | undefined {
  if (isSetUp(s)) return undefined;
  const base = `/projects/${p.id}`;
  return html`<a href="${tp(`${base}/settings#preview`)}">See it in the live preview</a>, or go on to the next step: <a href="${tp(s.origins ? `${base}/embed` : `${base}/settings#allowed-origins`)}">add it to your app</a>.`;
}

/** After saving the settings with an allowed origin, while the project isn't set up: the snippet. */
export function savedNext(p: Project, s: SetupState): SafeHtml | undefined {
  return isSetUp(s) || !s.origins ? undefined : html`Next: <a href="${tp(`/projects/${p.id}/embed`)}">copy the snippet into your app</a>.`;
}

export function entriesPage(o: { project: Project; entries: EntryWithStats[]; stats: { users: number; views: number }; setup: SetupState; csrf: string }): SafeHtml {
  const p = o.project;
  // Releases with drafts waiting, oldest first.
  const waiting = new Map<string, number>();
  for (const e of [...o.entries].reverse()) if (e.status === "draft" && e.release) waiting.set(e.release, (waiting.get(e.release) ?? 0) + 1);
  return html`
${projectHead(p, "entries")}
<div class="toolbar">
  <div class="stats">
    <div><strong>${o.entries.filter((e) => e.status === "published").length}</strong><span>published</span></div>
    <div><strong>${o.stats.users}</strong><span>users reached</span></div>
    <div><strong>${o.stats.views}</strong><span>views</span></div>
  </div>
  <div class="toolbar-actions">
    <a href="${tp(`/projects/${p.id}/import`)}" class="button">Import</a>
    ${o.entries.length ? html`<a href="${tp(`/projects/${p.id}/export`)}" class="button" download>Export all</a>` : ""}
    <a href="${tp(`/projects/${p.id}/entries/new`)}" class="button primary">New update</a>
  </div>
</div>
${setupSteps(p, o.setup)}
${waiting.size ? html`<section class="card stack releases" aria-label="Releases with drafts">
  <p class="muted small">Drafts waiting for their release. Publish them when the release is deployed; a deploy script can do it through the REST API.</p>
  <div class="row wrap">${[...waiting].map(([r, n]) => html`<form method="post" action="${tp(`/projects/${p.id}/releases/publish`)}"
    data-confirm="Publish the ${n === 1 ? "draft" : `${n} drafts`} of ${r}? ${n === 1 ? "It goes" : "They go"} live in users' widgets now.">
    ${csrfField(o.csrf)}<input type="hidden" name="release" value="${r}">
    <button type="submit" class="small">Publish <span class="mono">${r}</span> (${n} ${n === 1 ? "draft" : "drafts"})</button></form>`)}</div>
</section>` : ""}
${o.entries.length === 0
  ? "" // the steps above say what to do
  : html`<form method="post" action="${tp(`/projects/${p.id}/entries/bulk`)}" data-bulk>
  ${csrfField(o.csrf)}
  <div class="bulk-bar" role="group" aria-label="Selected updates">
    <span class="muted small" data-bulk-count aria-live="polite">Tick updates to act on several at once.</span>
    <button type="submit" name="action" value="publish" class="small" data-bulk-action>Publish</button>
    <button type="submit" name="action" value="draft" class="small" data-bulk-action
      data-bulk-confirm="Set {n} to draft? Published ones disappear from users' widgets.">Set to draft</button>
    <button type="submit" name="action" value="show-again" class="small" data-bulk-action
      data-bulk-confirm="Show {n} again? Live ones become unread for all users.">Show again</button>
    <button type="submit" name="action" value="quiet" class="small" data-bulk-action
      data-bulk-confirm="Stop {n} from showing as new? Users who haven't seen them won't be alerted; they stay in the list.">Don't show as new</button>
    <button type="submit" name="action" value="export" class="small" data-bulk-action>Export</button>
    <button type="submit" name="action" value="delete" class="small danger" data-bulk-action
      data-bulk-confirm="Delete {n} permanently? Seen statistics for them will be lost.">Delete</button>
  </div>
  <table class="table">
  <thead><tr>
    <th class="check"><input type="checkbox" data-bulk-all aria-label="Select all updates"></th>
    <th>Update</th><th>Status</th><th>Date</th><th class="num">Seen</th><th class="num">Opened</th><th class="num" title="Clicks on the update's button">Clicked</th>
  </tr></thead>
  <tbody>${o.entries.map((e) => html`
    <tr>
      <td class="check"><input type="checkbox" name="ids" value="${e.id}" data-bulk-item aria-label="Select ${e.title}"></td>
      <td><a href="${tp(`/projects/${p.id}/entries/${e.id}`)}"><strong>${e.title}</strong></a>
        <span class="cat cat-${e.category}">${p.labels[`cat_${e.category}` as keyof Labels]}</span>
        <div class="muted small clamp">${e.summary}</div>${missingTranslations(p, e)}${origin(e)}</td>
      <td>${statusBadge(e)}${e.audience ? html`<div class="muted small audience-note" title="Only users who match: ${audienceLine(e.audience)}">for: ${audienceLine(e.audience)}</div>` : ""}${e.pinned ? html`<div class="muted small">pinned</div>` : ""}${e.quiet ? html`<div class="muted small" title="Never shown as new: listed as already seen">not shown as new</div>` : ""}</td>
      <td>${isoTime(e.published_at)}${e.shown_again_at ? html`<div class="muted small">shown again ${isoTime(e.shown_again_at)}</div>` : ""}${e.expires_at ? html`<div class="muted small">until ${isoTime(e.expires_at)}</div>` : ""}</td>
      <td class="num">${e.seen_count}</td>
      <td class="num">${e.opened_count}</td>
      <td class="num">${e.cta_url ? e.clicked_count : html`<span class="muted">–</span>`}</td>
    </tr>`)}
  </tbody>
  </table>
</form>`}`;
}

export function importPage(o: { project: Project; csrf: string; feed?: { url: string; quiet: boolean }; errors?: FormError[] }): SafeHtml {
  const p = o.project;
  return html`
${projectHead(p, "entries")}
<form method="post" action="${tp(`/projects/${p.id}/import/feed`)}" class="card stack import-form">
  ${csrfField(o.csrf)}
  <h2>From another changelog</h2>
  <p class="muted small">Moving from Headway, WordPress, GitHub releases or another tool? Give the address of your changelog or its RSS or Atom feed. Its posts become drafts here, with their text, links and dates. A feed often holds only the latest posts.</p>
  <label>Changelog or feed address <input name="url" ${fieldAttrs(o.errors, "feed-url")} required maxlength="2000" inputmode="url" autocomplete="off" spellcheck="false" class="mono" placeholder="https://headwayapp.co/your-changelog" value="${o.feed?.url ?? ""}">${fieldError(o.errors, "feed-url")}</label>
  <label class="check"><input type="checkbox" name="quiet" value="1" ${o.feed?.quiet ?? true ? trustedHtml("checked") : ""}>
    <span>Don't show them as new <small class="muted">Recommended for past posts: once published they're listed at their dates, but don't count as unread, pop up or notify your webhooks.</small></span></label>
  <p class="muted small">Posts already imported are skipped. Images keep loading from where they are now, so replace any you need before you close the old account.</p>
  <div class="row-actions start">
    <button type="submit" class="primary">Import as drafts</button>
    <a href="${tp(`/projects/${p.id}`)}" class="button">Cancel</a>
  </div>
</form>
<form method="post" action="${tp(`/projects/${p.id}/import`)}" class="card stack import-form" data-import
  data-back="${tp(`/projects/${p.id}`)}">
  ${csrfField(o.csrf)}
  <h2>From a Changelog Alert export</h2>
  <p class="muted small">Choose a file made with <strong>Export</strong> on a Changelog page: from this project, another project, or another Changelog Alert server. It holds each update's text, category, status and date; read statistics aren't exported or imported.</p>
  <label>Export file <input type="file" accept=".json,application/json" required data-import-file></label>
  <p class="muted small" data-import-summary aria-live="polite"></p>
  <label class="check"><input type="checkbox" name="as_drafts" value="1" checked>
    <span>Import as drafts <small class="muted">Recommended. Otherwise the file's published updates go live at once, and every user sees them as new. You can publish drafts later, several at once.</small></span></label>
  <label class="check"><input type="checkbox" name="skip_duplicates" value="1" checked>
    <span>Skip updates already here <small class="muted">Those with the same title and date as one in this project.</small></span></label>
  <div class="errors" data-import-errors hidden></div>
  <div class="row-actions start">
    <button type="submit" class="primary" data-import-submit disabled>Import</button>
    <a href="${tp(`/projects/${p.id}`)}" class="button">Cancel</a>
  </div>
  <noscript><p class="errors">Importing needs JavaScript.</p></noscript>
</form>`;
}

export interface EntryFormValues {
  title: string; summary: string; body_md: string; category: string;
  published_at: number | null; status: "draft" | "published";
  /** Never shown as new. */
  quiet: boolean;
  pinned: boolean; expires_at: number | null; cta_label: string; cta_url: string;
  /** The audience rules as the editor writes them, one per line; empty: everyone. */
  audience_text: string; audience_match: "all" | "any";
  /** Per other language of the project; missing: not translated. */
  translations: Record<string, TranslationFields>;
  /** The release it ships in, and where it came from (a pull request's URL, say); empty: none. */
  release: string; external_ref: string;
}

/** Release and reference under an update in the list. */
function origin(e: Pick<Entry, "release" | "external_ref">): SafeHtml | string {
  if (!e.release && !e.external_ref) return "";
  const ref = e.external_ref;
  return html`<div class="muted small">${e.release ? html`release <span class="mono">${e.release}</span>` : ""}${e.release && ref ? " · " : ""}${ref
    ? /^https:\/\//.test(ref) ? html`<a href="${ref}" rel="noopener noreferrer" target="_blank" class="mono">${shortRef(ref)}</a>` : html`<span class="mono">${ref}</span>`
    : ""}</div>`;
}

/** "gcleaves/app#123" for a GitHub pull request or issue; other references as they are, cut short. */
function shortRef(ref: string): string {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)/.exec(ref);
  return m ? `${m[1]}#${m[2]}` : ref.length > 60 ? `${ref.slice(0, 57)}…` : ref;
}

/** "Not in: fr, de" under an update the project's other languages lack. */
function missingTranslations(p: Project, e: EntryWithStats): SafeHtml | string {
  if (!p.languages.length) return "";
  const have = e.translated ? e.translated.split(",") : [];
  const missing = p.languages.filter((l) => !have.includes(l));
  return missing.length ? html`<div class="muted small" title="${missing.map(languageName).join(", ")}: shown in ${languageName(p.language)}">not in: ${missing.join(", ")}</div>` : "";
}

/** The translations part of the update form: one block per other language. */
function translationFields(p: Project, v: EntryFormValues): SafeHtml {
  if (!p.languages.length) {
    return html`<p class="muted small">Written in ${languageName(p.language)}. To translate updates, add languages in <a href="${tp(`/projects/${p.id}/settings#languages`)}">Settings</a>.</p>`;
  }
  return html`<fieldset class="stack translations" id="translations">
    <legend>Translations <small class="muted">The fields above are in ${languageName(p.language)}. Users whose language has a translation see it; others see the update as written. An empty summary or description shows the original's.</small></legend>
    ${p.languages.map((l) => {
      const t = v.translations[l] ?? { title: "", summary: "", body_md: "", cta_label: "" };
      const done = !!t.title;
      // Closed unless it was typed but can't be saved yet (no title): the error list names it.
      const half = !done && !!(t.summary || t.body_md.trim() || t.cta_label);
      const learnMore = builtinLabels(l)?.learnMore ?? p.labelTranslations[l]?.learnMore ?? p.labels.learnMore;
      return html`<details class="translation" ${half ? trustedHtml("open") : ""}>
      <summary><strong>${languageName(l)}</strong> <span class="muted small">${done ? "translated" : "not translated"}</span></summary>
      <div class="stack" lang="${l}">
        <label>Title <input name="tr.${l}.title" maxlength="140" value="${t.title}" autocomplete="off"></label>
        <label>Summary <textarea name="tr.${l}.summary" maxlength="280" rows="2">${t.summary}</textarea></label>
        <div class="md-editor">
          <div class="md-tabs" role="tablist">
            <button type="button" role="tab" aria-selected="true" data-md-tab="write">Write</button>
            <button type="button" role="tab" aria-selected="false" data-md-tab="preview">Preview</button>
            <span class="muted small">Description, in Markdown.</span>
          </div>
          <textarea name="tr.${l}.body_md" rows="8" maxlength="50000" class="mono" data-md-source>${t.body_md}</textarea>
          <div class="md-preview entry-body" data-md-preview hidden></div>
        </div>
        <label>Button text <input name="tr.${l}.cta_label" maxlength="40" value="${t.cta_label}" placeholder="${learnMore}" autocomplete="off"></label>
      </div>
    </details>`;
    })}
  </fieldset>`;
}

export function entryFormPage(o: { project: Project; entry?: Entry; values: EntryFormValues; errors?: string[]; csrf: string }): SafeHtml {
  const p = o.project;
  const v = o.values;
  const action = o.entry ? `/projects/${p.id}/entries/${o.entry.id}` : `/projects/${p.id}/entries`;
  return html`
${projectHead(p, "entries")}
<div class="page-head sub">
  <h2>${o.entry ? "Edit update" : "New update"} ${o.entry ? statusBadge(o.entry) : ""}</h2>
</div>
${errorList(o.errors)}
<form method="post" action="${tp(action)}" class="entry-form" id="entry-form">
  ${csrfField(o.csrf)}
  <div class="grid-main">
    <div class="stack">
      <label>Title <input name="title" required maxlength="140" value="${v.title}" autocomplete="off"></label>
      <label>Summary <small class="muted">Shown in the alert. Plain text, up to 280 characters.</small>
        <textarea name="summary" maxlength="280" rows="2" data-counter>${v.summary}</textarea></label>
      <div class="md-editor">
        <div class="md-tabs" role="tablist">
          <button type="button" role="tab" aria-selected="true" data-md-tab="write">Write</button>
          <button type="button" role="tab" aria-selected="false" data-md-tab="preview">Preview</button>
          <span class="muted small">Markdown. Raw HTML is shown as text.</span>
        </div>
        <textarea name="body_md" rows="16" maxlength="50000" class="mono" data-md-source
          placeholder="The full description users see when they expand the update.">${v.body_md}</textarea>
        <div class="md-preview entry-body" data-md-preview hidden></div>
      </div>
      <fieldset class="stack cta-fields">
        <legend>Button <small class="muted">Optional. Shown with the update, to take people to the feature. Clicks are counted.</small></legend>
        <div class="row wrap">
          <label>Text <input name="cta_label" maxlength="40" value="${v.cta_label}" placeholder="${p.labels.learnMore}" autocomplete="off"></label>
          <label class="grow">Link <input name="cta_url" maxlength="2000" value="${v.cta_url}" placeholder="https://… or /settings in your app" autocomplete="off" class="mono"></label>
        </div>
      </fieldset>
      <fieldset class="stack audience-fields" id="audience">
        <legend>Audience <small class="muted">Optional. Only users whose attributes match see this update. Empty: everyone.</small></legend>
        <label>Show to users who match
          <select name="audience_match">
            <option value="all" ${v.audience_match === "all" ? trustedHtml("selected") : ""}>all of these rules</option>
            <option value="any" ${v.audience_match === "any" ? trustedHtml("selected") : ""}>any of these rules</option>
          </select></label>
        <textarea name="audience" rows="3" maxlength="5000" class="mono" aria-label="Audience rules, one per line"
          placeholder="plan is pro&#10;role one of admin, owner">${v.audience_text}</textarea>
        <small class="muted">One rule per line: <code>plan is pro</code>, <code>plan is not free</code>, <code>role one of admin, owner</code>,
          <code>email contains @acme.com</code>, <code>seats &gt;= 10</code>, <code>signed_up_at &lt; 2026-01-01</code>, <code>beta exists</code>, <code>beta missing</code>.
          Your app sends these attributes with each user (see <a href="${tp(`/projects/${p.id}/embed#attributes`)}">Embed</a>); text compares without case.
          A user who doesn't send an attribute only matches <code>missing</code>.
          Updates with an audience never appear on the public page, in RSS or in notifications.</small>
        ${p.requireIdentity ? "" : html`<p class="note small">This project doesn't require identity verification, so users could change the attributes their browser sends and see updates meant for others. Use an audience for relevance, not secrecy, or turn on <a href="${tp(`/projects/${p.id}/settings#security`)}">Require identity verification</a>: your server then signs the attributes.</p>`}
      </fieldset>
      ${translationFields(p, v)}
    </div>
    <aside class="stack card">
      <label>Category
        <select name="category">${CATEGORIES.map((c) => html`<option value="${c}" ${v.category === c ? trustedHtml("selected") : ""}>${p.labels[`cat_${c}` as keyof Labels]}</option>`)}</select>
      </label>
      <label>Publish date <small class="muted">Leave empty to publish now. A future date schedules it; a past one backdates it.</small>
        <input type="datetime-local" data-local-datetime="published_at" value="">
        <input type="hidden" name="published_at" value="${v.published_at ? new Date(v.published_at).toISOString() : ""}">
      </label>
      <label>Stop showing after <small class="muted">Optional. For time-limited news (maintenance, events): it leaves the widget, public page and RSS then.</small>
        <input type="datetime-local" data-local-datetime="expires_at" value="">
        <input type="hidden" name="expires_at" value="${v.expires_at ? new Date(v.expires_at).toISOString() : ""}">
      </label>
      <label>Release <small class="muted">Optional, e.g. v2.4.0. Its drafts can be published together when it's deployed.</small>
        <input name="release" maxlength="60" value="${v.release}" pattern="[A-Za-z0-9][A-Za-z0-9._+\-]*" autocomplete="off" class="mono"></label>
      <label>Reference <small class="muted">Optional: where it came from, such as the pull request's URL. Only one update per project can use it, so automated tools don't create the same update twice.</small>
        <input name="external_ref" maxlength="500" value="${v.external_ref}" autocomplete="off" class="mono"></label>
      <label class="check"><input type="checkbox" name="pinned" value="1" ${v.pinned ? trustedHtml("checked") : ""}>
        <span>Pin to top <small class="muted">Listed first, before newer updates.</small></span></label>
      <label class="check"><input type="checkbox" name="quiet" value="1" ${v.quiet ? trustedHtml("checked") : ""}>
        <span>Don't show as new <small class="muted">For past improvements: it's listed at its date, but never counts as unread or pops up in the toast or banner. Untick it later to announce it to everyone who hasn't seen it.</small></span></label>
      <div class="actions-col">
        <button type="submit" name="action" value="publish" class="primary">${v.status === "published" ? "Update & keep live" : "Publish"}</button>
        <button type="submit" name="action" value="draft">${v.status === "published" ? "Unpublish to draft" : "Save draft"}</button>
      </div>
    </aside>
  </div>
</form>
${o.entry && o.entry.status === "published" && (o.entry.published_at ?? 0) <= Date.now()
  ? o.entry.quiet
    ? html`<section class="card stack show-again">
    <h3>Announce</h3>
    <p class="muted small">This update isn't shown as new. Announcing it makes it unread for everyone, including people who already saw it, so it's new in their widgets: the banner, toast and unread counts.</p>
    <form method="post" action="${tp(`/projects/${p.id}/entries/${o.entry.id}/show-again`)}" data-confirm="Announce this update to everyone? It becomes unread for all users.">
      ${csrfField(o.csrf)}<button type="submit">Announce now</button></form>
  </section>`
    : html`<section class="card stack show-again">
    <h3>Show again</h3>
    <p class="muted small">Makes this update unread for everyone, including people who already saw it, so it's new again in their widgets: the banner, toast and unread counts. Seen and opened counts are kept.${o.entry.shown_again_at ? html` Last shown again ${isoTime(o.entry.shown_again_at)}.` : ""}</p>
    <form method="post" action="${tp(`/projects/${p.id}/entries/${o.entry.id}/show-again`)}" data-confirm="Show this update to everyone again? It becomes unread for all users.">
      ${csrfField(o.csrf)}<button type="submit">Show again</button></form>
  </section>`
  : ""}
${o.entry
  ? html`<form method="post" action="${tp(`/projects/${p.id}/entries/${o.entry.id}/delete`)}" class="danger-zone" data-confirm="Delete this update permanently? Seen statistics for it will be lost.">
    ${csrfField(o.csrf)}<button type="submit" class="danger">Delete update</button></form>`
  : ""}`;
}

/* ------------------------------------------------------------ settings -- */

export interface SettingsValues {
  name: string; slug: string; requireIdentity: boolean; allowedOrigins: string;
  theme: Theme; labels: Labels; customCss: string;
  publicPage: boolean; webhooks: string;
  /** The project's language, and its other languages as typed (comma-separated). */
  language: string; languages: string;
  /** Texts changed per other language. */
  labelTranslations: Record<string, Partial<Labels>>;
}

const LABEL_FIELDS: [keyof Labels, string][] = [
  ["title", "Panel title"], ["launcher", "Launcher button"], ["markAllRead", "Mark all read"],
  ["readMore", "Read more"], ["showLess", "Show less"], ["empty", "Empty state"],
  ["newBadge", "Unread badge"], ["view", "View (toast/banner)"], ["dismiss", "Dismiss"],
  ["previous", "Previous (banner)"], ["next", "Next (banner)"], ["allUpdates", "All updates (banner)"],
  ["cat_new", "Category: new"], ["cat_improvement", "Category: improvement"],
  ["cat_fix", "Category: fix"], ["cat_announcement", "Category: announcement"],
  ["learnMore", "Button (default text)"], ["pinned", "Pinned marker"],
];

const CATEGORY_STYLE_LABELS: Record<Theme["categoryStyle"], string> = {
  soft: "Soft (tinted)", solid: "Solid", outline: "Outline", text: "Coloured text only",
};
const CATEGORY_SHAPE_LABELS: Record<Theme["categoryShape"], string> = { round: "Round", rounded: "Rounded corners", square: "Square" };
const CATEGORY_CASE_LABELS: Record<Theme["categoryCase"], string> = { upper: "CAPITALS", "as-written": "As written" };
const UNREAD_STYLE_LABELS: Record<Theme["unreadStyle"], string> = { count: "Number", dot: "Dot" };
const UNREAD_SIZE_LABELS: Record<Theme["unreadSize"], string> = { small: "Small", medium: "Medium", large: "Large" };
const UNREAD_RING_LABELS: Record<Theme["unreadRing"], string> = { show: "Shown", hide: "None" };
const UNREAD_CORNER_LABELS: Record<Theme["unreadCorner"], string> = { "top-right": "Top right", "top-left": "Top left", "bottom-right": "Bottom right", "bottom-left": "Bottom left" };

export function settingsPage(o: { project: Project; values: SettingsValues; errors?: FormError[]; csrf: string; publicBase: string }): SafeHtml {
  const p = o.project;
  const v = o.values;
  const color = (name: keyof Theme, label: string) =>
    html`<label class="color">${label}<input type="color" name="theme.${name}" value="${String(v.theme[name])}"></label>`;
  /** A colour that can follow another (FOLLOWING_COLORS): empty while the box is ticked, its picker showing the other colour. */
  const followingColor = (name: keyof typeof FOLLOWING_COLORS, label: string, boxLabel: string) => html`<div class="color-group">
        <label class="color">${label}<input type="color" name="theme.${name}" value="${v.theme[name] || v.theme[FOLLOWING_COLORS[name]]}" data-follow-color="${name}" data-follow-from="theme.${FOLLOWING_COLORS[name]}"></label>
        <label class="check small"><input type="checkbox" name="follow" value="${name}" ${v.theme[name] ? "" : trustedHtml("checked")} data-follow-box="${name}"><span>${boxLabel}</span></label>
      </div>`;
  const offset = (name: "unreadOffsetX" | "unreadOffsetY", label: string) =>
    html`<label>${label} <input type="number" name="theme.${name}" min="-24" max="24" value="${v.theme[name]}"></label>`;
  const choice = <K extends "categoryStyle" | "categoryShape" | "categoryCase" | "unreadStyle" | "unreadSize" | "unreadRing" | "unreadCorner">(name: K, label: string, options: Record<Theme[K], string>) =>
    html`<label>${label} <select name="theme.${name}">${Object.entries(options).map(([value, text]) =>
      html`<option value="${value}" ${v.theme[name] === value ? trustedHtml("selected") : ""}>${text as string}</option>`)}</select></label>`;
  return html`
${projectHead(p, "settings")}
${errorList(o.errors)}
<div class="settings-layout">
<form method="post" action="${tp(`/projects/${p.id}/settings`)}" class="stack" id="settings-form">
  ${csrfField(o.csrf)}
  <section class="card stack">
    <h2>General</h2>
    <div class="row">
      <label>Name <input name="name" ${fieldAttrs(o.errors, "project-name")} required maxlength="80" value="${v.name}">${fieldError(o.errors, "project-name")}</label>
      <label>Slug <input name="slug" ${fieldAttrs(o.errors, "project-slug")} required maxlength="48" pattern="[a-z0-9][a-z0-9\\-]{1,47}" value="${v.slug}">${fieldError(o.errors, "project-slug")}</label>
    </div>
  </section>

  <section class="card stack" id="languages">
    <h2>Languages</h2>
    <p class="muted small">Write updates in the project's language. Add other languages to translate each update and the widget's texts. The widget shows the language that best matches the one your app asks for (see Embed), the page's language or the browser's; updates with no translation in it show as written.</p>
    <div class="row wrap">
      <label>Written in <input name="language" required maxlength="35" value="${v.language}" class="mono" list="cla-languages" autocomplete="off"></label>
      <div class="grow lang-field" data-lang-picker>
        <label for="cla-other-languages">Other languages</label>
        <input ${fieldAttrs(o.errors, "cla-other-languages")} name="languages" maxlength="400" value="${v.languages}" class="mono" list="cla-languages" placeholder="es, fr, pt-BR" autocomplete="off">
      </div>
    </div>
    ${fieldError(o.errors, "cla-other-languages")}
    <small class="muted">Pick a language or type its tag, such as <code>es</code>, <code>fr</code> or <code>pt-BR</code>. The widget's texts come translated in ${Object.keys(BUILTIN_LABELS).map(languageName).map((n) => n.replace(/ \(.*\)$/, "")).join(", ")}; for other languages, fill them in under Text after saving.</small>
    <datalist id="cla-languages">${Object.keys(BUILTIN_LABELS).map((l) => html`<option value="${l}">${languageName(l)}</option>`)}</datalist>
  </section>

  <section class="card stack" id="public-page">
    <h2>Public page</h2>
    <label class="check"><input type="checkbox" name="publicPage" value="1" ${v.publicPage ? trustedHtml("checked") : ""}>
      <span>Publish a public changelog page and RSS feed <small class="muted">Anyone with the link can read this project's live updates, with a page per update to share. Drafts, scheduled and ended updates, and those with an audience, stay private. Search engines may list it.</small></span></label>
    ${p.publicPage ? html`<div class="kv"><span>Page</span><a href="${o.publicBase}/${p.slug}" class="mono" target="_blank" rel="noopener">${o.publicBase}/${p.slug}</a></div>
    <div class="kv"><span>RSS</span><a href="${o.publicBase}/${p.slug}/rss.xml" class="mono" target="_blank" rel="noopener">${o.publicBase}/${p.slug}/rss.xml</a></div>` : ""}
  </section>

  <section class="card stack" id="notifications">
    <h2>Notifications</h2>
    <label>Webhook URLs <small class="muted">One per line, up to 5. When an update goes live (published now, or at its scheduled time), each gets a message: Slack, Microsoft Teams (a Workflows webhook) and Discord URLs get one in their own format; any other https URL gets signed JSON. Updates marked “Don't show as new”, ones with an audience, imported ones and ones from before this was set up aren't sent.</small>
      <textarea name="webhooks" ${fieldAttrs(o.errors, "webhook-urls")} rows="3" class="mono" spellcheck="false" placeholder="https://hooks.slack.com/services/…">${v.webhooks}</textarea>${fieldError(o.errors, "webhook-urls")}</label>
    ${p.webhookStatus ? html`<div class="muted small">Last delivery ${isoTime(p.webhookStatus.at)}${p.webhookStatus.entryId ? "" : " (test)"}:
      <ul class="webhook-status">${p.webhookStatus.results.map((r) => html`<li class="${r.ok ? "ok" : "failed"}">${r.host}: ${r.ok ? "delivered" : "failed"} (${r.detail})</li>`)}</ul></div>` : ""}
  </section>

  <section class="card stack" id="security">
    <h2>Security</h2>
    <label>Allowed origins <small class="muted">One per line, e.g. <code>https://app.example.com</code> or <code>https://*.example.com</code>. Browsers on other sites are refused.</small>
      <textarea name="allowedOrigins" ${fieldAttrs(o.errors, "allowed-origins")} rows="3" class="mono" spellcheck="false" placeholder="https://app.example.com">${v.allowedOrigins}</textarea>${fieldError(o.errors, "allowed-origins")}</label>
    <label class="check"><input type="checkbox" name="requireIdentity" value="1" ${v.requireIdentity ? trustedHtml("checked") : ""}>
      <span>Require identity verification <small class="muted">Only signed-in users with a server-generated user hash can load the widget, and nobody can read or change another user's seen state. User attributes must be signed too, so nobody can edit their way into an update's audience. Recommended for apps with logins. See the Embed tab.</small></span></label>
  </section>

  <section class="card stack">
    <h2>Theme</h2>
    <div class="row wrap">
      ${color("accentColor", "Accent")}
      ${color("backgroundColor", "Background")}
      ${color("textColor", "Text")}
      ${color("darkBackgroundColor", "Dark background")}
      ${color("darkTextColor", "Dark text")}
    </div>
    <div class="row wrap">
      <label>Colour scheme <select name="theme.colorScheme">${SCHEMES.map((s) => html`<option value="${s}" ${v.theme.colorScheme === s ? trustedHtml("selected") : ""}>${s}</option>`)}</select></label>
      <label>Position <select name="theme.position">${POSITIONS.map((s) => html`<option value="${s}" ${v.theme.position === s ? trustedHtml("selected") : ""}>${s}</option>`)}</select></label>
      <label>Corner radius <input type="number" name="theme.borderRadius" min="0" max="24" value="${v.theme.borderRadius}"></label>
      <label>z-index <input type="number" name="theme.zIndex" min="1" max="2147483647" value="${v.theme.zIndex}"></label>
    </div>
    <label>Font family <input name="theme.fontFamily" maxlength="200" value="${v.theme.fontFamily}" class="mono"></label>
    <h3>Unread indicator</h3>
    <p class="muted small">The number or dot on the launcher, and on the badge over your own element. Ring, corner and nudge apply to the badge only.</p>
    <div class="row wrap top">
      ${choice("unreadStyle", "Show", UNREAD_STYLE_LABELS)}
      ${choice("unreadSize", "Size", UNREAD_SIZE_LABELS)}
      ${followingColor("unreadColor", "Colour", "Default")}
      ${choice("unreadRing", "Ring", UNREAD_RING_LABELS)}
      ${followingColor("unreadRingColor", "Ring colour", "Same as background")}
    </div>
    <div class="row wrap">
      ${choice("unreadCorner", "Badge corner", UNREAD_CORNER_LABELS)}
      ${offset("unreadOffsetX", "Nudge right (px)")}
      ${offset("unreadOffsetY", "Nudge down (px)")}
    </div>
    <h3>Category pills</h3>
    <div class="row wrap top">
      ${followingColor("catNewColor", "New", "Same as accent")}
      ${color("catImprovementColor", "Improved")}
      ${color("catFixColor", "Fixed")}
      ${color("catAnnouncementColor", "Announcement")}
    </div>
    <div class="row wrap">
      ${choice("categoryStyle", "Style", CATEGORY_STYLE_LABELS)}
      ${choice("categoryShape", "Shape", CATEGORY_SHAPE_LABELS)}
      ${choice("categoryCase", "Text", CATEGORY_CASE_LABELS)}
    </div>
  </section>

  <section class="card stack">
    <h2>Custom CSS</h2>
    <p class="muted small">Applied inside the widget's shadow root, so it can't leak into or be affected by your app's styles. Target the <code>.cla-*</code> classes, or override variables on <code>.cla-root</code> (e.g. <code>.cla-root { --cla-accent: #e11d48 }</code>). <code>url()</code>, <code>@import</code> and <code>@font-face</code> are refused so a stylesheet can't load third-party resources.</p>
    <textarea name="customCss" ${fieldAttrs(o.errors, "custom-css")} aria-label="Custom CSS" rows="12" class="mono" spellcheck="false" data-css-editor
      placeholder=".cla-panel { box-shadow: none; border: 2px solid var(--cla-accent); }">${v.customCss}</textarea>
    ${fieldError(o.errors, "custom-css")}
    <div class="errors" data-css-errors hidden></div>
  </section>

  <section class="card stack" id="text">
    <h2>Text</h2>
    ${p.languages.length ? html`<h3>${languageName(p.language)}</h3>` : ""}
    <div class="row wrap labels">
      ${LABEL_FIELDS.map(([k, label]) => html`<label>${label}<input name="labels.${k}" maxlength="60" value="${v.labels[k]}"></label>`)}
    </div>
    ${p.languages.map((l) => {
      const builtIn = builtinLabels(l);
      const changed = v.labelTranslations[l] ?? {};
      return html`<details class="label-language" ${builtIn ? "" : trustedHtml("open")}>
      <summary><strong>${languageName(l)}</strong> <span class="muted small">${builtIn
        ? `built in${Object.keys(changed).length ? `, ${Object.keys(changed).length} changed` : ""}`
        : "no built-in texts: fill these in, or the widget shows the ones above"}</span></summary>
      <p class="muted small">Leave a text empty to use the one shown in grey.</p>
      <div class="row wrap labels" lang="${l}">
        ${LABEL_FIELDS.map(([k, label]) => html`<label>${label}<input name="labelsFor.${l}.${k}" maxlength="60" value="${changed[k] ?? ""}" placeholder="${(builtIn ?? v.labels)[k]}"></label>`)}
      </div>
    </details>`;
    })}
  </section>

  <div class="sticky-actions"><button type="submit" class="primary">Save settings</button></div>
</form>

<aside class="preview-pane" id="preview">
  <div class="card stack">
    <div class="preview-head"><h2>Live preview</h2>
      <select data-preview-variant aria-label="Preview variant">
        <option value="inline">Inline feed</option>
        <option value="launcher">Launcher</option>
        <option value="toast">Toast</option>
        <option value="banner">Banner</option>
        <option value="badge">Badge</option>
      </select>
      ${p.languages.length ? html`<select data-preview-locale aria-label="Preview language">${[p.language, ...p.languages].map((l) => html`<option value="${l}">${languageName(l)}</option>`)}</select>` : ""}
    </div>
    <p class="muted small">Uses this project's published updates. Edits apply before you save. Nothing is recorded as seen.</p>
    <div class="preview-stage" data-preview-stage data-project-key="${p.publicKey}" data-project-id="${p.id}">
      <button type="button" class="preview-trigger" id="cla-preview-trigger" hidden>What's new</button>
      <div data-preview-target></div>
    </div>
  </div>
</aside>
</div>

<section class="card stack keys">
  <h2>Keys</h2>
  <div class="kv"><span>Public key</span><code class="mono">${p.publicKey}</code></div>
  <div class="kv"><span>Identity secret</span>
    <code class="mono secret" data-secret="${p.identitySecret}">••••••••••••••••••••</code>
    <button type="button" data-reveal>Reveal</button><button type="button" data-copy-secret>Copy</button>
  </div>
  <p class="muted small">The identity secret signs user ids on <em>your</em> server. Never put it in browser code.</p>
  <div class="row">
    <form method="post" action="${tp(`/projects/${p.id}/rotate-secret`)}" data-confirm="Rotate the identity secret? Existing user hashes stop working until your servers use the new secret.">
      ${csrfField(o.csrf)}<button type="submit">Rotate identity secret</button></form>
    <form method="post" action="${tp(`/projects/${p.id}/rotate-key`)}" data-confirm="Rotate the public key? Every embed snippet must be updated.">
      ${csrfField(o.csrf)}<button type="submit">Rotate public key</button></form>
  </div>
</section>

${p.webhooks.length ? html`<section class="card stack keys">
  <h2>Webhooks</h2>
  <div class="kv"><span>Signing secret</span>
    <code class="mono secret" data-secret="${p.webhookSecret ?? ""}">••••••••••••••••••••</code>
    <button type="button" data-reveal>Reveal</button><button type="button" data-copy-secret>Copy</button>
  </div>
  <p class="muted small">JSON notifications carry <code>X-Changelog-Signature: t=…,v1=…</code>: the hex HMAC-SHA256 of <code>t</code>, a dot and the raw body, with this secret. Slack, Teams and Discord messages aren't signed; their URLs are the secret, so keep them private.</p>
  <div class="row">
    <form method="post" action="${tp(`/projects/${p.id}/webhooks/test`)}">${csrfField(o.csrf)}<button type="submit">Send a test message</button></form>
    <form method="post" action="${tp(`/projects/${p.id}/rotate-webhook-secret`)}" data-confirm="Rotate the webhook signing secret? Receivers that check signatures must switch to the new one.">
      ${csrfField(o.csrf)}<button type="submit">Rotate signing secret</button></form>
  </div>
</section>` : ""}

<form method="post" action="${tp(`/projects/${p.id}/delete`)}" class="danger-zone row" data-confirm="Delete this project, all of its updates and all read-state? This cannot be undone.">
  ${csrfField(o.csrf)}
  <label>Type <code>${p.slug}</code> to delete this project <input name="confirm" required pattern="${p.slug}" autocomplete="off"></label>
  <button type="submit" class="danger">Delete project</button>
</form>`;
}

/* --------------------------------------------------------------- embed -- */

export function embedPage(o: { project: Project; publicUrl: string; guides?: GuideLink[] }): SafeHtml {
  const p = o.project;
  return html`${projectHead(p, "embed")}${embedSnippets({
    key: p.publicKey, allowedOrigins: p.allowedOrigins, settingsHref: `/projects/${p.id}/settings#allowed-origins`, publicUrl: o.publicUrl, kind: "project",
    requireIdentity: p.requireIdentity, guides: o.guides,
  })}`;
}

/** Embed instructions for a project's key or a collection's: the same widget, the same options. */
export function embedSnippets(o: {
  key: string; allowedOrigins: string[]; requireIdentity: boolean; settingsHref: string; publicUrl: string; kind: "project" | "collection";
  /** What the assistant prompt says to read; this repository's guides by default. */
  guides?: GuideLink[];
}): SafeHtml {
  const p = { publicKey: o.key, allowedOrigins: o.allowedOrigins };
  const src = `${o.publicUrl}/widget.js`;
  const tag = (attrs: string) => `<script src="${src}" data-project="${p.publicKey}" ${attrs} defer></script>`;
  const snippets: { id: string; title: string; desc: string; code: string }[] = [
    {
      id: "launcher", title: "Floating launcher",
      desc: "A button in the corner with an unread count. Opens a side panel.",
      code: tag(`data-variant="launcher"`),
    },
    {
      id: "badge", title: "Badge on your own button",
      desc: "Adds an unread marker to an element you already have and opens a popover under it: the number of unread updates, or a plain dot (Settings & style → Unread indicator). The element also gets data-cla-unread=\"N\" while there are unread updates, to style yourself.",
      code: `<button id="whats-new">What's new</button>\n${tag(`data-variant="badge" data-target="#whats-new"`)}`,
    },
    {
      id: "toast", title: "Toast",
      desc: "Pops up the newest unseen update in a corner. It expands in place; dismissing marks it seen and shows the next one, and \"+N\" opens the full list. Optional data-target: your own element that opens the full list at any time (see below).",
      code: `${tag(`data-variant="toast"`)}\n<!-- Optional: add data-target="#whats-new" to open the full list from your own element -->`,
    },
    {
      id: "banner", title: "Banner",
      desc: "A slim bar across the top for the newest unseen update, with a \"+N\" count of the others. View opens a modal that pages through them (the arrows, or ← and →); All updates opens the full list. The bar goes away once everything is seen, so data-target points at your own element that opens the full list at any time (see below).",
      code: `<button id="whats-new">What's new</button>\n${tag(`data-variant="banner" data-target="#whats-new"`)}`,
    },
    {
      id: "inline", title: "Inline feed",
      desc: "Renders the full changelog into a container, e.g. on a /changelog page.",
      code: `<div id="changelog"></div>\n${tag(`data-variant="inline" data-target="#changelog"`)}`,
    },
    {
      id: "own-trigger", title: "Your own \"What's new\" link",
      desc: "For badge, banner and toast. Clicking the data-target element opens the full list, read updates included, and it gets data-cla-unread=\"N\" while there are unread ones. The widget waits up to 30 seconds for the element to appear, for single-page apps.",
      code: `<a href="#" id="whats-new">What's new</a>
${tag(`data-variant="banner" data-target="#whats-new"`)}
<style>
  /* Optional: show the unread count on your link */
  #whats-new[data-cla-unread]::after { content: " (" attr(data-cla-unread) ")"; }
</style>`,
    },
    {
      id: "js", title: "JavaScript API with verified users",
      desc: "Use this in apps with logins. Your server computes the user hash; read state then follows the user across devices.",
      code: `<script>
  window.ChangelogAlert = window.ChangelogAlert || function () {
    (window.ChangelogAlert.q = window.ChangelogAlert.q || []).push(arguments);
  };
  ChangelogAlert("init", {
    project: "${p.publicKey}",
    variant: "launcher",            // launcher | badge | toast | banner | inline
    // target: "#whats-new",       // required for badge and inline; optional for toast and banner
    user: { id: "USER_ID", hash: "HASH_FROM_YOUR_SERVER" },
    onUnreadChange: function (count) { /* update your own UI */ }
  });
</script>
<script src="${src}" defer></script>`,
    },
    {
      id: "api", title: "Control it from your own code",
      desc: "Once widget.js has loaded, ChangelogAlert.init() returns the widget; one started by a data-variant tag is ChangelogAlert.instances[0]. Use open() to show the full list from a button, menu item or shortcut of your own.",
      code: `<script src="${src}" defer></script>
<script>
  document.addEventListener("DOMContentLoaded", function () {
    var w = ChangelogAlert.init({ project: "${p.publicKey}", variant: "banner" });
    document.querySelector("#help-whats-new").addEventListener("click", function () { w.open(); });

    // w.open(); w.close(); w.toggle();  the full list (inline: scrolls to it)
    // w.unreadCount;                    number of unread updates
    // w.markAllRead();
    // w.refresh();                      re-fetch (also every 5 minutes and when the tab regains focus)
    // w.identify({ id: "USER_ID", hash: "HASH" });  switch user after sign-in; identify(null) for anonymous
    // w.setLocale("es");                language to show, when your app's changes (also the locale option, or data-locale)
    // w.on("unread", function (n) {});  events: ready, unread, open, close, entry:open, entry:click, error
    // w.destroy();
  });
</script>`,
    },
    {
      id: "attributes", title: "Show updates to some users only",
      desc: "Send attributes about each user (plan, role, locale…), and updates with an audience go only to users who match. With identity verification on, sign them on your server: pass the exact JSON text you signed, and its hash. Without it, a plain object works too, but users could edit it: use audiences for relevance, not secrets.",
      code: `ChangelogAlert("init", {
  project: "${p.publicKey}",
  user: {
    id: "USER_ID",
    hash: "HASH_FROM_YOUR_SERVER",
    attributes: '{"plan":"pro","role":"admin","seats":12}',  // the exact JSON text your server signed
    attributesHash: "ATTRIBUTES_HASH_FROM_YOUR_SERVER"
  }
});

// Unsigned (only when identity verification is off):
//   user: { id: "USER_ID", attributes: { plan: "pro", role: "admin" } }
// Visitors your app hasn't identified (never signed):
//   attributes: { locale: "es" }
// Script tag: data-user-attributes='{"plan":"pro"}' data-user-attributes-hash="…", or data-attributes for visitors.`,
    },
  ];
  const servers: [string, string][] = [
    ["Node.js", `import { createHmac } from "node:crypto";\nconst hash = createHmac("sha256", process.env.CHANGELOG_IDENTITY_SECRET)\n  .update(String(user.id)).digest("hex");`],
    ["Python", `import hmac, hashlib, os\nhash = hmac.new(os.environ["CHANGELOG_IDENTITY_SECRET"].encode(),\n                str(user.id).encode(), hashlib.sha256).hexdigest()`],
    ["PHP", `$hash = hash_hmac('sha256', (string) $user->id, getenv('CHANGELOG_IDENTITY_SECRET'));`],
    ["Ruby", `hash = OpenSSL::HMAC.hexdigest("SHA256", ENV["CHANGELOG_IDENTITY_SECRET"], user.id.to_s)`],
    ["Go", `mac := hmac.New(sha256.New, []byte(os.Getenv("CHANGELOG_IDENTITY_SECRET")))\nmac.Write([]byte(userID))\nhash := hex.EncodeToString(mac.Sum(nil))`],
  ];
  const attrServers: [string, string][] = [
    ["Node.js", `const attributes = JSON.stringify({ plan: user.plan, role: user.role });\nconst attributesHash = createHmac("sha256", process.env.CHANGELOG_IDENTITY_SECRET)\n  .update(\`\${user.id}\\n\${attributes}\`).digest("hex");`],
    ["Python", `attributes = json.dumps({"plan": user.plan, "role": user.role})\nattributes_hash = hmac.new(os.environ["CHANGELOG_IDENTITY_SECRET"].encode(),\n                           f"{user.id}\\n{attributes}".encode(), hashlib.sha256).hexdigest()`],
    ["PHP", `$attributes = json_encode(['plan' => $user->plan, 'role' => $user->role]);\n$attributesHash = hash_hmac('sha256', $user->id . "\\n" . $attributes, getenv('CHANGELOG_IDENTITY_SECRET'));`],
    ["Ruby", `attributes = { plan: user.plan, role: user.role }.to_json\nattributes_hash = OpenSSL::HMAC.hexdigest("SHA256", ENV["CHANGELOG_IDENTITY_SECRET"], "#{user.id}\\n#{attributes}")`],
    ["Go", `attrs, _ := json.Marshal(map[string]any{"plan": plan, "role": role})\nmac := hmac.New(sha256.New, []byte(os.Getenv("CHANGELOG_IDENTITY_SECRET")))\nmac.Write([]byte(userID + "\\n" + string(attrs)))\nattributesHash := hex.EncodeToString(mac.Sum(nil))`],
  ];
  const secretWhere = o.kind === "collection" ? "this collection's identity secret (on this page, under Keys)" : "this project's identity secret (Settings → Keys)";
  return html`
${p.allowedOrigins.length === 0
  ? html`<div class="errors" role="alert"><p>No allowed origins yet: browsers will refuse to load this widget on your site. Add your app's origin under <a href="${tp(o.settingsHref)}">Settings</a>.</p></div>`
  : html`<p class="muted">Allowed on: ${p.allowedOrigins.map((x, i) => html`${i ? ", " : ""}<code>${x}</code>`)}</p>`}
<section class="card stack assistant" id="assistant">
  <div class="snippet-head"><h2>Set it up with an AI assistant</h2><button type="button" class="primary" data-copy="#code-assistant">Copy prompt</button></div>
  <p class="muted">Paste it into Claude Code, Cursor or another coding assistant, in your app's repository. It has your public key and links to the guides, and never your identity secret.</p>
  <details><summary>See the prompt</summary><pre><code id="code-assistant">${assistantPrompt({ ...o, guides: o.guides ?? WIDGET_GUIDES })}</code></pre></details>
</section>
<div class="snippets">
${snippets.map((s) => html`
  <section class="card stack" id="${s.id}">
    <div class="snippet-head"><h2>${s.title}</h2><button type="button" data-copy="#code-${s.id}">Copy</button></div>
    <p class="muted">${s.desc}</p>
    <pre><code id="code-${s.id}">${s.code}</code></pre>
  </section>`)}
</div>
<section class="card stack">
  <h2>Computing the user hash</h2>
  <p class="muted">Sign the exact user id string you pass to the widget with ${secretWhere}. Do it on the server and render the result into the page.</p>
  ${servers.map(([lang, code]) => html`<h3>${lang}</h3><pre><code>${code}</code></pre>`)}
</section>
<section class="card stack" id="signing-attributes">
  <h2>Signing attributes</h2>
  <p class="muted">The attributes hash is HMAC-SHA256, with the same secret, of the user id, a newline (<code>\\n</code>) and the attributes' JSON text. Sign the text you pass to the widget, byte for byte: render it into the page as a string (with your template's JavaScript string escaping), not as an object your page re-encodes. Up to 20 attributes; values are text (200 characters max), numbers, true/false or lists of text. Rules compare numbers as numbers and dates written like <code>2026-01-31</code> as dates.</p>
  ${attrServers.map(([lang, code]) => html`<h3>${lang}</h3><pre><code>${code}</code></pre>`)}
</section>
<section class="card stack">
  <h2>Content Security Policy</h2>
  <p class="muted">If your app sends a CSP header, allow this service:</p>
  <pre><code>script-src ${o.publicUrl};\nconnect-src ${o.publicUrl};\nimg-src https:;</code></pre>
  <p class="muted small">The widget styles itself with constructable stylesheets, so it needs no <code>'unsafe-inline'</code>.</p>
</section>`;
}

/* -------------------------------------------------------------- admins -- */

/** A link just created: shown once, for the admin to send. */
/** A link just made: emailed (url left out), or shown once to copy, with why the email failed if it did. */
export interface NewLink { email: string; purpose: LinkPurpose; url?: string; emailed?: boolean; emailError?: string }

/** How a tenant's admins sign in, for the Admins and Sign-in pages. */
export type SignInSummary =
  | { kind: "password" }
  | { kind: "server"; label: string; role: string; clientId: string }
  | { kind: "tenant"; label: string; domains: string[]; claim: TenantOidcSettings["claim"] };

const SOURCE_LABELS: Record<string, string> = { domain: "joined through an allowed email domain", claim: "joined through the claim rule" };

export function adminsPage(o: {
  admins: Admin[];
  /** Live invite / reset links by admin id. */
  links: Map<number, { purpose: LinkPurpose; expires_at: number }>;
  me: Admin;
  csrf: string;
  errors?: string[];
  passwordLogin: boolean;
  signIn: SignInSummary;
  newLink?: NewLink;
  /** Just added (with the tenant's own provider: no link needed), and whether they were told by email. */
  added?: { email: string; emailed?: boolean; emailError?: string };
  /** The server can send email. */
  email: boolean;
}): SafeHtml {
  const si = o.signIn;
  const provider = si.kind === "password" ? "" : si.label;
  const method = (a: Admin) => [a.oidc_subject && provider ? provider : "", a.password_hash && o.passwordLogin ? "Password" : ""].filter(Boolean).join(" + ") || "—";
  const status = (a: Admin) => {
    if (a.disabled_at !== null) return html`<span class="badge draft">Disabled</span>`;
    const link = o.links.get(a.id);
    if (si.kind === "tenant" && !a.oidc_subject) {
      return html`<span class="badge scheduled">Added</span><br><span class="muted small">hasn't signed in yet</span>`;
    }
    if (!a.password_hash && !a.oidc_subject) {
      return link ? html`<span class="badge scheduled">Invited</span><br><span class="muted small">link until ${isoTime(link.expires_at)}</span>`
        : html`<span class="badge scheduled">Invite expired</span>`;
    }
    return html`<span class="badge live">Active</span>${link ? html`<br><span class="muted small">reset link until ${isoTime(link.expires_at)}</span>` : ""}`;
  };
  const action = (a: Admin, path: string, label: string, cls: string, confirm?: string) =>
    html`<form method="post" action="${tp(`/admins/${a.id}/${path}`)}" class="inline" ${confirm ? html`data-confirm="${confirm}"` : ""}>${csrfField(o.csrf)}<button type="submit" class="${cls} small">${label}</button></form>`;
  const actions = (a: Admin) => {
    if (a.id === o.me.id) return "";
    const disabled = a.disabled_at !== null;
    const linkForm = () => html`<form method="post" action="${tp(`/admins/${a.id}/link`)}" class="inline">${csrfField(o.csrf)}${o.email
      ? html`<button type="submit" name="send_email" value="1" class="small">${a.password_hash ? "Email reset link" : "Email new invite"}</button> <button type="submit" class="small">Show link</button>`
      : html`<button type="submit" class="small">${a.password_hash ? "Reset link" : "New invite link"}</button>`}</form>`;
    return html`<div class="row-actions">
      ${o.passwordLogin && !disabled ? linkForm() : ""}
      ${disabled ? action(a, "enable", "Enable", "") : action(a, "disable", "Disable", "", "Disable this admin? They are signed out and their API tokens are revoked.")}
      ${action(a, "delete", "Remove", "danger", "Remove this admin? They are signed out and their API tokens are revoked.")}
    </div>`;
  };
  const n = o.newLink;
  const canAdd = o.passwordLogin || si.kind === "tenant";
  const joinRules = si.kind === "tenant" ? [
    si.domains.length ? html`anyone with a verified email at ${si.domains.map((d, i) => html`${i ? ", " : ""}<code>${d}</code>`)}` : "",
    si.claim ? html`anyone whose <code>${si.claim.path}</code> claim includes <code>${si.claim.value}</code>` : "",
  ].filter(Boolean) : [];
  return html`
<div class="page-head"><h1>Admins</h1><div class="row-actions"><a class="button" href="${tp(`/settings/sign-in`)}">Sign-in settings</a><a class="button" href="${tp(`/audit`)}">Audit log</a></div></div>
${si.kind === "server" ? html`<p class="muted">People sign in with ${si.label} and need the <code>${si.role}</code> client role on the <code>${si.clientId}</code> client. They appear here after their first sign-in. Disabling someone keeps them out even if they still hold the role; removing them only signs them out until their next sign-in.</p>` : ""}
${si.kind === "tenant" ? html`<p class="muted">People sign in with ${si.label}. Admins you add here can sign in with that email${joinRules.length ? html`; so can ${joinRules.map((r, i) => html`${i ? " and " : ""}${r}`)}, who appear here after their first sign-in` : ""}.${si.claim?.required ? " Everyone needs the claim." : ""} Disabling someone keeps them out; removing someone who joined by a rule only signs them out until their next sign-in.</p>` : ""}
${o.added ? html`<div class="flash" role="status">${o.added.email} can now sign in with ${provider}.${o.added.emailed ? " We've emailed them where to sign in." : ""}</div>${o.added.emailError ? errorList([`${o.added.emailError} Tell them yourself.`]) : ""}` : ""}
${n?.emailed ? html`<div class="flash" role="status">${n.purpose === "reset" ? "Password reset" : "Invite"} link emailed to ${n.email}. It works once, for 72 hours.</div>` : ""}
${n && !n.emailed && n.url ? html`<div class="token-new stack" role="status">
  ${n.emailError ? html`<span>${n.emailError} Send the link yourself instead.</span>` : ""}
  <strong>${n.purpose === "reset" ? "Password reset" : "Invite"} link for ${n.email}. Copy it now: it won't be shown again.</strong>
  <span class="muted">Send it to them yourself. It works once, for 72 hours${n.purpose === "reset" ? ", and signs them out everywhere when used" : ""}. Anyone with the link can set the password, so send it privately.</span>
  <div class="snippet-head"><span class="muted">Link</span><button type="button" data-copy="#new-link">Copy</button></div>
  <pre><code id="new-link">${n.url}</code></pre>
</div>` : ""}
${errorList(o.errors)}
<div class="${canAdd ? "grid-2" : ""}">
  <table class="table">
    <thead><tr><th>Admin</th><th>Status</th><th>Signs in with</th><th>Last sign-in</th><th></th></tr></thead>
    <tbody>${o.admins.map((a) => html`<tr>
      <td>${a.name ? html`${a.name}<br><span class="muted">${a.email}</span>` : a.email}${a.id === o.me.id ? html` <span class="muted">(you)</span>` : ""}${a.source && SOURCE_LABELS[a.source] ? html`<br><span class="muted small">${SOURCE_LABELS[a.source]}</span>` : ""}</td>
      <td>${status(a)}</td>
      <td>${method(a)}</td>
      <td>${isoTime(a.last_login_at)}</td>
      <td class="num">${actions(a)}</td>
    </tr>`)}</tbody>
  </table>
  ${canAdd ? html`<section class="card">
    <h2>Add admin</h2>
    <p class="muted">${si.kind === "tenant"
      ? `They sign in with ${si.label} using this email, which ${si.label} must have verified.`
      : html`${si.kind === "server" ? `A password admin, for break-glass access when ${si.label} is unavailable. ` : ""}${o.email ? "They get a one-time invite link by email (or you get it, to send yourself)" : "You get a one-time invite link to send them"}; they choose their own password.`}</p>
    <form method="post" action="${tp(`/admins`)}" class="stack">
      ${csrfField(o.csrf)}
      <label>Email <input type="email" name="email" required autocomplete="off"></label>
      <label>Name <input name="name" maxlength="100" autocomplete="off"><small class="muted">Optional.</small></label>
      ${o.email ? html`<label class="check"><input type="checkbox" name="send_email" value="1" checked> ${si.kind === "tenant" ? "Email them where to sign in" : "Email them the invite link"}</label>` : ""}
      <button type="submit" class="primary">${si.kind === "tenant" || o.email ? "Add admin" : "Create invite link"}</button>
    </form>
  </section>` : ""}
</div>`;
}

export const AUDIT_LABELS: Record<string, string> = {
  "user.signed_in": "Signed in",
  "user.joined": "Joined through a sign-in rule",
  "signin.saved": "Saved new sign-in settings",
  "signin.discarded": "Discarded new sign-in settings",
  "signin.tested": "Tested new sign-in settings",
  "signin.test_failed": "Test of new sign-in settings failed",
  "signin.changed": "Changed how everyone signs in",
  "signin.mcp_clients": "Changed the AI assistant (MCP) clients",
  "user.sign_in_failed": "Failed sign-in",
  "user.created": "Admin created",
  "user.invited": "Invited an admin",
  "user.link_created": "Created a password link",
  "user.password_set": "Set a password from a link",
  "user.password_changed": "Changed their password",
  "user.disabled": "Disabled an admin",
  "user.enabled": "Enabled an admin",
  "user.removed": "Removed an admin",
  "token.created": "Created an API token",
  "token.revoked": "Revoked an API token",
  "token.revoked_all": "Revoked all their API tokens",
  "entry.shown_again": "Showed an update again",
  "entries.exported": "Exported updates",
  "entries.imported": "Imported updates",
  "project.public_page_on": "Turned the public page on",
  "project.public_page_off": "Turned the public page off",
  "project.webhooks_changed": "Changed notification webhooks",
  "project.webhook_secret_rotated": "Rotated the webhook signing secret",
  "project.created": "Created a project",
  "project.deleted": "Deleted a project",
  "project.secret_rotated": "Rotated a project's identity secret",
  "project.key_rotated": "Rotated a project's public key",
  "collection.created": "Created a collection",
  "collection.deleted": "Deleted a collection",
  "collection.projects_changed": "Changed a collection's projects",
  "collection.public_page_on": "Turned a collection's public page on",
  "collection.public_page_off": "Turned a collection's public page off",
  "collection.secret_rotated": "Rotated a collection's identity secret",
  "collection.key_rotated": "Rotated a collection's public key",
  "tenant.created": "Created this organization",
  "tenant.renamed": "Renamed this organization",
  "tenant.disabled": "Disabled this organization",
  "tenant.enabled": "Enabled this organization",
  "tenant.break_glass": "Switched to passwords and created a link (break-glass)",
};

export function auditPage(o: { events: AuditEvent[] }): SafeHtml {
  const who = (e: AuditEvent) => e.actor.startsWith("operator:") ? `${e.actor_label} (server operator)`
    : e.actor_label || (e.actor === "cli" ? "Command line" : e.actor === "system" ? "System" : e.actor);
  const detail = (e: AuditEvent) => Object.entries(e.detail).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");
  return html`
<div class="page-head"><div><a href="${tp(`/admins`)}" class="muted small">← Admins</a><h1>Audit log</h1></div></div>
<p class="muted">Sign-ins, changes to admins, sign-in settings and API tokens, project keys, updates shown again, and exports and imports of updates, newest first. The last ${o.events.length} events are shown; events are kept for 400 days.</p>
${o.events.length ? html`<table class="table">
  <thead><tr><th>When</th><th>Who</th><th>What</th><th>Details</th><th>IP</th></tr></thead>
  <tbody>${o.events.map((e) => html`<tr>
    <td>${isoTime(e.at)}</td>
    <td>${who(e)}</td>
    <td>${AUDIT_LABELS[e.action] ?? e.action}</td>
    <td class="muted small">${detail(e)}</td>
    <td class="muted small mono">${e.ip ?? ""}</td>
  </tr>`)}</tbody>
</table>` : html`<p class="muted">Nothing recorded yet.</p>`}`;
}

export interface McpAccountOptions {
  /** The MCP endpoint URL. */
  url: string;
  apiTokens: boolean;
  /** Keycloak sign-in works on /mcp. */
  /** The provider AI assistants sign in with, when they can; null: API tokens only. */
  oauth: string | null;
  tokens: ApiToken[];
  /** Just created: the one time its value is shown. */
  newToken?: { name: string; token: string; scope: TokenScope; projectIds: readonly number[] | null };
  tokenErrors?: string[];
  /** The form as submitted, to fill it in again after an error. */
  tokenValues?: { name: string; scope: TokenScope; days: number; projectIds: readonly number[] | null };
  /** The tenant's projects, which a token can be limited to. */
  projects: Project[];
}

export function accountPage(o: { me: Admin; csrf: string; errors?: string[]; passwordLogin: boolean; providerLabel?: string; mcp: McpAccountOptions; /** They just changed their password. */ passwordChanged?: boolean }): SafeHtml {
  const provider = o.providerLabel ?? "your sign-in provider";
  const identity = !o.passwordLogin || !o.me.password_hash
    ? html`<section class="card narrow-card">
  <p>Signed in as ${o.me.name ? html`${o.me.name} (${o.me.email})` : o.me.email} through ${provider}.</p>
  <p class="muted">Your password, two-factor settings and profile are managed by ${provider}.</p>
</section>`
    : html`<section class="card narrow-card">
  <h2>Change password</h2>
  <p class="muted">Signed in as ${o.me.email}. Changing your password signs out your other sessions.</p>
  ${errorList(o.errors)}
  <form method="post" action="${tp(`/account/password`)}" class="stack">
    ${csrfField(o.csrf)}
    <label>Current password <input type="password" name="current" required autocomplete="current-password"></label>
    <label>New password <input type="password" name="password" required minlength="10" autocomplete="new-password"></label>
    <button type="submit" class="primary">Change password</button>
  </form>
</section>`;
  return html`
<div class="page-head"><h1>Account</h1></div>
<div class="stack">
${o.passwordChanged && o.mcp.apiTokens ? tokensStillWork(o.mcp.tokens, o.csrf) : ""}
${identity}
${mcpSection(o.mcp, o.csrf)}
</div>`;
}

/** After a password change: API tokens aren't tied to the password, so say so and offer to revoke them. */
function tokensStillWork(tokens: ApiToken[], csrf: string, now = Date.now()): SafeHtml | "" {
  const live = tokens.filter((t) => t.expires_at > now);
  const n = live.length;
  if (!n) return "";
  return html`<section class="notice" role="status">
  <strong>${n === 1 ? "Your API token still works" : `Your ${n} API tokens still work`}: ${live.map((t) => t.name).join(", ")}</strong>
  <p>Changing your password doesn't revoke ${n === 1 ? "it" : "them"}. If someone else may have used your account, revoke ${n === 1 ? "it" : "them"} now. Whatever uses ${n === 1 ? "it" : "them"}, such as CI or an AI assistant, will need a new token.</p>
  <form method="post" action="${tp(`/account/tokens/revoke-all`)}" data-confirm="Revoke ${n === 1 ? "this token" : `all ${n} tokens`}? Whatever uses ${n === 1 ? "it" : "them"} stops working.">
    ${csrfField(csrf)}
    <button type="submit" class="danger small">${n === 1 ? "Revoke it" : `Revoke all ${n}`}</button> <a href="#mcp">Look at ${n === 1 ? "it" : "them"} first</a>
  </form>
</section>`;
}

function mcpSection(m: McpAccountOptions, csrf: string): SafeHtml {
  const scopeLabel = (s: TokenScope) => (s === "write" ? "Read & write" : s === "draft" ? "Drafts only" : "Read only");
  const names = new Map(m.projects.map((p) => [p.id, p.name]));
  const projectNames = (ids: readonly number[]) => ids.map((id) => names.get(id)).filter(Boolean).join(", ");
  const n = m.newToken;
  const v = m.tokenValues ?? { name: "", scope: "write", days: 90, projectIds: null };
  const picked = new Set(v.projectIds ?? []);
  const selected = (on: boolean) => (on ? trustedHtml("selected") : "");
  return html`<section class="card stack" id="mcp">
  <h2>AI assistants (MCP)</h2>
  <p class="muted">Claude and other MCP clients can list, write and publish changes, and edit project settings, through this server's MCP endpoint. They act as you. Deleting projects, rotating keys and managing admins stay in the dashboard.</p>
  <div class="snippet-head"><strong>MCP server URL</strong><button type="button" data-copy="#mcp-url">Copy</button></div>
  <pre><code id="mcp-url">${m.url}</code></pre>
  ${m.oauth ? html`<p class="muted">In Claude, add a custom connector with this URL and sign in with ${m.oauth} when asked. Your access follows your ${m.oauth} account.</p>` : ""}
  ${!m.apiTokens ? html`<p class="muted">API tokens are turned off on this server.</p>` : html`
  <h3>API tokens</h3>
  <p class="muted">For Claude Code, scripts, CI and the <a href="https://github.com/gcleaves/changelogalert/blob/main/docs/api.md">REST API</a>. <strong>Drafts only</strong> suits AI agents and CI: they can write and edit drafts but can't publish, change what's live or edit projects, so a person reviews each update first. A token can also be limited to some projects; the others stay out of its reach. A token keeps working until it expires or you revoke it${m.oauth ? `, even if you lose access at ${m.oauth}` : ""}; removing an admin revokes their tokens.</p>
  ${n ? html`<div class="token-new stack" role="status">
    <strong>Token "${n.name}" created (${scopeLabel(n.scope).toLowerCase()}${n.projectIds ? `, only for ${projectNames(n.projectIds)}` : ""}). Copy it now: it won't be shown again.</strong>
    <div class="snippet-head"><span class="muted">Token</span><button type="button" data-copy="#new-token">Copy</button></div>
    <pre><code id="new-token">${n.token}</code></pre>
    <div class="snippet-head"><span class="muted">Add it to Claude Code</span><button type="button" data-copy="#new-token-cmd">Copy</button></div>
    <pre><code id="new-token-cmd">claude mcp add --transport http changelog-alert ${m.url} --header "Authorization: Bearer ${n.token}"</code></pre>
    <div class="snippet-head"><span class="muted">Or call the REST API</span><button type="button" data-copy="#new-token-curl">Copy</button></div>
    <pre><code id="new-token-curl">curl -H "Authorization: Bearer ${n.token}" ${m.url.replace(/\/mcp$/, "/api/v1")}/projects</code></pre>
  </div>` : ""}
  ${m.tokens.length ? html`<table class="table">
    <thead><tr><th>Name</th><th>Access</th><th>Created</th><th>Last used</th><th>Expires</th><th></th></tr></thead>
    <tbody>${m.tokens.map((t) => html`<tr>
      <td>${t.name}<br><span class="muted mono">${t.prefix}…</span></td>
      <td>${scopeLabel(t.scope)}<br><span class="muted small">${t.projectIds === null ? "All projects" : t.projectIds.length ? `Only ${projectNames(t.projectIds)}` : "No projects: the ones it could use were deleted"}</span></td>
      <td>${isoTime(t.created_at)}</td>
      <td>${isoTime(t.last_used_at)}</td>
      <td>${isoTime(t.expires_at)}</td>
      <td class="num"><form method="post" action="${tp(`/account/tokens/${t.id}/delete`)}" data-confirm="Revoke this token? Clients using it stop working.">${csrfField(csrf)}<button type="submit" class="danger small">Revoke</button></form></td>
    </tr>`)}</tbody>
  </table>` : html`<p class="muted">You have no API tokens.</p>`}
  ${errorList(m.tokenErrors)}
  <form method="post" action="${tp(`/account/tokens`)}" class="token-form">
    ${csrfField(csrf)}
    <label>Name <input name="name" required maxlength="60" placeholder="Claude Code on my laptop" autocomplete="off" value="${v.name}"></label>
    <label>Access <select name="scope"><option value="write" ${selected(v.scope === "write")}>Read &amp; write</option><option value="draft" ${selected(v.scope === "draft")}>Drafts only</option><option value="read" ${selected(v.scope === "read")}>Read only</option></select></label>
    <label>Expires after <select name="days">${TOKEN_LIFETIMES_DAYS.map((d) => html`<option value="${d}" ${selected(d === v.days)}>${d} days</option>`)}</select></label>
    ${m.projects.length ? html`<label>Projects <select name="project_access"><option value="all" ${selected(v.projectIds === null)}>All, including new ones</option><option value="some" ${selected(v.projectIds !== null)}>Only some</option></select></label>
    <fieldset class="token-projects">
      <legend>Projects it can use</legend>
      <div class="check-list">${m.projects.map((p) => html`
        <label class="check"><input type="checkbox" name="projects" value="${p.id}" ${picked.has(p.id) ? trustedHtml("checked") : ""}><span>${p.name} <small class="muted mono">${p.slug}</small></span></label>`)}
      </div>
    </fieldset>` : ""}
    <button type="submit" class="primary">Create token</button>
  </form>`}
</section>`;
}

/* ------------------------------------------------------------ sign-in -- */

/** The settings form as submitted, to fill it in again after an error. */
export interface SignInFormValues {
  preset?: string; issuer?: string; entra_tenant?: string; client_id?: string; label?: string;
  domains?: string; claim_path?: string; claim_value?: string; claim_required?: string; hosted_domain?: string;
}

function formValues(s: TenantOidcSettings): SignInFormValues {
  return {
    preset: s.preset, issuer: s.preset === "keycloak" || s.preset === "generic" ? s.issuer : "",
    entra_tenant: s.preset === "entra" ? (/microsoftonline\.com\/([^/]+)\/v2\.0$/.exec(s.issuer)?.[1] ?? "") : "",
    client_id: s.clientId, label: s.label, domains: s.domains.join(", "),
    claim_path: s.claim?.path ?? "", claim_value: s.claim?.value ?? "", claim_required: s.claim?.required ? "on" : "", hosted_domain: s.hostedDomain ?? "",
  };
}

function settingsList(s: TenantOidcSettings, hasSecret: boolean): SafeHtml {
  return html`<dl class="facts">
    <dt>Provider</dt><dd>${PRESET_LABELS[s.preset] === "single sign-on" ? "OpenID Connect" : PRESET_LABELS[s.preset]}</dd>
    <dt>Issuer</dt><dd><code>${s.issuer}</code></dd>
    <dt>Client ID</dt><dd><code>${s.clientId}</code>${hasSecret ? html` <span class="muted small">(with a client secret)</span>` : html` <span class="muted small">(public client, no secret)</span>`}</dd>
    <dt>Button</dt><dd>Sign in with ${s.label}</dd>
    <dt>Who gets in</dt><dd>Admins added on the Admins page${s.domains.length ? html`; verified emails at ${s.domains.join(", ")}` : ""}${s.claim ? html`; <code>${s.claim.path}</code> includes <code>${s.claim.value}</code>` : ""}</dd>
    ${s.hostedDomain || s.claim?.required ? html`<dt>Required</dt><dd>${[s.hostedDomain ? `a ${s.hostedDomain} Google account` : "", s.claim?.required ? `the ${s.claim.path} claim` : ""].filter(Boolean).join(" and ")}</dd>` : ""}
  </dl>`;
}

function mcpSignInSection(m: NonNullable<Parameters<typeof signInPage>[0]["mcp"]>, s: TenantOidcSettings, csrf: string): SafeHtml {
  if (!m.supported) {
    return html`<section class="card stack"><h2>AI assistants (MCP)</h2>
  <p class="muted">${s.label} access tokens can't be checked by this server yet, so AI assistants connect to <code>${m.url}</code> with an API token from each admin's account page.</p></section>`;
  }
  return html`<section class="card stack" id="mcp">
  <h2>AI assistants (MCP)</h2>
  <p class="muted">Let Claude and other AI assistants sign admins in with ${s.label} on <code>${m.url}</code>, instead of using API tokens. Register a client at ${s.label} used only for this server's AI assistants, not the dashboard's and not shared with other services (for Claude: redirect URI <code>https://claude.ai/api/mcp/auth_callback</code>), and enter its client id here; give the assistant that client id and secret. Its access tokens then work for anyone who passes this tenant's membership rules.${s.preset === "keycloak" ? html` Keycloak tokens must also name this server in <code>aud</code> (an Audience mapper for <code>${s.clientId}</code>).` : ""}</p>
  ${errorList(m.errors)}
  <form method="post" action="${tp(`/settings/sign-in/mcp`)}" class="stack">
    ${csrfField(csrf)}
    <label>Client ids <textarea name="clients" rows="3" spellcheck="false" placeholder="One per line. Empty: no AI assistant sign-in.">${m.text ?? m.clients.join("\n")}</textarea></label>
    <button type="submit">Save</button>
  </form>
</section>`;
}

export function signInPage(o: {
  csrf: string;
  current: SignInSummary;
  currentIssuer?: string;
  currentSettings?: TenantOidcSettings;
  problem?: string;
  pending: PendingSignIn | null;
  redirectUri: string;
  /** ENCRYPTION_KEY is set: tenants can use their own provider. */
  available: boolean;
  me: Admin;
  errors?: string[];
  values?: SignInFormValues;
  /** MCP sign-in with the tenant's own provider (only while it uses one). */
  mcp?: { clients: string[]; url: string; supported: boolean; text?: string; errors?: string[] };
}): SafeHtml {
  const cur = o.current;
  const p = o.pending;
  const v = o.values ?? (p ? formValues(p.settings) : o.currentSettings ? formValues(o.currentSettings) : { preset: "google" });
  const selected = (x: string) => (v.preset === x ? html` selected` : "");
  const testedByMe = p?.tested && p.tested.admin === o.me.id;
  const currentText = cur.kind === "password" ? "Email and password. Admins get invite links to set their password."
    : cur.kind === "server" ? html`${cur.label}, set up by the server operator. People need the <code>${cur.role}</code> role on the <code>${cur.clientId}</code> client.`
    : html`Your own provider: Sign in with ${cur.label}.`;
  return html`
<div class="page-head"><div><a href="${tp(`/admins`)}" class="muted small">← Admins</a><h1>Sign-in</h1></div></div>
${errorList(o.errors)}
<section class="card stack">
  <h2>Now</h2>
  <p>${currentText}</p>
  ${o.problem ? errorList([o.problem]) : ""}
  ${o.currentSettings ? settingsList(o.currentSettings, true) : ""}
  ${cur.kind !== "password" ? html`<details>
    <summary>Switch to email and password</summary>
    <form method="post" action="${tp(`/settings/sign-in/password`)}" class="stack" data-confirm="Switch everyone to email and password? Everyone is signed out, and the other admins need invite links from the Admins page.">
      ${csrfField(o.csrf)}
      <p class="muted">Everyone is signed out. You sign in with ${o.me.email} and the password you choose here; the other admins get invite links from the Admins page.</p>
      <label>Your new password <input type="password" name="password" required minlength="10" autocomplete="new-password"></label>
      <button type="submit" class="danger">Switch to email and password</button>
    </form>
  </details>` : ""}
</section>

${o.mcp && o.currentSettings ? mcpSignInSection(o.mcp, o.currentSettings, o.csrf) : ""}

${p ? html`<section class="card stack">
  <h2>New settings, not active yet</h2>
  <p class="muted">Saved by ${p.savedBy.email} on ${isoTime(p.savedAt)}. Sign-in works as before until they're activated.</p>
  ${settingsList(p.settings, p.hasSecret)}
  <ol class="steps">
    <li><strong>Register the redirect URI</strong> at the provider: <code>${o.redirectUri}</code></li>
    <li><strong>Test sign-in.</strong> Sign in at the provider as yourself (${o.me.email}). This checks the settings and the rules, and signs nobody in.
      ${p.tested ? html`<br><span class="badge live">Tested</span> <span class="muted small">by ${p.tested.email} on ${isoTime(p.tested.at)}</span>` : ""}
      <p><a class="button${p.tested ? "" : " primary"}" href="${tp(`/login/oidc?test=1`)}">${p.tested ? "Test again" : "Test sign-in"}</a></p></li>
    <li><strong>Activate.</strong> Everyone is signed out and signs in with ${p.settings.label} from then on. Passwords and invite links stop working; admins are matched to their ${p.settings.label} accounts by verified email.
      <form method="post" action="${tp(`/settings/sign-in/activate`)}" data-confirm="Activate the new sign-in settings? Everyone, including you, is signed out." class="inline">${csrfField(o.csrf)}<button type="submit" class="${p.tested ? "primary" : ""}" ${p.tested ? "" : "disabled"}>Activate</button></form>
      ${p.tested && !testedByMe ? html`<span class="muted small">Tested by ${p.tested.email}.</span>` : ""}</li>
  </ol>
  <form method="post" action="${tp(`/settings/sign-in/discard`)}" class="inline">${csrfField(o.csrf)}<button type="submit" class="small">Discard new settings</button></form>
</section>` : ""}

<section class="card stack">
  <h2>${p ? "Change the new settings" : cur.kind === "tenant" ? "Change provider settings" : "Use your own sign-in provider"}</h2>
  ${o.available ? html`
  <p class="muted">Google, Microsoft Entra, Keycloak or any OpenID Connect provider. Saving doesn't change anything yet: you test the settings, then activate them.</p>
  <p class="muted">Redirect URI to register at the provider: <code>${o.redirectUri}</code></p>
  <form method="post" action="${tp(`/settings/sign-in`)}" class="stack" data-preset-form>
    ${csrfField(o.csrf)}
    <label>Provider <select name="preset">${PRESETS.map((x) => html`<option value="${x}"${selected(x)}>${x === "generic" ? "Other (OpenID Connect)" : x === "entra" ? "Microsoft Entra ID" : PRESET_LABELS[x]}</option>`)}</select></label>
    <label data-presets="keycloak generic">Issuer URL <input name="issuer" value="${v.issuer ?? ""}" placeholder="https://auth.example.com/realms/acme" autocomplete="off">
      <small class="muted">Keycloak: the realm URL. Other providers: the issuer from their /.well-known/openid-configuration.</small></label>
    <label data-presets="entra">Entra tenant ID <input name="entra_tenant" value="${v.entra_tenant ?? ""}" placeholder="3f2504e0-4f89-11d3-9a0c-0305e82c3301" autocomplete="off">
      <small class="muted">Your directory's ID. Apps for "any Microsoft account" aren't supported. Add the optional ID token claims <code>email</code> and <code>xms_edov</code>.</small></label>
    <label>Client ID <input name="client_id" value="${v.client_id ?? ""}" required autocomplete="off"></label>
    <label>Client secret <input type="password" name="client_secret" autocomplete="new-password">
      <small class="muted">${p?.hasSecret || o.currentSettings ? "Leave empty to keep the saved secret. " : ""}Stored encrypted and never shown again.</small></label>
    <label>Button label <input name="label" value="${v.label ?? ""}" maxlength="40" placeholder="Google"><small class="muted">"Sign in with …"</small></label>
    <label data-presets="google">Google Workspace domain <input name="hosted_domain" value="${v.hosted_domain ?? ""}" placeholder="example.com" autocomplete="off">
      <small class="muted">Optional. Only accounts of this Workspace can sign in.</small></label>
    <fieldset class="stack">
      <legend>Who else gets in</legend>
      <p class="muted small">Admins you add on the Admins page always can. These rules let more people in on their first sign-in.</p>
      <label>Allowed email domains <input name="domains" value="${v.domains ?? ""}" placeholder="example.com, example.org" autocomplete="off">
        <small class="muted">Anyone with a verified email at these domains joins as an admin.</small></label>
      <label>Claim <input name="claim_path" value="${v.claim_path ?? ""}" placeholder="groups" autocomplete="off">
        <small class="muted">A claim in the ID token, access token or userinfo. Dots reach nested claims, e.g. <code>resource_access.changelog-alert.roles</code> in Keycloak.</small></label>
      <label>Claim value <input name="claim_value" value="${v.claim_value ?? ""}" placeholder="changelog-admin" autocomplete="off"></label>
      <label class="check"><input type="checkbox" name="claim_required"${v.claim_required ? html` checked` : ""}> Required: refuse everyone without the claim, including added admins</label>
    </fieldset>
    <button type="submit" class="primary">Save as new settings</button>
  </form>` : html`<p class="muted">This server has no <code>ENCRYPTION_KEY</code>, which it needs to store a client secret. Ask the server operator to set one.</p>`}
</section>`;
}

/** A page the tenant's plan doesn't include (extensions.ts): the reason, and the way back. */
export function refusedPage(title: string, reason: string): SafeHtml {
  return html`<div class="card empty"><h1>${title}</h1><p>${reason}</p><p><a href="${tp(`/projects`)}">Back to projects</a></p></div>`;
}

export function notFoundPage(): SafeHtml {
  return html`<div class="card empty"><h1>Not found</h1><p><a href="${tp(`/projects`)}">Back to projects</a></p></div>`;
}
