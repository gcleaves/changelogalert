import { assetUrl } from "../assets.js";
import { RESERVED_SLUGS, TENANT_SLUG } from "../repo/tenants.js";
import { html } from "./html.js";
import { iconLinks } from "./head.js";

/**
 * /login in multitenant mode: workspaces live at /<slug>/, so this page asks
 * which one. Outside every tenant, so no tp(); it reveals no tenant except the
 * one this browser last signed in to (its own cookie).
 */

/**
 * The workspace slug in what someone typed: "acme", "/acme/projects", or a
 * pasted address such as "https://changelog.example.com/acme/login". Null when
 * it can't be a workspace.
 */
export function workspaceSlug(input: string): string | null {
  const s = input.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  const parts = s.split(/[/?#]/).filter(Boolean);
  // A host ("changelog.example.com", "localhost:4000") comes first in a pasted address.
  if (parts.length > 1 && /[.:]|^localhost$/.test(parts[0]!)) parts.shift();
  const slug = parts[0] ?? "";
  return TENANT_SLUG.test(slug) && !RESERVED_SLUGS.has(slug) ? slug : null;
}

export interface FinderPageOptions {
  /** The site's address without the scheme, e.g. "changelog.example.com". */
  host: string;
  /** The workspace this browser last signed in to. */
  remembered?: { slug: string; name: string };
  /** What was typed, shown again with the error. */
  value?: string;
  notFound?: boolean;
  /** Email is set up: offer "Email me my workspaces". */
  emailEnabled?: boolean;
  /** The address just asked about. */
  sentTo?: string;
  emailError?: string;
  /** What was typed in the email field, shown again with its error. */
  email?: string;
}

export function finderPage(o: FinderPageOptions): string {
  const r = o.remembered;
  const emailOpen = !!o.emailError;
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Changelog Alert</title>
${iconLinks}
<link rel="stylesheet" href="${assetUrl("/assets/admin.css")}">
</head>
<body>
<main class="narrow">
<div class="card auth finder">
  <h1><span class="brand-mark" aria-hidden="true"></span>Sign in</h1>
  ${o.sentTo ? html`<div class="flash" role="status">If ${o.sentTo} can sign in to any workspaces, we've emailed it a list. It can take a few minutes; check your spam folder too.</div>` : ""}
  ${r ? html`
  <p><a class="button primary block" href="/${r.slug}/">Continue to ${r.name}</a></p>
  <p class="small muted center">${o.host}/${r.slug}</p>
  <p class="or"><span>or another workspace</span></p>` : html`
  <p class="muted">Each workspace has its own address. Which one are you signing in to?</p>`}
  ${o.notFound ? html`<div class="errors" role="alert"><p>We couldn't find that workspace. Check the address in the email that invited you.</p></div>` : ""}
  <form method="get" action="/login" class="stack">
    <div class="field">
      <label for="workspace">Workspace address</label>
      <div class="addr"><span>${o.host}/</span><input id="workspace" name="workspace" value="${o.value ?? ""}" required maxlength="200"
        autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="your-workspace"${r || emailOpen || o.sentTo ? "" : html` autofocus`}></div>
    </div>
    <button type="submit" class="${r ? "" : "primary"}">Continue</button>
  </form>
  ${o.emailEnabled ? html`
  <details class="by-email"${emailOpen ? html` open` : ""}>
    <summary>Don't know the address? Email me my workspaces</summary>
    ${o.emailError ? html`<div class="errors" role="alert"><p>${o.emailError}</p></div>` : ""}
    <form method="post" action="/login" class="stack">
      <label>Your email <input type="email" name="email" value="${o.email ?? ""}" required maxlength="254" autocomplete="email"${emailOpen ? html` autofocus` : ""}></label>
      <button type="submit">Email me my workspaces</button>
    </form>
  </details>` : html`
  <p class="small muted">Don't know your workspace's address? It's in the email that invited you, or ask one of its admins.</p>`}
</div>
<p class="small muted center"><a href="/">What is Changelog Alert?</a></p>
</main>
</body>
</html>`.value;
}
