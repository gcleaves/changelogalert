import type { Admin } from "../repo/admins.js";
import type { PlatformAuditEvent } from "../repo/audit.js";
import type { Operator } from "../repo/platform.js";
import { REDIRECT_DAYS, type Tenant } from "../repo/tenants.js";
import type { LinkPurpose } from "../repo/userLinks.js";
import { assetUrl } from "../assets.js";
import { html, type SafeHtml } from "./html.js";
import { iconLinks } from "./head.js";
import { csrfField, errorList, isoTime } from "./layout.js";
import { AUDIT_LABELS, providerSignOut } from "./pages.js";

/*
 * The operator console (/platform). Its own layout: the dashboard's builds
 * links inside a tenant, and the console is outside every tenant.
 */

const FLASH: Record<string, string> = {
  created: "Tenant created.",
  renamed: "Tenant renamed.",
  disabled: "Tenant disabled. Its admins were signed out; its dashboard, MCP endpoint and widgets are off.",
  enabled: "Tenant enabled.",
  deleted: "Tenant deleted.",
  "server-sign-in": "The tenant signs in with the server's own sign-in again. Everyone was signed out.",
};

export function platformLayout(o: { title: string; operator?: Operator; csrf?: string; flash?: string; body: SafeHtml; narrow?: boolean; nav?: { label: string; path: string }[] }): string {
  const flash = o.flash && FLASH[o.flash];
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${o.title} · Operator console · Changelog Alert</title>
${iconLinks}
<link rel="stylesheet" href="${assetUrl("/assets/admin.css")}">
<script src="${assetUrl("/assets/admin.js")}" defer></script>
</head>
<body>
${o.operator ? html`<header class="topbar platform">
  <a class="brand" href="/platform"><span class="brand-mark" aria-hidden="true"></span>Operator console</a>
  <nav>
    <a href="/platform">Tenants</a>
    <a href="/platform/audit">Audit log</a>
    ${(o.nav ?? []).map((l) => html`<a href="/platform${l.path}">${l.label}</a>`)}
    <span class="muted">${o.operator.email}</span>
    <form method="post" action="/platform/logout" class="inline">${csrfField(o.csrf ?? "")}<button type="submit" class="link">Sign out</button></form>
  </nav>
</header>` : ""}
<main class="${o.narrow ? "narrow" : ""}">
${flash ? html`<div class="flash" role="status">${flash}</div>` : ""}
${o.body}
</main>
</body>
</html>`.value;
}

export function platformLoginPage(o: { available: boolean; providerName?: string; error?: string; notice?: string; reauth?: boolean; back?: number; noRole?: boolean; providerSignOut?: { name: string; url: string } }): SafeHtml {
  return html`
<div class="card auth">
  <h1><span class="brand-mark" aria-hidden="true"></span>Operator console</h1>
  ${o.notice ? html`<div class="flash" role="status">${o.notice}</div>` : ""}
  ${o.error ? errorList([o.error]) : ""}
  ${o.providerSignOut ? providerSignOut(o.providerSignOut) : ""}
  ${o.available
    ? html`<p><a class="button ${o.providerSignOut ? "" : "primary "}block" href="/platform/login${o.reauth ? `?reauth=1${o.back ? `&back=${o.back}` : ""}` : ""}">Sign in with ${o.providerName ?? "Keycloak"}</a></p>
      <p class="muted small">For the people who run this server. Tenant admins sign in at their tenant's address.</p>`
    : o.noRole
      ? html`<p class="muted">The operator console is off until <code>OIDC_OPERATOR_ROLE</code> names the role its operators hold (a Keycloak client role, or a value of the <code>OIDC_ROLES_CLAIM</code> claim). Use a role of its own, not the dashboard's admin role.</p>`
      : html`<p class="muted">The operator console needs the server's own sign-in (the <code>OIDC_*</code> settings). Without it, manage tenants with the <code>tenant</code> command, and break-glass is the <code>sign-in-method</code> command.</p>`}
</div>`;
}

type TenantRow = Tenant & { admins: number; projects: number };

const signInLabel = (t: Tenant, isDefault: boolean, serverKeycloak: boolean) =>
  t.auth_mode === "oidc" ? "Own provider" : t.auth_mode === "password" ? "Passwords" : isDefault && serverKeycloak ? "Server sign-in" : "Passwords";

export function tenantsPage(o: {
  tenants: TenantRow[]; csrf: string; defaultSlug: string | null; serverKeycloak: boolean; publicUrl: string;
  errors?: string[]; values?: { name?: string; slug?: string; email?: string };
  /** The server can send email. */
  email: boolean;
  /** From the extensions. */
  column?: { label: string; cell(tenant: Tenant): SafeHtml | string };
}): SafeHtml {
  const v = o.values ?? {};
  const col = o.column;
  return html`
<div class="page-head"><h1>Tenants</h1></div>
${errorList(o.errors)}
<div class="grid-2">
  <table class="table">
    <thead><tr><th>Tenant</th><th>Status</th><th>Sign-in</th><th class="num">Admins</th><th class="num">Projects</th>${col ? html`<th>${col.label}</th>` : ""}<th>Created</th></tr></thead>
    <tbody>${o.tenants.map((t) => html`<tr>
      <td><a href="/platform/tenants/${String(t.id)}">${t.name}</a><br><span class="muted mono small">/${t.slug}</span>${t.slug === o.defaultSlug ? html` <span class="muted small">(default)</span>` : ""}</td>
      <td>${t.disabled_at === null ? html`<span class="badge live">Active</span>` : html`<span class="badge draft">Disabled</span>`}</td>
      <td>${signInLabel(t, t.slug === o.defaultSlug, o.serverKeycloak)}</td>
      <td class="num">${String(t.admins)}</td>
      <td class="num">${String(t.projects)}</td>
      ${col ? html`<td>${col.cell(t)}</td>` : ""}
      <td>${isoTime(t.created_at)}</td>
    </tr>`)}</tbody>
  </table>
  <section class="card">
    <h2>New tenant</h2>
    ${o.defaultSlug ? html`
    <p class="muted">Its dashboard is at <code>${o.publicUrl}/&lt;slug&gt;/</code>. Its first admin gets a one-time invite link${o.email ? " by email (or you get it, to send yourself)" : " (you get it, to send them)"}, sets a password and can then choose another sign-in method.</p>
    <form method="post" action="/platform/tenants" class="stack">
      ${csrfField(o.csrf)}
      <label>Name <input name="name" value="${v.name ?? ""}" required maxlength="80" autocomplete="off"></label>
      <label>Slug <input name="slug" value="${v.slug ?? ""}" required pattern="[a-z0-9][a-z0-9\\-]{1,47}" autocomplete="off"><small class="muted">Lowercase letters, digits and hyphens: the first part of its URLs.</small></label>
      <label>First admin's email <input type="email" name="email" value="${v.email ?? ""}" required autocomplete="off"></label>
      ${o.email ? html`<label class="check"><input type="checkbox" name="send_email" value="1" checked> Email them the invite link</label>` : ""}
      <button type="submit" class="primary">Create tenant</button>
    </form>` : html`<p class="muted">Set <code>DEFAULT_TENANT_SLUG</code> on the server first, so it knows which tenant its own sign-in and old URLs belong to.</p>`}
  </section>
</div>`;
}

/** A link just made: emailed (url left out), or shown once to copy, with why the email failed if it did. */
export interface ShownLink { email: string; purpose: LinkPurpose; url?: string; emailed?: boolean; emailError?: string }

function shownLink(l: ShownLink): SafeHtml {
  if (l.emailed || !l.url) return html`<div class="flash" role="status">${l.purpose === "reset" ? "Password reset" : "Invite"} link emailed to ${l.email}. It works once, for 72 hours.</div>`;
  return html`<div class="token-new stack" role="status">
  ${l.emailError ? html`<span>${l.emailError} Send the link yourself instead.</span>` : ""}
  <strong>${l.purpose === "reset" ? "Password reset" : "Invite"} link for ${l.email}. Copy it now: it won't be shown again.</strong>
  <span class="muted">Send it to them privately. It works once, for 72 hours.</span>
  <div class="snippet-head"><span class="muted">Link</span><button type="button" data-copy="#new-link">Copy</button></div>
  <pre><code id="new-link">${l.url}</code></pre>
</div>`;
}

export function tenantPage(o: {
  tenant: Tenant; admins: Admin[]; projects: number; csrf: string; isDefault: boolean; serverKeycloak: boolean; publicUrl: string;
  events: PlatformAuditEvent[]; link?: ShownLink; errors?: string[]; values?: { name?: string; slug?: string };
  /** The server can send email. */
  email: boolean;
  /** From the extensions: a section after the details. */
  section?: SafeHtml;
}): SafeHtml {
  const t = o.tenant;
  const id = String(t.id);
  const active = t.disabled_at === null;
  const v = o.values ?? {};
  const method = signInLabel(t, o.isDefault, o.serverKeycloak);
  return html`
<div class="page-head"><div><a href="/platform" class="muted small">← Tenants</a><h1>${t.name}</h1></div></div>
${o.link ? shownLink(o.link) : ""}
${errorList(o.errors)}
<section class="card">
  <dl class="facts">
    <dt>Dashboard</dt><dd><a href="/${t.slug}/">${o.publicUrl}/${t.slug}/</a>${o.isDefault ? html` <span class="muted small">(the default tenant, DEFAULT_TENANT_SLUG)</span>` : ""}</dd>
    <dt>Status</dt><dd>${active ? "Active" : html`Disabled since ${isoTime(t.disabled_at)}`}</dd>
    <dt>Sign-in</dt><dd>${method}</dd>
    <dt>Projects</dt><dd>${String(o.projects)}</dd>
    <dt>Created</dt><dd>${isoTime(t.created_at)}</dd>
  </dl>
</section>
${o.section ?? ""}

<section class="card stack">
  <h2>Admins</h2>
  ${o.admins.length ? html`<table class="table">
    <thead><tr><th>Admin</th><th>Status</th><th>Last sign-in</th></tr></thead>
    <tbody>${o.admins.map((a) => html`<tr><td>${a.name ? html`${a.name}<br><span class="muted">${a.email}</span>` : a.email}</td>
      <td>${a.disabled_at !== null ? html`<span class="badge draft">Disabled</span>` : html`<span class="badge live">Active</span>`}</td><td>${isoTime(a.last_login_at)}</td></tr>`)}</tbody>
  </table>` : html`<p class="muted">No admins.</p>`}
  <details>
    <summary>Break-glass: get an admin back in</summary>
    <form method="post" action="/platform/tenants/${id}/break-glass" class="stack" data-confirm="Switch this tenant to email and password and create a link for this admin? Everyone in the tenant is signed out.">
      ${csrfField(o.csrf)}
      <p class="muted">For when the tenant's sign-in provider is broken or nobody can get in. The tenant switches to email and password (if it isn't already), everyone is signed out, and you get a one-time link for the admin you choose (re-enabled if disabled). New admins can be added this way too.</p>
      <label class="check"><input type="checkbox" name="revoke_tokens" value="1" checked> Also revoke every API token in this tenant (for when an account may be compromised)</label>
      <label>Admin <select name="admin">${o.admins.map((a) => html`<option value="${String(a.id)}">${a.email}</option>`)}<option value="new">Someone new…</option></select></label>
      <label>New admin's email <input type="email" name="email" autocomplete="off"><small class="muted">Only with "Someone new".</small></label>
      ${o.email ? html`<label class="check"><input type="checkbox" name="send_email" value="1"> Email the link to them <small class="muted">(not if their mailbox is behind the same broken sign-in)</small></label>` : ""}
      <button type="submit" class="danger">Switch to passwords and create link</button>
    </form>
  </details>
  ${o.isDefault && o.serverKeycloak && t.auth_mode !== null ? html`<form method="post" action="/platform/tenants/${id}/server-sign-in" class="inline" data-confirm="Sign this tenant in with the server's own sign-in again? Everyone in it is signed out.">${csrfField(o.csrf)}<button type="submit" class="small">Use the server's sign-in again</button></form>` : ""}
</section>

<section class="card stack">
  <h2>Rename</h2>
  <form method="post" action="/platform/tenants/${id}/rename" class="stack">
    ${csrfField(o.csrf)}
    <label>Name <input name="name" value="${v.name ?? t.name}" required maxlength="80"></label>
    <label>Slug <input name="slug" value="${v.slug ?? t.slug}" required ${o.isDefault ? "readonly" : ""}>
      <small class="muted">${o.isDefault ? "The default tenant's slug comes from DEFAULT_TENANT_SLUG." : `Changes every URL of this tenant: its dashboard, its MCP endpoint and the redirect URI registered at its sign-in provider, which its admins must update. The old URLs redirect for ${REDIRECT_DAYS} days.`}</small></label>
    <button type="submit">Save</button>
  </form>
</section>

<section class="card stack">
  <h2>${active ? "Disable" : "Enable"}</h2>
  <p class="muted">${active ? "Turns off its dashboard, MCP endpoint and widget feeds and signs its admins out. Nothing is deleted." : "Turns its dashboard, MCP endpoint and widgets back on."}</p>
  <form method="post" action="/platform/tenants/${id}/${active ? "disable" : "enable"}" class="inline" ${active ? html`data-confirm="Disable ${t.name}? Its widgets stop showing updates."` : ""}>${csrfField(o.csrf)}<button type="submit" class="${active ? "danger" : "primary"}">${active ? "Disable tenant" : "Enable tenant"}</button></form>
</section>

${o.isDefault ? "" : html`<section class="card stack">
  <h2>Delete</h2>
  <p class="muted">Deletes the tenant with all its projects, updates, admins, API tokens and audit log. It can't be undone; take a backup first.</p>
  <form method="post" action="/platform/tenants/${id}/delete" class="stack" data-confirm="Delete ${t.name} and everything in it?">
    ${csrfField(o.csrf)}
    <label><span>Type the slug, <code>${t.slug}</code>, to confirm</span> <input name="confirm" required autocomplete="off"></label>
    <button type="submit" class="danger">Delete tenant</button>
  </form>
</section>`}

<section class="card stack">
  <div class="page-head"><h2>Recent events</h2><a class="button small" href="/platform/audit?tenant=${id}">All</a></div>
  ${auditTable(o.events, false)}
</section>`;
}

const PLATFORM_LABELS: Record<string, string> = {
  "operator.signed_in": "Operator signed in",
  "operator.sign_in_failed": "Refused an operator sign-in",
  "tenant.created": "Created the tenant",
  "tenant.renamed": "Renamed the tenant",
  "tenant.disabled": "Disabled the tenant",
  "tenant.enabled": "Enabled the tenant",
  "tenant.deleted": "Deleted a tenant",
  "tenant.break_glass": "Break-glass: switched to passwords and created a link",
};

function auditTable(events: PlatformAuditEvent[], withTenant: boolean): SafeHtml {
  const who = (e: PlatformAuditEvent) => e.actor_label || (e.actor === "cli" ? "Command line" : e.actor === "system" ? "System" : e.actor);
  const detail = (e: PlatformAuditEvent) => Object.entries(e.detail).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");
  if (!events.length) return html`<p class="muted">Nothing recorded yet.</p>`;
  return html`<table class="table">
  <thead><tr><th>When</th>${withTenant ? html`<th>Tenant</th>` : ""}<th>Who</th><th>What</th><th>Details</th><th>IP</th></tr></thead>
  <tbody>${events.map((e) => html`<tr>
    <td>${isoTime(e.at)}</td>
    ${withTenant ? html`<td>${e.tenant_slug ? html`<a href="/platform/tenants/${String(e.tenant_id)}">${e.tenant_slug}</a>` : html`<span class="muted">platform</span>`}</td>` : ""}
    <td>${who(e)}${e.actor.startsWith("operator:") ? html` <span class="muted small">(operator)</span>` : ""}</td>
    <td>${PLATFORM_LABELS[e.action] ?? AUDIT_LABELS[e.action] ?? e.action}</td>
    <td class="muted small">${detail(e)}</td>
    <td class="muted small mono">${e.ip ?? ""}</td>
  </tr>`)}</tbody>
</table>`;
}

export function platformAuditPage(o: { events: PlatformAuditEvent[]; tenant?: Tenant; platformOnly?: boolean }): SafeHtml {
  return html`
<div class="page-head"><div><a href="/platform" class="muted small">← Tenants</a><h1>Audit log${o.tenant ? html`: ${o.tenant.name}` : o.platformOnly ? ": operators" : ""}</h1></div>
  <div class="row-actions"><a class="button small" href="/platform/audit">Everything</a><a class="button small" href="/platform/audit?platform=1">Operators only</a></div></div>
<p class="muted">Newest first, the last ${String(o.events.length)} events. Events are kept for 400 days; a deleted tenant's own events go with it, its deletion stays here.</p>
${auditTable(o.events, !o.tenant)}`;
}
