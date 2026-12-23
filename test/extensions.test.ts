import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { loadExtensions, type Extensions, type Limited } from "../src/extensions.js";
import { OidcLoginError } from "../src/security/oidc.js";
import { provisionOidcAdmin } from "../src/security/provision.js";
import { html } from "../src/views/html.js";
import { formCsrfFrom, loggedIn, makeEntry, makeProject, ORIGIN, testApp, type TestApp } from "./helpers.js";

const APP = "https://app.example.com";
const ANON = "anonANONanonANON1234";
const REASON = "Your plan doesn't include that. Upgrade on the Billing page.";

/** Extensions that refuse every limited action, and record widget feed requests. */
function planned(o: { branding?: string } = {}) {
  const feeds: [number, string | null][] = [];
  const ext: Extensions = {
    limit: () => REASON,
    widgetBranding: () => ({ url: o.branding ?? "https://changelogalert.com/?ref=widget" }),
    onWidgetFeed: (tenantId, userKey) => { feeds.push([tenantId, userKey]); },
    landing: (_req, res) => void res.type("text").send("pricing page"),
    routes: (app) => { app.get("/signup", (_req, res) => void res.type("text").send("sign up here")); },
    dashboard: {
      nav: () => [{ label: "Billing", path: "/billing" }],
      reauth: { billing: "/billing", evil: "//evil.example" },
      formActionOrigins: ["https://billing.example/portal", "http://plain.example", "not a url"],
      routes: (r, h) => {
        r.get("/billing", (req, res) => h.render(req, res, "Billing", html`<h1>Billing for ${h.repos(res).tenant.name}</h1><p>${h.admin(res).email}</p><form id="portal" method="post"><input type="hidden" name="_csrf" value="${h.csrf(req, res)}"></form>`));
        r.post("/billing/portal", h.requireRecentSignIn("billing"), (req, res) => { h.audit(req, res, "billing.portal"); res.redirect(303, "https://billing.example/portal"); });
      },
    },
  };
  return { ext, feeds };
}

const feed = (t: TestApp, key: string) => request(t.app).post(`/api/v1/widget/${key}/feed`).set("Origin", APP).send({ anonymousId: ANON });

test("extensions: without any, nothing is limited and the widget has no Powered by", async () => {
  const t = testApp();
  const p = makeProject(t);
  t.repos.projects.update(p.id, { ...p, customCss: ".cla-title { color: red; }" });
  const res = await feed(t, p.publicKey);
  assert.equal(res.status, 200);
  assert.equal(res.body.poweredBy, undefined);
  assert.match(res.body.customCss, /color: red/);
  assert.equal((await request(t.app).get("/signup")).status, 404);
});

test("extensions: the plan refuses creating projects, collections and admins in the dashboard", async () => {
  const { ext } = planned();
  const t = testApp({}, { extensions: ext });
  const { agent, csrf } = await loggedIn(t);
  const before = t.repos.projects.list().length;
  const post = (path: string, body: object) => agent.post(path).type("form").set("Origin", ORIGIN).send({ _csrf: csrf, ...body });

  let res = await post("/org/projects", { name: "Second", slug: "second" });
  assert.equal(res.status, 400);
  assert.match(res.text, /Upgrade on the Billing page/);
  assert.equal(t.repos.projects.list().length, before);

  res = await post("/org/collections", { name: "All", slug: "all" });
  assert.equal(res.status, 400);
  assert.match(res.text, /Upgrade on the Billing page/);
  assert.equal(t.repos.collections.list().length, 0);

  res = await post("/org/admins", { email: "new@example.com" });
  assert.equal(res.status, 400);
  assert.match(res.text, /Upgrade on the Billing page/);
  assert.equal(t.repos.admins.byEmail("new@example.com"), undefined);
});

test("extensions: new custom CSS and audiences are refused, ones already saved can stay", async () => {
  const { ext } = planned();
  const t = testApp({}, { extensions: ext });
  const { agent, csrf } = await loggedIn(t);
  const p = makeProject(t);
  const settings = (customCss: string) => agent.post(`/org/projects/${p.id}/settings`).type("form").set("Origin", ORIGIN).send({
    _csrf: csrf, name: "Acme", slug: p.slug, allowedOrigins: APP, customCss,
  });
  let res = await settings(".cla-title { color: red; }");
  assert.equal(res.status, 400);
  assert.match(res.text, /Custom CSS: Your plan doesn&#39;t include that|Custom CSS: Your plan doesn't include that/);
  assert.equal(t.repos.projects.byId(p.id)!.customCss, "");
  // Saved before the plan changed: saving the page again keeps it, and it can be removed.
  t.repos.projects.update(p.id, { ...t.repos.projects.byId(p.id)!, customCss: ".cla-title { color: red; }" });
  assert.equal((await settings(".cla-title { color: red; }")).status, 303);
  assert.equal((await settings("")).status, 303);

  const entry = (body: object, id = "") => agent.post(`/org/projects/${p.id}/entries${id}`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: csrf, title: "For pro users", summary: "", body_md: "", category: "new", action: "publish", ...body });
  res = await entry({ audience: "plan is pro" });
  assert.equal(res.status, 400);
  assert.match(res.text, /Upgrade on the Billing page/);
  assert.equal((await entry({ audience: "" })).status, 303);

  // An update that already has an audience can still be edited, keeping it, but not given another.
  const id = makeEntry(t, p.id, { title: "Old" });
  t.repos.entries.update(p.id, id, { ...t.repos.entries.byId(p.id, id)!, audience: { match: "all", rules: [{ attr: "plan", op: "is", value: "pro" }] } });
  assert.equal((await entry({ title: "Old, edited", audience: "plan is pro" }, `/${id}`)).status, 303);
  assert.equal(t.repos.entries.byId(p.id, id)!.title, "Old, edited");
  assert.equal((await entry({ audience: "plan is team" }, `/${id}`)).status, 400);

  const imp = await agent.post(`/org/projects/${p.id}/import`).set("Origin", ORIGIN).set("X-CSRF-Token", csrf).send({ file: {
    format: "changelog-alert/updates", version: 1, updates: [{ title: "Targeted", audience: { rules: [{ attribute: "plan", op: "is", value: "pro" }] } }],
  } });
  assert.equal(imp.status, 400);
  assert.match(imp.body.errors[0], /Some updates have an audience\. Your plan/);
});

test("extensions: the audit log and the tenant's own sign-in provider can be refused", async () => {
  const { ext } = planned();
  const t = testApp({ ENCRYPTION_KEY: randomBytes(32).toString("base64") }, { extensions: ext });
  const { agent, csrf } = await loggedIn(t);
  const audit = await agent.get("/org/audit");
  assert.equal(audit.status, 403);
  assert.match(audit.text, /Upgrade on the Billing page/);
  const res = await agent.post("/org/settings/sign-in").type("form").set("Origin", ORIGIN).send({
    _csrf: csrf, preset: "keycloak", issuer: "https://id.example.com/realms/x", client_id: "c", client_secret: "s",
  });
  assert.equal(res.status, 403);
  assert.match(res.text, /Upgrade on the Billing page/);
  assert.equal(t.tenants.bySlug("org")!.oidc_pending, null);
});

test("extensions: MCP gets the same refusals as the dashboard", async () => {
  const { ext } = planned();
  const t = testApp({}, { extensions: ext });
  const p = makeProject(t);
  const admin = t.repos.admins.byId(t.repos.admins.create("admin@example.com", "unused"))!;
  const { token } = t.repos.apiTokens.create(admin.id, "test", "write", 30);
  let n = 0;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await request(t.app).post("/org/mcp").set("Accept", "application/json, text/event-stream").set("Authorization", `Bearer ${token}`)
      .send({ jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } });
    const res = r.body.result as { isError?: boolean; content: { text: string }[] };
    return { isError: !!res.isError, text: res.content[0]!.text };
  };
  const before = t.repos.projects.list().length;
  let r = await tool("create_project", { name: "Second", slug: "second" });
  assert.equal(r.isError, true);
  assert.match(r.text, /Upgrade on the Billing page/);
  assert.equal(t.repos.projects.list().length, before);

  r = await tool("update_project", { project: p.slug, custom_css: ".cla-title { color: red; }" });
  assert.equal(r.isError, true);
  assert.match(r.text, /custom_css: Your plan/);

  const audience = { match: "all", rules: [{ attribute: "plan", op: "is", value: "pro" }] };
  r = await tool("create_change", { project: p.slug, title: "Pro reports", audience });
  assert.equal(r.isError, true);
  assert.match(r.text, /Upgrade on the Billing page/);
  assert.equal((await tool("create_change", { project: p.slug, title: "For everyone" })).isError, false);
});

test("extensions: signing in with a provider can't add an admin past the plan, but existing admins still get in", () => {
  const t = testApp();
  const refuse = { refuse: (what: Limited) => (what === "admin.add" ? REASON : undefined) };
  const id = (sub: string, email: string) => ({ subject: `https://kc ${sub}`, email, emailVerified: true, name: email, roles: [], idToken: undefined, claims: {}, claimSources: [] });
  assert.throws(() => provisionOidcAdmin(t.repos.admins, id("1", "new@example.com"), refuse), (e) => e instanceof OidcLoginError && e.status === 403 && /Upgrade/.test(e.message));
  assert.equal(t.repos.admins.byEmail("new@example.com"), undefined);
  const known = provisionOidcAdmin(t.repos.admins, id("2", "known@example.com"));
  assert.equal(provisionOidcAdmin(t.repos.admins, id("2", "known@example.com"), refuse).id, known.id);
});

test("extensions: limits are per tenant", async () => {
  let beta = -1;
  const { ext } = planned();
  const t = testApp({}, { extensions: { ...ext, limit: (tenantId, what) => (tenantId === beta ? ext.limit!(tenantId, what) : undefined) } });
  beta = t.tenants.create("beta", "Beta");
  const org = await loggedIn(t);
  const res = await org.agent.post("/org/projects").type("form").set("Origin", ORIGIN).send({ _csrf: org.csrf, name: "Second", slug: "second" });
  assert.equal(res.status, 303);
  const b = await loggedIn(t, "admin@example.com", "beta");
  const refused = await b.agent.post("/beta/projects").type("form").set("Origin", ORIGIN).send({ _csrf: b.csrf, name: "Second", slug: "second" });
  assert.equal(refused.status, 400);
});

test("extensions: the widget gets Powered by and loses custom CSS on a plan without it; feeds are reported", async () => {
  const { ext, feeds } = planned();
  const t = testApp({}, { extensions: ext });
  const p = makeProject(t);
  t.repos.projects.update(p.id, { ...p, customCss: ".cla-title { color: red; }" });
  makeEntry(t, p.id);
  const res = await feed(t, p.publicKey);
  assert.equal(res.status, 200);
  assert.equal(res.body.poweredBy, "https://changelogalert.com/?ref=widget");
  assert.equal(res.body.customCss, "");
  assert.equal(res.body.entries.length, 1);
  assert.deepEqual(feeds, [[p.tenantId, `a:${ANON}`]]);
  // The settings preview shows what users will see.
  const { agent } = await loggedIn(t);
  const preview = await agent.get(`/org/api/preview/${p.id}/feed`);
  assert.equal(preview.body.poweredBy, "https://changelogalert.com/?ref=widget");
  assert.equal(preview.body.customCss, "");
});

test("extensions: a Powered by link that isn't https is dropped, and a failing feed hook doesn't break the feed", async () => {
  const { ext } = planned({ branding: "javascript:alert(1)" });
  const t = testApp({}, { extensions: { ...ext, onWidgetFeed: () => { throw new Error("boom"); } } });
  const p = makeProject(t);
  const err = console.error;
  console.error = () => {};
  try {
    const res = await feed(t, p.publicKey);
    assert.equal(res.status, 200);
    assert.equal(res.body.poweredBy, undefined);
  } finally { console.error = err; }
});

test("extensions: landing page, routes, and dashboard pages with nav and re-authentication", async () => {
  const { ext } = planned();
  const t = testApp({}, { extensions: ext });
  assert.equal((await request(t.app).get("/")).text, "pricing page");
  assert.equal((await request(t.app).get("/signup")).text, "sign up here");
  // Dashboard pages need a signed-in admin.
  const anon = await request(t.app).get("/org/billing");
  assert.equal(anon.status, 303);
  assert.match(String(anon.headers.location), /\/org\/login/);

  const { agent } = await loggedIn(t);
  const projects = await agent.get("/org/projects");
  assert.match(projects.text, /<a href="\/org\/billing">Billing<\/a>/);
  const billing = await agent.get("/org/billing");
  assert.equal(billing.status, 200);
  assert.match(billing.text, /<h1>Billing for [^<]+<\/h1><p>admin@example.com<\/p>/);
  assert.match(billing.text, new RegExp(`<form id="portal" method="post"><input type="hidden" name="_csrf" value="${formCsrfFrom(billing.text)}">`)); // the same token as the page's own forms
  const portal = await agent.post("/org/billing/portal").type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(billing.text) });
  assert.equal(portal.status, 303);
  assert.equal(portal.headers.location, "https://billing.example/portal");
  // The redirect is allowed by the page's CSP (form-action), as an origin; others aren't added.
  assert.match(String(billing.headers["content-security-policy"]), /form-action 'self' https:\/\/billing\.example;/);
  assert.doesNotMatch(String(billing.headers["content-security-policy"]), /plain\.example|not a url/);
  assert.ok(t.repos.audit.list(10).some((e) => e.action === "billing.portal"));
  // CSRF still applies to extension pages.
  assert.equal((await agent.post("/org/billing/portal").type("form").set("Origin", ORIGIN).send({ _csrf: "nope" })).status, 403);
  // A re-authentication key that would leave the site is dropped.
  assert.match((await agent.get("/org/login?reauth=billing")).text, /name="reauth" value="billing"/);
  assert.doesNotMatch((await agent.get("/org/login?reauth=evil")).text, /value="evil"/);
});

test("loadExtensions: none without the folder; the factory gets the database and config; a wrong export is refused", async () => {
  const t = testApp();
  const ctx = { db: t.db, config: t.config };
  const dir = mkdtempSync(join(tmpdir(), "cla-ext-"));
  try {
    const url = pathToFileURL(`${dir}/`);
    assert.equal(await loadExtensions(ctx, url), undefined);

    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    writeFileSync(join(dir, "index.js"), `export default async ({ db, config }) => ({
      limit: () => "from " + config.publicUrl + " " + typeof db.prepare,
    });`);
    const ext = await loadExtensions(ctx, url);
    assert.equal(ext?.limit?.(1, "project.create"), `from ${t.config.publicUrl} function`);

    const bad = mkdtempSync(join(tmpdir(), "cla-ext-"));
    try {
      writeFileSync(join(bad, "package.json"), '{"type":"module"}');
      writeFileSync(join(bad, "index.js"), "export default { limit: () => 'x' };");
      await assert.rejects(loadExtensions(ctx, pathToFileURL(`${bad}/`)), /must export a default function/);
    } finally {
      rmSync(bad, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dashboard notice: shown to signed-in admins on every page, escaped; not on the sign-in page", async () => {
  const t = testApp({}, { extensions: { dashboard: { notice: (tenant) => `${tenant.name}: 85% of this month's <users>.` } } });
  assert.doesNotMatch((await request(t.app).get("/org/login")).text, /class="notice"/);
  const { agent } = await loggedIn(t);
  for (const path of ["/org/projects", "/org/admins"]) {
    const page = await agent.get(path);
    assert.match(page.text, /<div class="notice" role="status">[^<]*85% of this month&#39;s &lt;users&gt;\.<\/div>/, path);
  }
});

test("public page footer links: shown on list and update pages, only https: and mailto:, escaped", async () => {
  const t = testApp({}, { extensions: { publicPage: { footerLinks: (tenant, pageUrl) => [
    { label: "Report abuse", href: `mailto:abuse@example.com?subject=${encodeURIComponent(`Abuse report: ${pageUrl}`)}` },
    { label: "Terms <b>", href: "https://example.com/terms" },
    { label: "Bad", href: "javascript:alert(1)" },
    { label: `Tenant ${tenant.slug}`, href: "http://example.com/plain-http" },
  ] } } });
  const p = makeProject(t);
  t.repos.projects.update(p.id, { ...t.repos.projects.byId(p.id)!, publicPage: true });
  const id = makeEntry(t, p.id);
  const list = await request(t.app).get(`/org/changelog/${p.slug}`);
  assert.equal(list.status, 200);
  assert.match(list.text, /<footer class="site"><a href="mailto:abuse@example.com\?subject=Abuse%20report%3A%20http%3A%2F%2Flocalhost%3A4000%2Forg%2Fchangelog%2Facme-[a-z0-9]+" rel="noopener nofollow">Report abuse<\/a>/);
  assert.match(list.text, /Terms &lt;b&gt;/);
  assert.doesNotMatch(list.text, /javascript:|plain-http/);
  const entry = await request(t.app).get(`/org/changelog/${p.slug}/${id}`);
  assert.match(entry.text, new RegExp(`Abuse%20report%3A%20.*%2F${id}"`));
  // Without the extension there's no footer.
  const plain = testApp();
  const q = makeProject(plain);
  plain.repos.projects.update(q.id, { ...plain.repos.projects.byId(q.id)!, publicPage: true });
  assert.doesNotMatch((await request(plain.app).get(`/org/changelog/${q.slug}`)).text, /<footer/);
});

test("first run: an empty workspace shows the steps, and a new project lists what's next until someone has seen an update", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  for (const p of t.repos.projects.list()) t.repos.projects.delete(p.id);
  const empty = await agent.get("/org/projects");
  assert.match(empty.text, /No projects yet\.<\/strong>/);
  assert.match(empty.text, /Allowed origins<\/strong>/);
  const created = await agent.post("/org/projects").type("form").set("Origin", ORIGIN).send({ _csrf: csrf, name: "First", slug: "first" });
  assert.equal(created.status, 303);
  assert.match(created.headers.location!, /\/projects\/\d+\?ok=project-created$/);
  const home = created.headers.location!.split("?")[0]!;
  const fresh = await agent.get(created.headers.location!);
  assert.match(fresh.text, /Project created\./);
  assert.match(fresh.text, /Getting started/);
  assert.match(fresh.text, new RegExp(`href="${home}/entries/new">Publish your first update</a>`));
  assert.match(fresh.text, new RegExp(`href="${home}/settings#allowed-origins"`));
  assert.doesNotMatch(fresh.text, /class="step-done"/);

  // Publishing says what's next: the allowed origins, then the snippet.
  const publish = (title: string) => agent.post(`${home}/entries`).type("form").set("Origin", ORIGIN).send({ _csrf: csrf, title, summary: "", body_md: "", category: "new", action: "publish" });
  const one = await publish("One");
  const notice = async (url: string) => /<div class="flash" role="status">(.*?)<\/div>/s.exec((await agent.get(url)).text)![1]!;
  assert.match(await notice(one.headers.location!), new RegExp(`^Published\\. .*settings#preview.*settings#allowed-origins">add it to your app</a>`));
  const p = t.repos.projects.list().find((x) => x.slug === "first")!;
  t.repos.projects.update(p.id, { ...p, allowedOrigins: ["https://app.example.com"] });
  assert.match(await notice(one.headers.location!), new RegExp(`${home}/embed">add it to your app</a>`));
  assert.match(await notice(`${home}/settings?ok=saved`), new RegExp(`^Changes saved\\. Next: <a href="${home}/embed">`));
  assert.equal((await agent.get(home)).text.match(/class="step-done"/g)?.length, 2);

  // Once someone has seen an update, the steps and the hint are gone.
  const seen = await request(t.app).post(`/api/v1/widget/${p.publicKey}/views`).set("Origin", "https://app.example.com")
    .send({ anonymousId: "a".repeat(20), ids: [Number(/entries\/(\d+)/.exec(one.headers.location!)![1])], kind: "seen" });
  assert.ok(seen.status < 300, `${seen.status} ${seen.text}`);
  assert.doesNotMatch((await agent.get(home)).text, /Getting started/);
  assert.equal(await notice(one.headers.location!), "Published.");
  assert.equal(await notice(`${home}/settings?ok=saved`), "Changes saved.");
});

test("extensions: additions to the built-in landing page, with unsafe links dropped", async () => {
  const ext: Extensions = {
    landingExtras: () => ({
      nav: [{ label: "Pricing", href: "/pricing" }, { label: "Evil", href: "//evil.example" }, { label: "Script", href: "javascript:alert(1)" }],
      actions: [{ label: "Start free", href: "/signup" }, { label: "See <plans>", href: "/pricing" }],
      sections: html`<section><h2>Plans</h2></section>`,
      footer: [{ label: "Terms", href: "/terms" }, { label: "Mail", href: "mailto:help@example.com" }, { label: "Back", href: "/\\evil.example" }],
    }),
  };
  const res = await request(testApp({}, { extensions: ext }).app).get("/");
  assert.equal(res.status, 200);
  assert.match(res.text, /<nav class="nav" aria-label="Site"><a href="\/pricing">Pricing<\/a><a href="\/login">Sign in<\/a><\/nav>/);
  assert.match(res.text, /<div class="actions"><a class="btn primary" href="\/signup">Start free<\/a><a class="btn" href="\/pricing">See &lt;plans&gt;<\/a><\/div>/);
  assert.match(res.text, /<section><h2>Plans<\/h2><\/section>\n<\/main>/);
  assert.match(res.text, /<div class="links"><a href="\/terms">Terms<\/a><a href="mailto:help@example.com">Mail<\/a><\/div><\/footer>/);
  assert.doesNotMatch(res.text, /evil\.example|javascript:/);
  assert.equal(res.headers["cache-control"], "public, max-age=300, no-transform");
  // The page's own stylesheet is still the one the CSP allows.
  const style = /<style>([\s\S]*?)<\/style>/.exec(res.text)![1]!;
  const { createHash } = await import("node:crypto");
  assert.ok(String(res.headers["content-security-policy"]).includes(`'sha256-${createHash("sha256").update(style).digest("base64")}'`));

  // Without additions, the page is as before.
  const plain = await request(testApp().app).get("/");
  assert.doesNotMatch(plain.text, /class="actions"|class="links"/);
});
