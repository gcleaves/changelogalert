import type { Admin } from "../repo/admins.js";
import { assetUrl } from "../assets.js";
import { html, type SafeHtml } from "./html.js";
import { tenantBase, tp } from "./paths.js";
import { iconLinks } from "./head.js";

/** Counts a flash message can show (whole numbers from the URL). */
export interface FlashCounts { n: number; skip: number; left: number }

const updates = (n: number) => `${n} ${n === 1 ? "update" : "updates"}`;
const skipped = (skip: number, why: string) => (skip ? ` ${skip} skipped: ${why}.` : "");

/**
 * Fixed flash messages, selected by key so nothing user-controlled is
 * reflected; some take counts.
 */
const FLASH: Record<string, string | ((c: FlashCounts) => string)> = {
  saved: "Changes saved.",
  created: "Created.",
  "project-created": "Project created.",
  deleted: "Deleted.",
  published: "Published.",
  scheduled: "Scheduled.",
  draft: "Saved as draft.",
  "shown-again": "Shown again: it's unread for everyone, so widgets show it as new.",
  "bulk-none": "Select one or more updates first.",
  "bulk-too-many": "That's too many updates at once. Select fewer.",
  "bulk-publish": (c) => `${updates(c.n)} published.${skipped(c.skip, "already published or scheduled")}`,
  "bulk-draft": (c) => `${updates(c.n)} set to draft.${skipped(c.skip, "already drafts")}`,
  "bulk-show-again": (c) => `${updates(c.n)} shown again: unread for everyone.${skipped(c.skip, "only live updates can be shown again")}`,
  "bulk-delete": (c) => `${updates(c.n)} deleted.`,
  "webhook-secret-rotated": "Webhook signing secret rotated. Update it wherever you check signatures.",
  "webhook-none": "Add a webhook URL and save first.",
  "webhook-test-ok": "Test message sent to every webhook.",
  "webhook-test-failed": "The test message didn't reach every webhook: see Notifications.",
  "bulk-quiet": (c) => `${updates(c.n)} won't show as new.${skipped(c.skip, "already not shown as new")}`,
  imported: (c) => `${updates(c.n)} imported.${skipped(c.skip, "already in this project")}`,
  "imported-drafts": (c) => `${updates(c.n)} imported as drafts.${skipped(c.skip, "already in this project")}`,
  "imported-feed": (c) => `${updates(c.n)} imported as drafts.${skipped(c.skip, "already in this project")}${c.left ? ` ${c.left} left out: empty, or past the first 1,000.` : ""}${c.n ? " Look them over, then tick them and choose Publish." : ""}`,
  "secret-rotated": "Identity secret rotated. Update it on your servers.",
  "key-rotated": "Public key rotated. Update your embed snippets.",
  password: "Password changed. Other sessions were signed out.",
  "admin-added": "Admin added.",
  "admin-disabled": "Admin disabled. Their sessions and API tokens were ended.",
  "admin-enabled": "Admin enabled. They can sign in again.",
  welcome: "Your password is set. You're signed in.",
  "token-revoked": "Token revoked.",
  "tokens-revoked": "All your API tokens were revoked.",
  "signin-saved": "New sign-in settings saved. Test them, then activate them.",
  "signin-discarded": "New sign-in settings discarded.",
  "signin-tested": "Test sign-in worked. You can activate the new settings.",
  "signin-mcp": "AI assistant clients saved.",
  "signin-passwords": "Everyone now signs in with email and password. Create invite links for the other admins.",
};

/** The widget settings for the dashboard's own "What's new" button. */
export interface WhatsNew { publicKey: string; userId: string; userHash: string }

export interface LayoutOptions {
  title: string;
  admin?: Admin;
  csrf: string;
  flash?: string;
  flashCounts?: FlashCounts;
  /** What to do next, after the flash message. */
  flashNext?: SafeHtml;
  body: SafeHtml;
  /** Extra scripts (same-origin paths only). */
  scripts?: string[];
  /** This server's own changelog, shown to signed-in admins. */
  whatsNew?: WhatsNew;
  /** Extra links in the top bar (extensions.ts), as paths inside the tenant. */
  nav?: { label: string; path: string }[];
  /** From the extensions: a notice at the top of the page, such as a usage warning. */
  notice?: string;
  narrow?: boolean;
  /**
   * The URL holds a secret (an invite link): send no Referer to other sites.
   * Not "no-referrer": with that, browsers send `Origin: null` on the page's
   * own form submission, which the CSRF check refuses.
   */
  privateUrl?: boolean;
}

export function layout(o: LayoutOptions): string {
  const f = o.flash ? FLASH[o.flash] : undefined;
  const flash = typeof f === "function" ? f(o.flashCounts ?? { n: 0, skip: 0, left: 0 }) : f;
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="csrf-token" content="${o.csrf}">
<meta name="base-path" content="${tenantBase()}">
<meta name="referrer" content="${o.privateUrl ? "same-origin" : "strict-origin-when-cross-origin"}">
<title>${o.title} · Changelog Alert</title>
${iconLinks}
<link rel="stylesheet" href="${assetUrl("/assets/admin.css")}">
<script src="${assetUrl("/assets/admin.js")}" defer></script>
${(o.scripts ?? []).map((s) => html`<script src="${s}" defer></script>`)}
${o.admin && o.whatsNew ? html`<script src="${assetUrl("/widget.js")}" data-project="${o.whatsNew.publicKey}" data-variant="badge" data-target="#whats-new" data-user-id="${o.whatsNew.userId}" data-user-hash="${o.whatsNew.userHash}" defer></script>` : ""}
</head>
<body>
${o.admin
  ? html`<header class="topbar">
  <a class="brand" href="${tp(`/projects`)}"><span class="brand-mark" aria-hidden="true"></span>Changelog Alert</a>
  <nav>
    ${o.whatsNew ? html`<button type="button" class="link whats-new" id="whats-new">What's new</button>` : ""}
    <a href="${tp(`/projects`)}">Projects</a>
    <a href="${tp(`/collections`)}">Collections</a>
    <a href="${tp(`/admins`)}">Admins</a>
    ${(o.nav ?? []).map((n) => html`<a href="${tp(n.path)}">${n.label}</a>`)}
    <a href="${tp(`/account`)}">${o.admin.email}</a>
    <form method="post" action="${tp(`/logout`)}" class="inline">
      <input type="hidden" name="_csrf" value="${o.csrf}">
      <button type="submit" class="link">Sign out</button>
    </form>
  </nav>
</header>`
  : ""}
<main class="${o.narrow ? "narrow" : ""}">
${o.notice ? html`<div class="notice" role="status">${o.notice}</div>` : ""}
${flash ? html`<div class="flash" role="status">${flash}${o.flashNext ? html` ${o.flashNext}` : ""}</div>` : ""}
${o.body}
</main>
</body>
</html>`.value;
}

/** A problem with a form; `field` is the id of the input it's about, if it's about one. */
export interface FormError { message: string; field?: string }

/** Every problem, above the form. Those about a field link to it, where fieldError() repeats them. */
export function errorList(errors: (string | FormError)[] | undefined): SafeHtml {
  if (!errors || errors.length === 0) return html``;
  return html`<div class="errors" role="alert"><ul>${errors.map((e) => typeof e === "string" ? html`<li>${e}</li>`
    : html`<li>${e.field ? html`<a href="#${e.field}">${e.message}</a>` : e.message}</li>`)}</ul></div>`;
}

/** The problems with one field, to put right under it. */
export function fieldError(errors: FormError[] | undefined, field: string): SafeHtml {
  const own = (errors ?? []).filter((e) => e.field === field);
  return own.length ? html`<span class="field-error" id="${field}-error">${own.map((e) => html`<span>${e.message}</span>`)}</span>` : html``;
}

/** A field's id, and when it has a problem its marking; the first one with a problem gets the focus, which scrolls to it. */
export function fieldAttrs(errors: FormError[] | undefined, field: string): SafeHtml {
  const first = errors?.find((e) => e.field)?.field;
  return html`id="${field}"${errors?.some((e) => e.field === field) ? html` aria-invalid="true" aria-describedby="${field}-error"` : ""}${first === field ? html` autofocus` : ""}`;
}

export function csrfField(token: string): SafeHtml {
  return html`<input type="hidden" name="_csrf" value="${token}">`;
}

export function isoTime(ms: number | null | undefined): SafeHtml {
  if (!ms) return html`<span class="muted">—</span>`;
  const iso = new Date(ms).toISOString();
  return html`<time datetime="${iso}" data-local>${iso.replace("T", " ").slice(0, 16)} UTC</time>`;
}
