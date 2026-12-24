import type { Collection } from "../repo/collections.js";
import type { Project } from "../repo/projects.js";
import { html, trustedHtml, type SafeHtml } from "./html.js";
import { csrfField, errorList, fieldAttrs, fieldError, type FormError } from "./layout.js";
import type { GuideLink } from "./assistantPrompt.js";
import { embedSnippets } from "./pages.js";
import { tp } from "./paths.js";

/**
 * Collections: one widget for several projects' updates. Their settings, keys
 * and embed instructions are on one page; their look is a chosen project's.
 */

export interface CollectionValues {
  name: string; slug: string; projectIds: number[]; styleProjectId: number | null;
  allowedOrigins: string; requireIdentity: boolean; publicPage: boolean;
}

export function collectionsPage(o: { collections: Collection[]; projects: Project[]; csrf: string; errors?: string[]; values?: { name?: string; slug?: string } }): SafeHtml {
  const names = new Map(o.projects.map((p) => [p.id, p.name]));
  return html`
<div class="page-head"><div><a href="${tp(`/projects`)}" class="muted small">← Projects</a><h1>Collections</h1></div></div>
<p class="muted">A collection shows several projects' updates in one widget, with one unread count; each update is tagged with its project. It has its own key, so you embed it instead of the projects' own widgets.</p>
<div class="grid-2">
  <section>
    ${o.collections.length === 0
      ? html`<div class="card empty"><p>No collections yet.</p></div>`
      : html`<ul class="project-list">${o.collections.map((c) => html`
        <li class="card">
          <a href="${tp(`/collections/${c.id}`)}" class="project-link"><strong>${c.name}</strong> <span class="muted mono">${c.slug}</span></a>
          <span class="muted">${c.projectIds.length ? c.projectIds.map((id) => names.get(id) ?? "").join(", ") : "No projects yet"}</span>
        </li>`)}</ul>`}
  </section>
  <section class="card">
    <h2>New collection</h2>
    ${errorList(o.errors)}
    <form method="post" action="${tp(`/collections`)}" class="stack">
      ${csrfField(o.csrf)}
      <label>Name <input name="name" required maxlength="80" value="${o.values?.name ?? ""}"></label>
      <label>Slug <input name="slug" required maxlength="48" pattern="[a-z0-9][a-z0-9\\-]{1,47}" value="${o.values?.slug ?? ""}" data-slug-from="name">
        <small class="muted">Lowercase letters, digits and hyphens; not used by a project.</small></label>
      <button type="submit" class="primary">Create collection</button>
    </form>
  </section>
</div>`;
}

export function collectionPage(o: {
  collection: Collection; projects: Project[]; values: CollectionValues; errors?: FormError[]; csrf: string;
  publicUrl: string; publicBase: string; guides?: GuideLink[];
}): SafeHtml {
  const c = o.collection;
  const v = o.values;
  const chosen = new Set(v.projectIds);
  return html`
<div class="page-head"><div><a href="${tp(`/collections`)}" class="muted small">← Collections</a><h1>${c.name}</h1></div></div>
${errorList(o.errors)}
<form method="post" action="${tp(`/collections/${c.id}`)}" class="stack" id="collection-form">
  ${csrfField(o.csrf)}
  <section class="card stack">
    <h2>General</h2>
    <div class="row">
      <label>Name <input name="name" ${fieldAttrs(o.errors, "collection-name")} required maxlength="80" value="${v.name}">${fieldError(o.errors, "collection-name")}</label>
      <label>Slug <input name="slug" ${fieldAttrs(o.errors, "collection-slug")} required maxlength="48" pattern="[a-z0-9][a-z0-9\\-]{1,47}" value="${v.slug}">${fieldError(o.errors, "collection-slug")}</label>
    </div>
  </section>

  <section class="card stack">
    <h2>Projects</h2>
    ${o.projects.length === 0 ? html`<p class="muted">This tenant has no projects yet.</p>` : html`
    <div class="check-list">${o.projects.map((p) => html`
      <label class="check"><input type="checkbox" name="projects" value="${p.id}" ${chosen.has(p.id) ? trustedHtml("checked") : ""}><span>${p.name} <small class="muted mono">${p.slug}</small></span></label>`)}
    </div>
    <label>Look <small class="muted">The widget's theme and texts come from one project's Settings &amp; style.</small>
      <select name="styleProjectId">
        <option value="">Default look</option>
        ${o.projects.map((p) => html`<option value="${p.id}" ${v.styleProjectId === p.id ? trustedHtml("selected") : ""}>${p.name}</option>`)}
      </select></label>`}
    <p class="muted small">Seen, opened and click counts stay with each update's project. Read state is shared: an update a user has read in one widget is read in the other, as long as your app gives them the same user id.</p>
  </section>

  <section class="card stack" id="public-page">
    <h2>Public page</h2>
    <label class="check"><input type="checkbox" name="publicPage" value="1" ${v.publicPage ? trustedHtml("checked") : ""}>
      <span>Publish a public changelog page and RSS feed <small class="muted">Anyone with the link can read the live updates of these projects, even those whose own public page is off. Drafts, scheduled and ended updates, and those with an audience, stay private.</small></span></label>
    ${c.publicPage ? html`<div class="kv"><span>Page</span><a href="${o.publicBase}/${c.slug}" class="mono" target="_blank" rel="noopener">${o.publicBase}/${c.slug}</a></div>
    <div class="kv"><span>RSS</span><a href="${o.publicBase}/${c.slug}/rss.xml" class="mono" target="_blank" rel="noopener">${o.publicBase}/${c.slug}/rss.xml</a></div>` : ""}
  </section>

  <section class="card stack" id="security">
    <h2>Security</h2>
    <label>Allowed origins <small class="muted">One per line, e.g. <code>https://app.example.com</code> or <code>https://*.example.com</code>. Browsers on other sites are refused.</small>
      <textarea name="allowedOrigins" ${fieldAttrs(o.errors, "allowed-origins")} rows="3" class="mono" spellcheck="false" placeholder="https://app.example.com">${v.allowedOrigins}</textarea>${fieldError(o.errors, "allowed-origins")}</label>
    <label class="check"><input type="checkbox" name="requireIdentity" value="1" ${v.requireIdentity ? trustedHtml("checked") : ""}>
      <span>Require identity verification <small class="muted">Only users with a user hash made with this collection's identity secret can load the widget, and their attributes must be signed too. The projects' own settings don't apply to the collection's widget.</small></span></label>
  </section>

  <div class="row-actions start"><button type="submit" class="primary">Save</button></div>
</form>

<section class="card stack keys">
  <h2>Keys</h2>
  <div class="kv"><span>Public key</span><code class="mono">${c.publicKey}</code></div>
  <div class="kv"><span>Identity secret</span>
    <code class="mono secret" data-secret="${c.identitySecret}">••••••••••••••••••••</code>
    <button type="button" data-reveal>Reveal</button><button type="button" data-copy-secret>Copy</button>
  </div>
  <p class="muted small">This collection's own secret: sign user ids and attributes for its widget with it, not with a project's. Never put it in browser code.</p>
  <div class="row">
    <form method="post" action="${tp(`/collections/${c.id}/rotate-secret`)}" data-confirm="Rotate the identity secret? Existing user hashes stop working until your servers use the new secret.">
      ${csrfField(o.csrf)}<button type="submit">Rotate identity secret</button></form>
    <form method="post" action="${tp(`/collections/${c.id}/rotate-key`)}" data-confirm="Rotate the public key? Every embed snippet must be updated.">
      ${csrfField(o.csrf)}<button type="submit">Rotate public key</button></form>
  </div>
</section>

<h2 id="embed">Embed</h2>
${embedSnippets({ key: c.publicKey, allowedOrigins: c.allowedOrigins, settingsHref: `/collections/${c.id}#allowed-origins`, publicUrl: o.publicUrl, kind: "collection", requireIdentity: c.requireIdentity, guides: o.guides })}

<form method="post" action="${tp(`/collections/${c.id}/delete`)}" class="danger-zone row" data-confirm="Delete this collection? Its widget stops working; the projects and their updates stay.">
  ${csrfField(o.csrf)}
  <label>Type <code>${c.slug}</code> to delete this collection <input name="confirm" required autocomplete="off"></label>
  <button type="submit" class="danger">Delete collection</button>
</form>`;
}
