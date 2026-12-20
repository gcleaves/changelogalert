import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { startFakeKeycloak, type FakeUser } from "./fake-keycloak.js";
import { fakeMailer, formCsrfFrom, linkIn, loggedIn, ORIGIN, testApp } from "./helpers.js";
import { html } from "../src/views/html.js";

let kc: Awaited<ReturnType<typeof startFakeKeycloak>>;
before(async () => { kc = await startFakeKeycloak(); });
after(async () => { await kc.close(); });

const op: FakeUser = { sub: "u-op", email: "op@acme.test", name: "Olga Operator", accessRoles: { changelog: ["platform-operator"] } };
const tenantAdmin: FakeUser = { sub: "u-ta", email: "ta@acme.test", accessRoles: { changelog: ["changelog-admin"] } };

function app(extra: Record<string, string> = {}, opts: Parameters<typeof testApp>[1] = {}) {
  const t = testApp({ OIDC_ISSUER_URL: kc.issuer, OIDC_CLIENT_ID: kc.clientId, OIDC_CLIENT_SECRET: kc.clientSecret, OIDC_OPERATOR_ROLE: "platform-operator", ...extra }, opts);
  t.tenants.create("beta", "Beta Inc");
  return t;
}
type T = ReturnType<typeof app>;

/** Signs in to the operator console; returns the agent and the console's CSRF token. */
async function operator(t: T, user: FakeUser = op) {
  const agent = request.agent(t.app);
  const start = await agent.get("/platform/login");
  assert.equal(start.status, 303, start.text);
  const auth = new URL(start.headers.location!).searchParams;
  assert.equal(auth.get("redirect_uri"), `${ORIGIN}/platform/login/callback`);
  assert.equal(auth.get("max_age"), "0"); // an SSO session alone never opens the console
  const back = await agent.get(kc.authorize(start.headers.location!, user));
  const home = back.status === 200 && /url=\/platform"/.test(back.text) ? await agent.get("/platform") : back;
  return { agent, back, home, csrf: home.status === 200 ? formCsrfFrom(home.text) : "" };
}

const post = (agent: ReturnType<typeof request.agent>, path: string, csrf: string, form: Record<string, string> = {}) =>
  agent.post(path).type("form").set("Origin", ORIGIN).send({ _csrf: csrf, ...form });

test("platform: only accounts with the operator role get in, with their own session", async () => {
  const t = app();
  assert.equal((await request(t.app).get("/platform")).status, 200); // the sign-in page
  assert.match((await request(t.app).get("/platform")).text, /Sign in with Keycloak/);

  // The tenant admin role isn't enough.
  const ta = await operator(t, tenantAdmin);
  assert.equal(ta.back.status, 403);
  assert.match(ta.back.text, /platform-operator/);
  assert.match(ta.back.text, /Sign out of Keycloak<\/a>/);
  assert.match(ta.back.text, /post_logout_redirect_uri=http%3A%2F%2Flocalhost%3A4000%2Fplatform%3Fsigned_out%3D1/);

  const { agent, home } = await operator(t);
  assert.equal(home.status, 200);
  assert.match(home.text, /Beta Inc/);
  assert.match(home.text, /\/org/);

  // The console's session is no tenant session, and a tenant session isn't a console session.
  assert.equal((await agent.get("/org/projects")).status, 303);
  const { agent: tenantAgent } = await loggedIn(t, "pw@example.com", "beta");
  assert.doesNotMatch((await tenantAgent.get("/platform")).text, /New tenant/);

  // POSTs need the console's token.
  assert.equal((await post(agent, "/platform/tenants", "nope", { name: "X", slug: "x-co", email: "a@x.test" })).status, 403);
  assert.equal((await post(tenantAgent, "/platform/tenants", "nope", { name: "X", slug: "x-co", email: "a@x.test" })).status, 403);

  const events = t.db.prepare("SELECT actor, action, tenant_id FROM audit_log WHERE action = 'operator.signed_in'").all() as { actor: string; tenant_id: number | null }[];
  assert.equal(events.length, 1);
  assert.equal(events[0]!.tenant_id, null);
  const refused = t.db.prepare("SELECT detail, tenant_id FROM audit_log WHERE action = 'operator.sign_in_failed'").get() as { detail: string; tenant_id: number | null };
  assert.equal(JSON.parse(refused.detail).email, "ta@acme.test");
  assert.equal(refused.tenant_id, null);
});

test("platform: without the server's Keycloak, or without an operator role of its own, the console is off", async () => {
  const t = testApp();
  const res = await request(t.app).get("/platform");
  assert.equal(res.status, 404);
  assert.match(res.text, /needs the server's own sign-in/);
  assert.equal((await request(t.app).get("/platform/login")).status, 404);

  // Tenant admins (OIDC_ADMIN_ROLE) never become operators by default.
  const k = testApp({ OIDC_ISSUER_URL: kc.issuer, OIDC_CLIENT_ID: kc.clientId, OIDC_CLIENT_SECRET: kc.clientSecret });
  const off = await request(k.app).get("/platform");
  assert.equal(off.status, 404);
  assert.match(off.text, /OIDC_OPERATOR_ROLE/);
  assert.equal((await request(k.app).get("/platform/login")).status, 404);
});

test("platform: creating a tenant gives a one-time invite link for its first admin", async () => {
  const t = app();
  const { agent, csrf } = await operator(t);
  const bad = await post(agent, "/platform/tenants", csrf, { name: "API", slug: "api", email: "x@y.test" });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /reserved/);
  assert.equal((await post(agent, "/platform/tenants", csrf, { name: "Dup", slug: "beta", email: "x@y.test" })).status, 400);

  const res = await post(agent, "/platform/tenants", csrf, { name: "Acme <b>Co</b>", slug: "acme", email: "First@Acme.test" });
  assert.equal(res.status, 201, res.text);
  const link = /<code id="new-link">([^<]+)<\/code>/.exec(res.text)![1]!;
  assert.match(link, new RegExp(`^${ORIGIN}/acme/welcome/`));
  const acme = t.tenants.bySlug("acme")!;
  assert.equal(acme.name, "Acme <b>Co</b>");
  assert.match(res.text, /Acme &lt;b&gt;Co&lt;\/b&gt;/);
  assert.ok(t.reposFor(acme).admins.byEmail("first@acme.test"));
  assert.equal((await request(t.app).get(new URL(link).pathname)).status, 200);
  assert.equal((await request(t.app).get("/acme/login")).status, 200);

  const ev = t.db.prepare("SELECT actor, actor_label FROM audit_log WHERE action = 'tenant.created' AND tenant_id = ?").get(acme.id) as { actor: string; actor_label: string };
  assert.match(ev.actor, /^operator:\d+$/);
  assert.equal(ev.actor_label, "op@acme.test");
});

test("platform: renaming keeps sessions and redirects the old URLs; the old slug stays taken", async () => {
  const t = app();
  const beta = t.tenants.bySlug("beta")!;
  const { agent: admin } = await loggedIn(t, "boss@beta.test", "beta");
  const { agent, csrf } = await operator(t);

  // The default tenant's slug comes from DEFAULT_TENANT_SLUG.
  const org = t.tenants.bySlug("org")!;
  assert.equal((await post(agent, `/platform/tenants/${org.id}/rename`, csrf, { name: "Org", slug: "org2" })).status, 400);

  const res = await post(agent, `/platform/tenants/${beta.id}/rename`, csrf, { name: "Gamma", slug: "gamma" });
  assert.equal(res.status, 303, res.text);
  assert.equal(t.tenants.byId(beta.id)!.slug, "gamma");

  // Still signed in (cookie names use the tenant's id).
  assert.equal((await admin.get("/gamma/projects")).status, 200);
  const old = await request(t.app).get("/beta/login?x=1");
  assert.equal(old.status, 302); // temporary: browsers mustn't remember it once the slug is free
  assert.equal(old.headers.location, "/gamma/login?x=1");
  const mcp = await request(t.app).post("/beta/mcp").send({});
  assert.equal(mcp.status, 307);
  assert.equal(mcp.headers.location, "/gamma/mcp");

  // Nobody else can take "beta" while it redirects; the tenant itself can take it back.
  const taken = await post(agent, "/platform/tenants", csrf, { name: "B", slug: "beta", email: "x@y.test" });
  assert.equal(taken.status, 400);
  assert.match(taken.text, /still redirects/);
  assert.equal((await post(agent, `/platform/tenants/${beta.id}/rename`, csrf, { name: "Beta", slug: "beta" })).status, 303);
  assert.equal((await request(t.app).get("/beta/login")).status, 200);
  assert.equal((await request(t.app).get("/gamma/login")).headers.location, "/beta/login");

  // A disabled tenant's old slug stays taken too: re-enabling it would bring the redirect back.
  assert.equal((await post(agent, `/platform/tenants/${beta.id}/disable`, csrf)).status, 303);
  assert.equal((await request(t.app).get("/gamma/login")).status, 404);
  assert.equal((await post(agent, "/platform/tenants", csrf, { name: "G", slug: "gamma", email: "x@y.test" })).status, 400);
  // And a tenant that owns a slug is never redirected away from, whatever the redirect table says.
  t.db.prepare("UPDATE tenants SET disabled_at = NULL WHERE id = ?").run(beta.id);
  const c = t.tenants.create("delta", "Delta");
  t.db.prepare("INSERT INTO tenant_slug_redirects (old_slug, tenant_id, expires_at) VALUES ('delta', ?, ?)").run(beta.id, Date.now() + 60_000);
  t.tenants.setDisabled(c, true);
  assert.equal((await request(t.app).get("/delta/login")).status, 404);
});

test("platform: disabling a tenant signs its admins out and turns it off; enabling turns it back on", async () => {
  const t = app();
  const beta = t.tenants.bySlug("beta")!;
  const { agent: admin } = await loggedIn(t, "boss@beta.test", "beta");
  const { agent, csrf } = await operator(t);

  assert.equal((await post(agent, `/platform/tenants/${beta.id}/disable`, csrf)).status, 303);
  assert.equal((await request(t.app).get("/beta/login")).status, 404);
  assert.equal((await request(t.app).post("/beta/mcp").send({})).status, 404);
  assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE tenant_id = ?").get(beta.id) as { n: number }).n, 0);

  assert.equal((await post(agent, `/platform/tenants/${beta.id}/enable`, csrf)).status, 303);
  assert.equal((await admin.get("/beta/projects")).status, 303); // signed out, sent to sign in
  assert.equal((await request(t.app).get("/beta/login")).status, 200);
});

test("platform: break-glass switches a tenant to passwords and gives an admin a one-time link", async () => {
  const t = app();
  const beta = t.tenants.bySlug("beta")!;
  const repos = t.reposFor(beta);
  const bossId = repos.admins.createInvited("boss@beta.test", "Boss");
  repos.admins.setDisabled(bossId, true);
  // As if the tenant used its own provider.
  t.db.prepare("UPDATE tenants SET auth_mode = 'oidc', oidc = '{}' WHERE id = ?").run(beta.id);
  const { agent: other } = await loggedIn(t, "other@beta.test", "beta");
  t.db.prepare("UPDATE tenants SET auth_mode = 'oidc', oidc = '{}' WHERE id = ?").run(beta.id);

  const tokenOwner = repos.admins.byEmail("other@beta.test")!;
  t.reposFor(beta).apiTokens.create(tokenOwner.id, "laptop", "read", 30);
  const { agent, csrf } = await operator(t);
  const res = await post(agent, `/platform/tenants/${beta.id}/break-glass`, csrf, { admin: String(bossId), revoke_tokens: "1" });
  assert.equal(res.status, 201, res.text);
  const link = /<code id="new-link">([^<]+)<\/code>/.exec(res.text)![1]!;
  const after = t.tenants.byId(beta.id)!;
  assert.equal(after.auth_mode, "password");
  assert.equal(after.oidc, null);
  assert.equal(repos.admins.byId(bossId)!.disabled_at, null);
  assert.equal((await other.get("/beta/projects")).status, 303); // everyone signed out
  assert.equal((await request(t.app).get(new URL(link).pathname)).status, 200);
  assert.equal(t.reposFor(beta).apiTokens.countFor(tokenOwner.id), 0);

  // Someone new, too.
  const res2 = await post(agent, `/platform/tenants/${beta.id}/break-glass`, csrf, { admin: "new", email: "new@beta.test" });
  assert.equal(res2.status, 201);
  assert.ok(repos.admins.byEmail("new@beta.test"));

  // The tenant's own admins see it in their audit log, marked as the operator.
  const { agent: boss } = await loggedIn(t, "auditor@beta.test", "beta");
  const log = await boss.get("/beta/audit");
  assert.equal(log.status, 200);
  assert.match(log.text, /op@acme\.test \(server operator\)/);
  assert.match(log.text, /break-glass/);
});

test("platform: the default tenant can go back to the server's Keycloak", async () => {
  const t = app();
  const org = t.tenants.bySlug("org")!;
  const { agent, csrf } = await operator(t);
  assert.equal((await post(agent, `/platform/tenants/${org.id}/break-glass`, csrf, { admin: "new", email: "pw@org.test" })).status, 201);
  assert.equal(t.tenants.byId(org.id)!.auth_mode, "password");
  assert.equal(t.signIn.serverTenantId(), undefined);
  assert.match((await agent.get(`/platform/tenants/${org.id}`)).text, /Use the server&#39;s sign-in again|Use the server's sign-in again/);
  assert.equal((await post(agent, `/platform/tenants/${org.id}/server-sign-in`, csrf)).status, 303);
  assert.equal(t.tenants.byId(org.id)!.auth_mode, null);
  assert.equal(t.signIn.serverTenantId(), org.id);
  // Another tenant can't.
  const beta = t.tenants.bySlug("beta")!;
  assert.equal((await post(agent, `/platform/tenants/${beta.id}/server-sign-in`, csrf)).status, 400);
});

test("platform: deleting needs the slug typed, never the default tenant, and removes everything", async () => {
  const t = app();
  const beta = t.tenants.bySlug("beta")!;
  const repos = t.reposFor(beta);
  repos.projects.create("App", "app");
  await loggedIn(t, "boss@beta.test", "beta");
  const { agent, csrf } = await operator(t);
  assert.equal((await post(agent, `/platform/tenants/${beta.id}/break-glass`, csrf, { admin: "new", email: "x@beta.test" })).status, 201);

  const org = t.tenants.bySlug("org")!;
  assert.equal((await post(agent, `/platform/tenants/${org.id}/delete`, csrf, { confirm: "org" })).status, 400);
  assert.equal((await post(agent, `/platform/tenants/${beta.id}/delete`, csrf, { confirm: "bet" })).status, 400);
  assert.ok(t.tenants.byId(beta.id));

  assert.equal((await post(agent, `/platform/tenants/${beta.id}/delete`, csrf, { confirm: "beta" })).status, 303);
  assert.equal(t.tenants.byId(beta.id), undefined);
  for (const table of ["projects", "admins", "sessions"]) {
    assert.equal((t.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`).get(beta.id) as { n: number }).n, 0, table);
  }
  const ev = t.db.prepare("SELECT tenant_id, detail FROM audit_log WHERE action = 'tenant.deleted'").get() as { tenant_id: number | null; detail: string };
  assert.equal(ev.tenant_id, null);
  assert.equal(JSON.parse(ev.detail).slug, "beta");
  // What operators did in the tenant outlives it.
  const kept = t.db.prepare("SELECT tenant_id FROM audit_log WHERE action = 'tenant.break_glass'").get() as { tenant_id: number | null };
  assert.equal(kept.tenant_id, null);

  const audit = await agent.get("/platform/audit");
  assert.equal(audit.status, 200);
  assert.match(audit.text, /Deleted a tenant/);
  assert.match((await agent.get("/platform/audit?platform=1")).text, /Operator signed in/);
});

test("platform: changes need a recent sign-in; sessions end on sign-out", async () => {
  const t = app();
  const beta = t.tenants.bySlug("beta")!;
  const { agent, csrf } = await operator(t);
  t.db.prepare("UPDATE platform_sessions SET created_at = created_at - 20 * 60000").run();
  const res = await post(agent, `/platform/tenants/${beta.id}/disable`, csrf);
  assert.equal(res.status, 401);
  assert.equal((await post(agent, "/platform/tenants", csrf, { name: "Late", slug: "late", email: "a@late.test" })).status, 401);
  assert.match(res.text, new RegExp(`/platform/login\\?reauth=1&amp;back=${beta.id}`));
  assert.equal(t.tenants.byId(beta.id)!.disabled_at, null);

  const again = await agent.get(`/platform/login?reauth=1&back=${beta.id}`);
  assert.equal(new URL(again.headers.location!).searchParams.get("max_age"), "0");
  const back = await agent.get(kc.authorize(again.headers.location!, op));
  assert.match(back.text, new RegExp(`url=/platform/tenants/${beta.id}"`));
  const page = await agent.get(`/platform/tenants/${beta.id}`);
  assert.equal((await post(agent, `/platform/tenants/${beta.id}/disable`, formCsrfFrom(page.text))).status, 303);

  const out = await post(agent, "/platform/logout", formCsrfFrom(page.text));
  assert.equal(out.status, 303);
  assert.doesNotMatch((await agent.get("/platform")).text, /New tenant/);
  assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM platform_sessions").get() as { n: number }).n, 0);
});

test("platform: the first admin's invite by email; break-glass links only when asked", async () => {
  const mail = fakeMailer();
  const t = app({}, { mailer: mail });
  const { agent, home, csrf } = await operator(t);
  assert.match(home.text, /name="send_email" value="1" checked/);
  const res = await post(agent, "/platform/tenants", csrf, { name: "Gamma Ltd", slug: "gamma", email: "first@gamma.test", send_email: "1" });
  assert.equal(res.status, 201);
  assert.match(res.text, /Invite link emailed to first@gamma.test/);
  assert.equal(linkIn(res.text), undefined);
  assert.equal(mail.sent.length, 1);
  assert.match(mail.sent[0]!.subject, /Gamma Ltd/);
  assert.match(mail.sent[0]!.text, /The server operator invited you/);
  assert.ok(linkIn(mail.sent[0]!.text)!.startsWith(`${ORIGIN}/gamma/welcome/`));

  // Break-glass's box isn't ticked: the mailbox may be behind the broken sign-in.
  const gamma = t.tenants.bySlug("gamma")!;
  const page = await agent.get(`/platform/tenants/${gamma.id}`);
  assert.match(page.text, /name="send_email" value="1">/);
  const csrf2 = formCsrfFrom(page.text);
  const firstId = t.reposFor(gamma).admins.byEmail("first@gamma.test")!.id;
  const shown = await post(agent, `/platform/tenants/${gamma.id}/break-glass`, csrf2, { admin: String(firstId) });
  assert.ok(linkIn(shown.text));
  assert.equal(mail.sent.length, 1);
  const emailed = await post(agent, `/platform/tenants/${gamma.id}/break-glass`, csrf2, { admin: String(firstId), send_email: "1" });
  assert.match(emailed.text, /link emailed to first@gamma.test/);
  assert.equal(mail.sent.length, 2);
});

test("platform: extensions add a column, a tenant section and pages, behind the operator's sign-in and CSRF", async () => {
  const t = app({}, {
    extensions: {
      platform: {
        nav: [{ label: "Usage", path: "/usage" }, { label: "Bad", path: "//evil.example" }],
        column: { label: "Plan", cell: (tenant) => (tenant.slug === "beta" ? "Team" : "Free <b>") },
        tenantSection: (tenant, csrf) => html`<section class="card" id="plan"><h2>Plan of ${tenant.name}</h2>
          <form method="post" action="/platform/tenants/${String(tenant.id)}/plan"><input type="hidden" name="_csrf" value="${csrf}"><button>Set</button></form></section>`,
        routes: (r, h) => {
          r.post("/tenants/:id/plan", h.recent, (req, res) => {
            const tenant = t.tenants.byId(Number(req.params.id))!;
            h.audit(req, res, tenant, "plan.changed", { plan: req.body.plan });
            res.redirect(303, `/platform/tenants/${tenant.id}`);
          });
          r.get("/usage", (req, res) => h.render(req, res, "Usage", html`<h1>Usage</h1><p>${h.csrf(res).length > 10 ? "has csrf" : "no csrf"}</p>`));
        },
      },
    },
  });
  // Not signed in: the extension's pages are behind the console's sign-in.
  assert.doesNotMatch((await request(t.app).get("/platform/usage")).text, /<h1>Usage/);
  assert.equal((await request(t.app).post("/platform/tenants/1/plan").type("form").set("Origin", ORIGIN).send({ plan: "team" })).status, 403);

  const { agent, home, csrf } = await operator(t);
  assert.match(home.text, /<th>Plan<\/th>/);
  assert.match(home.text, /<td>Team<\/td>/);
  assert.match(home.text, /Free &lt;b&gt;/); // a plain string cell is escaped
  assert.match(home.text, /<a href="\/platform\/usage">Usage<\/a>/);
  assert.doesNotMatch(home.text, /evil\.example/); // nav paths stay under /platform

  const beta = t.tenants.bySlug("beta")!;
  const page = await agent.get(`/platform/tenants/${beta.id}`);
  assert.match(page.text, /<h2>Plan of Beta Inc<\/h2>/);
  assert.match(page.text, new RegExp(`name="_csrf" value="${csrf}"`));

  assert.match((await agent.get("/platform/usage")).text, /has csrf/);
  assert.equal((await agent.post(`/platform/tenants/${beta.id}/plan`).type("form").set("Origin", ORIGIN).send({ plan: "team" })).status, 403); // no CSRF token
  const set = await post(agent, `/platform/tenants/${beta.id}/plan`, csrf, { plan: "team" });
  assert.equal(set.status, 303);
  const log = await agent.get(`/platform/audit?tenant=${beta.id}`);
  assert.match(log.text, /plan\.changed/);
});
