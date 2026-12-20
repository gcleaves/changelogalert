import { createHash } from "node:crypto";
/**
 * Tenant isolation. All tenants share one origin, so the browser sends every
 * tenant's cookies to every URL: these tests check that nothing of one tenant
 * (sessions, CSRF tokens, ids, API tokens, sign-in round trips) works in another.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { tenantSlugProblem } from "../src/repo/tenants.js";
import { hashPassword } from "../src/security/passwords.js";
import { startFakeKeycloak } from "./fake-keycloak.js";
import { loggedIn, makeEntry, makeProject, ORIGIN, PASSWORD, testApp, type TestApp } from "./helpers.js";

const ACCEPT = "application/json, text/event-stream";

let kc: Awaited<ReturnType<typeof startFakeKeycloak>>;
before(async () => { kc = await startFakeKeycloak(); });
after(async () => { await kc.close(); });

/** The test app's tenant "org" plus a second tenant "beta" with a project and an entry. */
function twoTenants(env: Record<string, string> = {}) {
  const t = testApp(env);
  const betaId = t.tenants.create("beta", "Beta");
  const beta = t.reposFor(t.tenants.byId(betaId)!);
  const bp = beta.projects.create("Beta app", "app");
  beta.projects.update(bp, { ...beta.projects.byId(bp)!, allowedOrigins: ["https://beta.example.com"] });
  const be = beta.entries.create(bp, null, {
    title: "Beta secret", summary: "", body_md: "", body_html: "<p>x</p>", category: "new", status: "published", published_at: Date.now() - 1000,
  });
  return { t, beta, betaProject: beta.projects.byId(bp)!, betaEntry: be };
}

/** The session id the sign-in set (login first clears any old one). */
const sid = (cookies: string[]) => cookies.map((c) => /^cla_sid_\d+=([^;]+)/.exec(c)?.[1]).find(Boolean)!;

test("tenancy: tenant slugs are validated and reserved names refused", () => {
  assert.equal(tenantSlugProblem("acme"), null);
  for (const bad of ["a", "-acme", "Acme", "ac_me", "a".repeat(49), "api", "assets", "login", "projects", "mcp", "platform", "healthz"]) {
    assert.ok(tenantSlugProblem(bad), bad);
  }
  const t = testApp();
  assert.throws(() => t.tenants.create("assets", "X"), /reserved/);
  assert.throws(() => t.tenants.create("org", "Again"), /UNIQUE/);
});

test("workspace finder: /login asks which workspace and remembers the last one", async () => {
  const { t, beta } = twoTenants();
  const page = await request(t.app).get("/login");
  assert.equal(page.status, 200);
  assert.match(page.text, /<form method="get" action="\/login"/);
  assert.match(page.text, /localhost:4000\//);
  // Names no workspace to a browser that hasn't signed in to one.
  assert.doesNotMatch(page.text, /\/org\b|\/beta\b|Beta|Continue to/);
  assert.equal(page.headers["set-cookie"], undefined);
  assert.equal(page.headers["cache-control"], "no-store, no-transform");
  assert.match(String(page.headers["content-security-policy"]), /default-src 'none'.*form-action 'self'/);

  // Typed or pasted addresses lead to the workspace's root (sign-in, or the dashboard).
  for (const typed of ["beta", "  Beta ", "/beta/projects", "http://localhost:4000/beta/login", "changelog.example.com/beta"]) {
    const r = await request(t.app).get("/login").query({ workspace: typed });
    assert.equal(r.status, 303, typed);
    assert.equal(r.headers.location, "/beta/", typed);
  }
  for (const typed of ["nope", "login", "platform", "", "//evil.example", "a"]) {
    const r = await request(t.app).get("/login").query({ workspace: typed });
    assert.equal(r.status, 404, typed);
    assert.match(r.text, /couldn't find that workspace/, typed);
  }
  const echoed = await request(t.app).get("/login").query({ workspace: `"><script>x</script>` });
  assert.equal(echoed.status, 404);
  assert.doesNotMatch(echoed.text, /<script/);
  assert.match(echoed.text, /value="&quot;&gt;&lt;script&gt;/);

  // Signing in remembers the workspace, by id, for 400 days; signing out keeps it.
  const { agent, cookies, csrf } = await loggedIn(t, "b@example.com", "beta");
  const ws = cookies.find((c) => c.startsWith("cla_ws="));
  assert.ok(ws, "sign-in sets the last-workspace cookie");
  assert.match(ws, new RegExp(`^cla_ws=${beta.tenant.id};`));
  assert.match(ws, /HttpOnly/);
  assert.match(ws, /SameSite=Lax/);
  assert.match(ws, /Max-Age=34560000/);
  await agent.post("/beta/logout").type("form").set("Origin", ORIGIN).send({ _csrf: csrf });
  const back = await agent.get("/login");
  assert.match(back.text, /<a class="button primary block" href="\/beta\/">Continue to Beta<\/a>/);

  // A renamed workspace keeps its id, so the link follows; old addresses still resolve.
  t.tenants.rename(beta.tenant.id, "gamma", "Gamma");
  assert.match((await agent.get("/login")).text, /href="\/gamma\/">Continue to Gamma/);
  assert.equal((await request(t.app).get("/login").query({ workspace: "beta" })).headers.location, "/gamma/");
  // Nothing for a disabled workspace, or a cookie that isn't a tenant id.
  t.tenants.setDisabled(beta.tenant.id, true);
  assert.doesNotMatch((await agent.get("/login")).text, /Continue to/);
  assert.equal((await request(t.app).get("/login").query({ workspace: "gamma" })).status, 404);
  assert.doesNotMatch((await request(t.app).get("/login").set("Cookie", "cla_ws=1 OR 1")).text, /Continue to/);

  // Each workspace's sign-in page points back to the finder.
  t.repos.admins.create("o@example.com", await hashPassword(PASSWORD));
  assert.match((await request(t.app).get("/org/login")).text, /Not your workspace\? <a href="\/login">Find yours<\/a>/);
});

test("tenancy: unknown and disabled tenants are 404; old URLs go to the default tenant", async () => {
  const { t, betaProject } = twoTenants();
  assert.equal((await request(t.app).get("/nope/login")).status, 404);
  assert.equal((await request(t.app).get("/nope/mcp")).status, 404);
  assert.equal((await request(t.app).get("/beta/login")).status, 200);

  t.db.prepare("UPDATE tenants SET disabled_at = ? WHERE slug = 'beta'").run(Date.now());
  assert.equal((await request(t.app).get("/beta/login")).status, 404);
  // A disabled tenant's widgets stop too.
  const feed = await request(t.app).post(`/api/v1/widget/${betaProject.publicKey}/feed`).set("Origin", "https://beta.example.com").send({ anonymousId: "anonANONanonANON1234" });
  assert.equal(feed.status, 404);

  for (const [from, to] of [["/login/oidc/callback?code=x", "/org/login/oidc/callback?code=x"], ["/projects/3/settings?x=1", "/org/projects/3/settings?x=1"], ["/account", "/org/account"]] as const) {
    const r = await request(t.app).get(from);
    assert.equal(r.status, 302, from);
    assert.equal(r.headers.location, to);
  }
  // The root is the public landing page, not a way into any tenant.
  const home = await request(t.app).get("/");
  assert.equal(home.status, 200);
  assert.match(home.text, /Tell your users what's new/);
  assert.doesNotMatch(home.text, /\/org\b|\/beta\b|<script/);
  assert.equal(home.headers["set-cookie"], undefined);
  const csp = String(home.headers["content-security-policy"]);
  assert.match(csp, /default-src 'none'/);
  const hash = /style-src '(sha256-[^']+)'/.exec(csp)![1]!;
  const css = /<style>([\s\S]*?)<\/style>/.exec(home.text)![1]!;
  assert.equal(`sha256-${createHash("sha256").update(css).digest("base64")}`, hash, "the CSP allows the page's own stylesheet");
  // The old MCP address explains where it went instead of redirecting a POST.
  const mcp = await request(t.app).post("/mcp").set("Accept", ACCEPT).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(mcp.status, 404);
  assert.match(mcp.body.error.message, /moved/);
  assert.match(mcp.body.error.message, /\/org\/mcp/);
});

test("tenancy: the same email and project slug can exist in two tenants as separate records", async () => {
  const { t, beta } = twoTenants();
  const a = t.repos.admins.create("same@example.com", await hashPassword(PASSWORD));
  const b = beta.admins.create("same@example.com", await hashPassword(PASSWORD));
  assert.notEqual(a, b);
  assert.equal(t.repos.admins.byId(b), undefined);
  t.repos.projects.create("App", "app");
  assert.equal(t.repos.projects.list().length, 1);
  assert.equal(beta.projects.list().length, 1);
  assert.notEqual(t.repos.projects.bySlug("app")!.publicKey, beta.projects.bySlug("app")!.publicKey);
});

test("tenancy: a session works only in its own tenant, even with its cookie renamed", async () => {
  const { t } = twoTenants();
  const { agent, cookies } = await loggedIn(t);
  assert.equal((await agent.get("/org/projects")).status, 200);
  const other = await agent.get("/beta/projects");
  assert.equal(other.status, 303);
  assert.equal(other.headers.location, "/beta/login");
  // Presenting org's session id under beta's cookie name doesn't help either.
  const betaTenant = t.tenants.bySlug("beta")!;
  const forged = await request(t.app).get("/beta/projects").set("Cookie", `cla_sid_${betaTenant.id}=${sid(cookies)}`);
  assert.equal(forged.status, 303);
  assert.equal(forged.headers.location, "/beta/login");
  // A non-tenant (wrongly scoped) session id is cleared, not trusted.
  assert.match(String(forged.headers["set-cookie"]), new RegExp(`cla_sid_${betaTenant.id}=;`));
});

test("tenancy: someone signed in to two tenants keeps two sessions, and each tenant's CSRF token works only there", async () => {
  const { t } = twoTenants();
  const org = await loggedIn(t, "a@example.com", "org");
  const beta = await loggedIn(t, "b@example.com", "beta", org.agent);
  const agent = org.agent;
  assert.equal((await agent.get("/org/projects")).status, 200);
  assert.equal((await agent.get("/beta/projects")).status, 200);
  assert.match((await agent.get("/beta/account")).text, /b@example\.com/);
  assert.doesNotMatch((await agent.get("/beta/account")).text, /a@example\.com/);

  const create = (tenant: string, csrf: string) =>
    agent.post(`/${tenant}/projects`).type("form").set("Origin", ORIGIN).send({ name: "New", slug: `new-${tenant}`, _csrf: csrf });
  assert.equal((await create("beta", org.csrf)).status, 403, "org's CSRF token is refused by beta");
  assert.equal((await create("org", beta.csrf)).status, 403, "beta's CSRF token is refused by org");
  assert.equal((await create("beta", beta.csrf)).status, 303);
  assert.ok(t.reposFor(t.tenants.bySlug("beta")!).projects.bySlug("new-beta"));
  assert.equal(t.repos.projects.bySlug("new-beta"), undefined);

  // Signing out of one tenant leaves the other signed in.
  await agent.post("/beta/logout").type("form").set("Origin", ORIGIN).send({ _csrf: beta.csrf });
  assert.equal((await agent.get("/beta/projects")).status, 303);
  assert.equal((await agent.get("/org/projects")).status, 200);
});

test("tenancy: another tenant's project, entry and admin ids are not found through this tenant's URLs", async () => {
  const { t, beta, betaProject: bp, betaEntry: be } = twoTenants();
  const { agent, csrf } = await loggedIn(t);
  const betaAdmin = beta.admins.create("victim@example.com", await hashPassword(PASSWORD));
  const post = (path: string, body: Record<string, string> = {}) =>
    agent.post(path).type("form").set("Origin", ORIGIN).send({ _csrf: csrf, ...body });

  for (const path of [`/org/projects/${bp.id}`, `/org/projects/${bp.id}/settings`, `/org/projects/${bp.id}/embed`,
    `/org/projects/${bp.id}/entries/new`, `/org/projects/${bp.id}/entries/${be}`, `/org/api/preview/${bp.id}/feed`,
    `/org/projects/${bp.id}/export`, `/org/projects/${bp.id}/import`]) {
    assert.equal((await agent.get(path)).status, 404, path);
  }
  for (const path of [`/org/projects/${bp.id}/settings`, `/org/projects/${bp.id}/rotate-secret`, `/org/projects/${bp.id}/rotate-key`,
    `/org/projects/${bp.id}/entries/${be}`, `/org/projects/${bp.id}/entries/${be}/delete`, `/org/projects/${bp.id}/entries`, `/org/projects/${bp.id}/entries/bulk`, `/org/projects/${bp.id}/delete`]) {
    assert.equal((await post(path, { name: "Pwned", slug: "pwned", title: "Pwned", action: "delete", ids: String(be) })).status, 404, path);
  }
  const imported = await agent.post(`/org/projects/${bp.id}/import`).set("Origin", ORIGIN).set("X-CSRF-Token", csrf)
    .send({ file: { format: "changelog-alert/updates", version: 1, updates: [{ title: "Pwned" }] } });
  assert.equal(imported.status, 404);
  // Through this tenant's own project, another tenant's entry ids are ignored, and export picks none of them.
  assert.match((await post(`/org/projects/${makeProject(t).id}/entries/bulk`, { action: "export", ids: String(be) })).headers.location!, /ok=bulk-none$/);
  const own = makeProject(t);
  for (const action of ["draft", "show-again", "delete"]) {
    assert.match((await post(`/org/projects/${own.id}/entries/bulk`, { action, ids: String(be) })).headers.location!, /&n=0&skip=1$/, action);
  }
  await post(`/org/admins/${betaAdmin}/delete`);

  // Nothing of beta's changed.
  const after = beta.projects.byId(bp.id)!;
  assert.equal(after.name, "Beta app");
  assert.equal(after.publicKey, bp.publicKey);
  assert.equal(after.identitySecret, bp.identitySecret);
  assert.equal(beta.entries.byId(bp.id, be)!.title, "Beta secret");
  assert.equal(beta.entries.byId(bp.id, be)!.status, "published");
  assert.equal(beta.entries.byId(bp.id, be)!.shown_again_at, null);
  assert.equal(beta.entries.listForAdmin(bp.id).length, 1);
  assert.ok(beta.admins.byId(betaAdmin));
  // And the scoped repositories refuse even when called directly.
  assert.throws(() => t.repos.entries.create(bp.id, null, { title: "x", summary: "", body_md: "", body_html: "", category: "new", status: "draft", published_at: null }), /not one of this tenant's projects/);
  t.repos.entries.delete(bp.id, be);
  assert.deepEqual(t.repos.entries.deleteMany(bp.id, [be]), []);
  assert.deepEqual(t.repos.entries.unpublishMany(bp.id, [be]), []);
  t.repos.projects.delete(bp.id);
  assert.ok(beta.projects.byId(bp.id));
  assert.ok(beta.entries.byId(bp.id, be));
  assert.doesNotMatch((await agent.get("/org/projects")).text, /Beta app/);
});

test("tenancy: an API token works only on its own tenant's MCP endpoint, which lists only that tenant's projects", async () => {
  const { t, beta } = twoTenants();
  makeProject(t);
  const admin = t.repos.admins.create("admin@example.com", "unused");
  const { token } = t.repos.apiTokens.create(admin, "test", "write", 30);
  const call = (tenant: string, body: object) =>
    request(t.app).post(`/${tenant}/mcp`).set("Accept", ACCEPT).set("Authorization", `Bearer ${token}`).send(body);

  const own = await call("org", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_projects", arguments: {} } });
  assert.equal(own.status, 200);
  const { projects } = JSON.parse(own.body.result.content[0].text) as { projects: { slug: string; dashboard_url: string }[] };
  assert.equal(projects.length, 1);
  assert.doesNotMatch(own.body.result.content[0].text, /Beta app/);
  assert.ok(projects[0]!.dashboard_url.startsWith(`${ORIGIN}/org/projects/`));

  const other = await call("beta", { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(other.status, 401);
  assert.match(String(other.headers["www-authenticate"]), /invalid_token/);
  // Another tenant's project can't be named by id or slug either.
  const bp = beta.projects.list()[0]!;
  for (const project of [String(bp.id), "app"]) {
    const r = await call("org", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_project", arguments: { project } } });
    assert.equal(r.body.result.isError, true, String(project));
  }
});

const KC = () => ({ OIDC_ISSUER_URL: kc.issuer, OIDC_CLIENT_ID: kc.clientId, OIDC_CLIENT_SECRET: kc.clientSecret, MCP_OAUTH_CLIENTS: "mcp-client" });

test("tenancy: Keycloak from the environment signs in the default tenant only; others use passwords", async () => {
  const { t } = twoTenants(KC());
  const user = { sub: "u-alice", email: "alice@acme.test", name: "Alice", accessRoles: { changelog: ["changelog-admin"] } };
  const agent = request.agent(t.app);
  const start = await agent.get("/org/login/oidc");
  assert.equal(start.status, 303);
  assert.equal(new URL(start.headers.location!).searchParams.get("redirect_uri"), `${ORIGIN}/org/login/oidc/callback`);
  const pending = /cla_oidc_\d+=([^;]+)/.exec(String(start.headers["set-cookie"]))![1]!;
  const callback = new URL(kc.authorize(start.headers.location!, user), ORIGIN);

  // beta has no Keycloak sign-in: a role holder can't become beta's admin,
  // not even by replaying org's callback with org's round-trip cookie renamed.
  const beta = t.tenants.bySlug("beta")!;
  assert.equal((await request(t.app).get("/beta/login/oidc")).status, 404);
  const replay = await request(t.app).get(`/beta/login/oidc/callback${callback.search}`).set("Cookie", `cla_oidc_${beta.id}=${pending}`);
  assert.equal(replay.status, 404);
  assert.equal(t.reposFor(beta).admins.count(), 0);
  const betaLogin = await request(t.app).get("/beta/login");
  assert.match(betaLogin.text, /type="password"/);
  assert.doesNotMatch(betaLogin.text, /login\/oidc/);

  // The callback under its own tenant works.
  assert.equal((await agent.get(`${callback.pathname}${callback.search}`)).status, 200);
  assert.ok(t.repos.admins.byEmail("alice@acme.test"));
  assert.match((await request(t.app).get("/org/login")).text, /href="\/org\/login\/oidc"/);
});

test("tenancy: MCP sign-in with Keycloak is offered and accepted on the default tenant only", async () => {
  const { t } = twoTenants(KC());
  const meta = await request(t.app).get("/.well-known/oauth-protected-resource/org/mcp");
  assert.equal(meta.status, 200);
  assert.equal(meta.body.resource, `${ORIGIN}/org/mcp`);
  assert.equal((await request(t.app).get("/.well-known/oauth-protected-resource/beta/mcp")).status, 404);

  const list = (slug: string, token?: string) => {
    const r = request(t.app).post(`/${slug}/mcp`).set("Accept", ACCEPT);
    if (token) r.set("Authorization", `Bearer ${token}`);
    return r.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  };
  assert.equal((await list("org")).headers["www-authenticate"], `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/org/mcp"`);
  assert.equal((await list("beta")).headers["www-authenticate"], 'Bearer realm="changelog-alert"');

  const token = await kc.accessToken({
    sub: "u-alice", email: "alice@acme.test", name: "Alice", azp: "mcp-client",
    aud: [kc.clientId], resource_access: { [kc.clientId]: { roles: ["changelog-admin"] } },
  });
  assert.equal((await list("org", token)).status, 200);
  assert.equal((await list("beta", token)).status, 401);
  assert.equal(t.reposFor(t.tenants.bySlug("beta")!).admins.count(), 0, "no beta admin is created for org's Keycloak user");
});

/* ------------------------------------------------------- link check -- */

/** Every URL a page points at: links, form actions, scripts, styles, refreshes. */
function urlsIn(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/\b(?:href|action|src)="([^"]*)"|content="0;url=([^"]*)"|name="base-path" content="([^"]*)"/g)) {
    out.push((m[1] ?? m[2] ?? m[3]!).replace(/&amp;/g, "&"));
  }
  return out;
}

async function crawl(t: TestApp, agent: ReturnType<typeof request.agent>, start: string[], tenant: string) {
  const seen = new Set<string>();
  const queue = [...start];
  const problems: string[] = [];
  while (queue.length) {
    const url = queue.shift()!;
    if (seen.has(url)) continue;
    seen.add(url);
    const res = await agent.get(url);
    if (res.status >= 400) problems.push(`${url} → ${res.status}`);
    if (!/html/.test(String(res.headers["content-type"]))) continue;
    for (const u of urlsIn(res.text)) {
      if (/^(?:https?:|mailto:|#|data:)/.test(u) || u === "") continue;
      if (u.startsWith("/assets/") || ["/widget.js", "/favicon.ico", "/favicon.svg", "/apple-touch-icon.png"].includes(u.split("?")[0]!)) continue;
      if (u === `/${tenant}`) continue; // base-path meta
      if (u === "/login") continue; // "Not your workspace?": the finder, outside every tenant
      if (!u.startsWith(`/${tenant}/`)) { problems.push(`${url} links outside its tenant: ${u}`); continue; }
      const path = u.split("#")[0]!;
      // Follow GET links only (forms are POSTs; logout would end the crawl).
      if (!seen.has(path) && !/\/(logout|delete|rotate-[a-z]+)$/.test(path) && !formOnly(res.text, u)) queue.push(path);
    }
  }
  return { seen, problems };
}
/** True when the URL only appears as a form action in this page (not followed as a GET). */
const formOnly = (page: string, u: string) => !page.includes(`href="${u}"`) && !page.includes(`content="0;url=${u}"`);

test("link check: every page of a tenant links only inside that tenant, and every link works", async () => {
  const { t } = twoTenants();
  const p = makeProject(t);
  makeEntry(t, p.id);
  const { agent } = await loggedIn(t);
  const { seen, problems } = await crawl(t, agent, ["/org/projects"], "org");
  assert.deepEqual(problems, []);
  for (const must of ["/org/projects", `/org/projects/${p.id}`, `/org/projects/${p.id}/settings`, `/org/projects/${p.id}/embed`,
    `/org/projects/${p.id}/entries/new`, "/org/admins", "/org/account"]) {
    assert.ok(seen.has(must), `crawl reached ${must}`);
  }
  // Signed-out pages too.
  const anon = request.agent(t.app);
  const out = await crawl(t, anon, ["/org/login"], "org");
  assert.deepEqual(out.problems, []);
  // Every form action on the main pages stays in the tenant.
  for (const page of ["/org/projects", `/org/projects/${p.id}/settings`, "/org/account", "/org/admins"]) {
    for (const m of (await agent.get(page)).text.matchAll(/action="([^"]+)"/g)) assert.ok(m[1]!.startsWith("/org/"), `${page}: ${m[1]}`);
  }
});
