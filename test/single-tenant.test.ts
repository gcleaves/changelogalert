import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { TenantRepo } from "../src/repo/tenants.js";
import { startFakeKeycloak, type FakeUser } from "./fake-keycloak.js";
import { csrfFrom, fakeMailer, formCsrfFrom, linkIn, makeProject, ORIGIN, PASSWORD, testApp, type TestApp } from "./helpers.js";
import { hashPassword } from "../src/security/passwords.js";

const ACCEPT = "application/json, text/event-stream";

let kc: Awaited<ReturnType<typeof startFakeKeycloak>>;
before(async () => { kc = await startFakeKeycloak(); });
after(async () => { await kc.close(); });

const single = (env: Record<string, string> = {}, opts: Parameters<typeof testApp>[1] = {}) => testApp({ SINGLE_TENANT: "true", ...env }, opts);

async function signedIn(t: TestApp, email = "admin@example.com") {
  if (!t.repos.admins.byEmail(email)) t.repos.admins.create(email, await hashPassword(PASSWORD));
  const agent = request.agent(t.app);
  const page = await agent.get("/login");
  assert.equal(page.status, 200);
  const res = await agent.post("/login").type("form").set("Origin", ORIGIN).send({ email, password: PASSWORD, _csrf: formCsrfFrom(page.text) });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.headers.location, "/projects");
  return agent;
}

test("single tenant: config", () => {
  assert.equal(loadConfig({}).singleTenant, false);
  assert.equal(loadConfig({ SINGLE_TENANT: "true" }).singleTenant, true);
  assert.equal(loadConfig({ SINGLE_TENANT: "0" }).singleTenant, false);
});

test("single tenant: the dashboard is at the root, with no tenant in its links", async () => {
  const t = single();
  assert.equal((await request(t.app).get("/")).headers.location, "/setup");
  const agent = await signedIn(t);
  assert.equal((await request(t.app).get("/")).headers.location, "/login");
  const login = await request(t.app).get("/login");
  assert.match(login.text, /action="\/login"/);
  assert.match(login.text, /<meta name="base-path" content="">/);

  const p = makeProject(t);
  const page = await agent.get("/projects");
  assert.equal(page.status, 200);
  assert.match(page.text, new RegExp(`href="/projects/${p.id}"`));
  assert.doesNotMatch(page.text, /href="\/org\//);
  // Forms and the dashboard's JSON endpoints work at the root too.
  const preview = await agent.post("/api/markdown-preview").set("Origin", ORIGIN).set("X-CSRF-Token", csrfFrom(page.text)).send({ source: "**hi**" });
  assert.equal(preview.status, 200);
  assert.match(preview.body.html, /<strong>hi<\/strong>/);
  assert.equal((await agent.get("/account")).status, 200);

  // Paths outside the dashboard are unchanged.
  assert.equal((await request(t.app).get("/healthz")).status, 200);
  assert.equal((await request(t.app).get("/widget.js")).status, 200);
});

test("single tenant: URLs with the tenant's slug go to the root; no operator console", async () => {
  const t = single({ OIDC_OPERATOR_ROLE: "platform-operator", OIDC_ISSUER_URL: kc.issuer, OIDC_CLIENT_ID: kc.clientId, OIDC_CLIENT_SECRET: kc.clientSecret });
  for (const [from, to] of [["/org", "/"], ["/org/", "/"], ["/org/projects?x=1", "/projects?x=1"], ["/org//evil.example", "/evil.example"], ["/org/\\evil.example", "/evil.example"]] as const) {
    const r = await request(t.app).get(from);
    assert.equal(r.status, 302, from);
    assert.equal(r.headers.location, to, from);
  }
  assert.equal((await request(t.app).post("/org/login").type("form").send({})).status, 307);
  const mcp = await request(t.app).post("/org/mcp").set("Accept", ACCEPT).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(mcp.status, 404);
  assert.match(mcp.body.error.message, new RegExp(`Use ${ORIGIN}/mcp\\.`));

  for (const path of ["/platform", "/platform/login"]) {
    assert.equal((await request(t.app).get(path)).status, 404, path);
  }
});

test("single tenant: MCP is at /mcp, and Keycloak's redirect URI and metadata have no tenant", async () => {
  const t = single({ OIDC_ISSUER_URL: kc.issuer, OIDC_CLIENT_ID: kc.clientId, OIDC_CLIENT_SECRET: kc.clientSecret, MCP_OAUTH_CLIENTS: "claude-mcp" });
  const start = await request(t.app).get("/login/oidc");
  assert.equal(start.status, 303);
  assert.equal(new URL(start.headers.location!).searchParams.get("redirect_uri"), `${ORIGIN}/login/oidc/callback`);

  // A full sign-in lands on the root dashboard.
  const alice: FakeUser = { sub: "u-alice", email: "alice@acme.test", name: "Alice", accessRoles: { changelog: ["changelog-admin"] } };
  const agent = request.agent(t.app);
  const s = await agent.get("/login/oidc");
  const back = await agent.get(kc.authorize(s.headers.location!, alice));
  assert.equal(back.status, 200, back.text);
  assert.match(back.text, /url=\/projects"/);

  const meta = await request(t.app).get("/.well-known/oauth-protected-resource/mcp");
  assert.equal(meta.status, 200);
  assert.equal(meta.body.resource, `${ORIGIN}/mcp`);
  assert.equal(meta.body.resource_documentation, `${ORIGIN}/account`);
  assert.equal((await request(t.app).get("/.well-known/oauth-protected-resource/org/mcp")).status, 404);

  const none = await request(t.app).post("/mcp").set("Accept", ACCEPT).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(none.status, 401);
  assert.equal(none.headers["www-authenticate"], `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);

  const token = await kc.accessToken({
    sub: "u-alice", email: "alice@acme.test", azp: "claude-mcp", aud: [kc.clientId],
    resource_access: { [kc.clientId]: { roles: ["changelog-admin"] } },
  });
  const ok = await request(t.app).post("/mcp").set("Accept", ACCEPT).set("Authorization", `Bearer ${token}`).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(ok.status, 200, ok.text);

  // API tokens too.
  const admin = t.repos.admins.byEmail("alice@acme.test")!;
  const api = t.repos.apiTokens.create(admin.id, "test", "read", 30);
  const viaToken = await request(t.app).post("/mcp").set("Accept", ACCEPT).set("Authorization", `Bearer ${api.token}`).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(viaToken.status, 200, viaToken.text);
});

test("single tenant: emailed links point at the root", async () => {
  const mail = fakeMailer();
  const t = single({ SMTP_HOST: "smtp.example.com", SMTP_FROM: "noreply@example.com" }, { mailer: mail });
  const agent = await signedIn(t);
  const page = await agent.get("/admins");
  const add = await agent.post("/admins").type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(page.text), email: "new@example.com", send_email: "1" });
  assert.equal(add.status, 201, add.text);
  const link = linkIn(mail.sent.at(-1)!.text)!;
  assert.match(link, new RegExp(`^${ORIGIN}/welcome/`));
  assert.equal((await request(t.app).get(new URL(link).pathname)).status, 200);
});

test("single tenant: refuses to start when it can't tell which tenant to serve", () => {
  const db = openDatabase(":memory:", { defaultTenant: { slug: "one", name: "One" } });
  const tenants = new TenantRepo(db);
  tenants.create("two", "Two");
  const env = { PUBLIC_URL: ORIGIN, DATABASE_PATH: ":memory:", SINGLE_TENANT: "true" } as NodeJS.ProcessEnv;
  assert.throws(() => createApp(loadConfig(env), db), /more than one tenant/);
  // Naming one works; the other stays in the database.
  const t = createApp(loadConfig({ ...env, DEFAULT_TENANT_SLUG: "two" }), db);
  assert.equal(t.primaryTenant()!.slug, "two");
  tenants.setDisabled(tenants.bySlug("two")!.id, true);
  assert.throws(() => createApp(loadConfig({ ...env, DEFAULT_TENANT_SLUG: "two" }), db), /is disabled/);
});

test("single tenant: /login is the sign-in page, with no workspace finder", async () => {
  const t = single();
  t.repos.admins.create("ws@example.com", await hashPassword(PASSWORD));
  const page = await request(t.app).get("/login");
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /Not your workspace|name="workspace"/);
  const agent = request.agent(t.app);
  const form = await agent.get("/login");
  const res = await agent.post("/login").type("form").set("Origin", ORIGIN).send({ email: "ws@example.com", password: PASSWORD, _csrf: formCsrfFrom(form.text) });
  assert.equal(res.status, 303);
  const cookies = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
  assert.ok(cookies.some((c) => c.startsWith("cla_sid_")));
  assert.ok(!cookies.some((c) => c.startsWith("cla_ws=")), "no last-workspace cookie");
});
