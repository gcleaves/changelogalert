import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { startFakeKeycloak, type FakeUser } from "./fake-keycloak.js";
import { csrfFrom, fakeMailer, formCsrfFrom, loggedIn, ORIGIN, PASSWORD, testApp, type TestApp } from "./helpers.js";

type Kc = Awaited<ReturnType<typeof startFakeKeycloak>>;
type Agent = ReturnType<typeof request.agent>;
let kcA: Kc;
let kcB: Kc;
before(async () => {
  kcA = await startFakeKeycloak("app-a", "secret-a");
  kcB = await startFakeKeycloak("app-b", "secret-b");
});
after(async () => { await kcA.close(); await kcB.close(); });

const KEY = randomBytes(32).toString("base64");
const NEW_PASSWORD = "a brand new password";

/** An app with tenants "org" (default) and "beta", where tenants may use their own providers (on localhost: dev mode). */
function app(env: Record<string, string> = {}, opts: Parameters<typeof testApp>[1] = {}) {
  const t = testApp({ ENCRYPTION_KEY: KEY, TENANT_OIDC_ALLOW_PRIVATE: "true", ...env }, opts);
  t.tenants.create("beta", "Beta Inc");
  return t;
}

const boss: FakeUser = { sub: "b-boss", email: "boss@beta.test", name: "Boss" };

/** Saves pending provider settings for a tenant through the settings form. */
async function save(agent: Agent, csrf: string, tenant: string, kc: Kc, form: Record<string, string> = {}) {
  return agent.post(`/${tenant}/settings/sign-in`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: csrf, preset: "keycloak", issuer: kc.issuer, client_id: kc.clientId, client_secret: kc.clientSecret, ...form });
}

/** Runs a test sign-in as `user` and returns the page it ends on (a redirect when it worked). */
async function testSignIn(agent: Agent, tenant: string, kc: Kc, user: FakeUser) {
  const start = await agent.get(`/${tenant}/login/oidc?test=1`);
  assert.equal(start.status, 303, start.text);
  const back = await agent.get(kc.authorize(start.headers.location!, user));
  assert.equal(back.status, 200);
  const next = /url=([^"]+)"/.exec(back.text)![1]!;
  assert.match(next, new RegExp(`^/${tenant}/settings/sign-in/tested\\?r=`));
  return agent.get(next);
}

/** Signs in with a tenant's provider; returns the agent and the callback response. */
async function oidcSignIn(t: TestApp, tenant: string, kc: Kc, user: FakeUser, agent: Agent = request.agent(t.app)) {
  const start = await agent.get(`/${tenant}/login/oidc`);
  assert.equal(start.status, 303, start.text);
  const res = await agent.get(kc.authorize(start.headers.location!, user));
  return { agent, start, res };
}

/** Configures, tests and activates `kc` for a tenant, as its password admin `user`. */
async function switchTo(t: TestApp, tenant: string, kc: Kc, user: FakeUser, form: Record<string, string> = {}) {
  const { agent, csrf } = await loggedIn(t, user.email!, tenant);
  assert.equal((await save(agent, csrf, tenant, kc, form)).status, 303);
  assert.equal((await testSignIn(agent, tenant, kc, user)).headers.location, `/${tenant}/settings/sign-in?ok=signin-tested`);
  const page = await agent.get(`/${tenant}/settings/sign-in`);
  const res = await agent.post(`/${tenant}/settings/sign-in/activate`).type("form").set("Origin", ORIGIN).send({ _csrf: csrfFrom(page.text) });
  assert.equal(res.status, 303, res.text);
  return res;
}

const tenantRow = (t: TestApp, slug: string) => t.db.prepare("SELECT * FROM tenants WHERE slug = ?").get(slug) as Record<string, string | null>;

test("own provider: settings wait as pending until tested and activated", async () => {
  const t = app();
  const beta = t.reposFor(t.tenants.bySlug("beta")!);
  const { agent, csrf } = await loggedIn(t, "boss@beta.test", "beta");
  const page = await agent.get("/beta/settings/sign-in");
  assert.equal(page.status, 200);
  assert.match(page.text, /http:\/\/localhost:4000\/beta\/login\/oidc\/callback/);

  assert.equal((await save(agent, csrf, "beta", kcB, { domains: "beta.test" })).headers.location, "/beta/settings/sign-in?ok=signin-saved");
  const row = tenantRow(t, "beta");
  assert.equal(row.auth_mode, null);
  assert.match(row.oidc_pending_secret!, /^v1\./);
  assert.ok(!JSON.stringify(row).includes("secret-b"), "the client secret is stored encrypted");
  // Nothing has changed yet: passwords still work, there's no provider button.
  const login = await request(t.app).get("/beta/login");
  assert.match(login.text, /type="password"/);
  assert.doesNotMatch(login.text, /login\/oidc/);

  // Not without a test, and not with someone else's account.
  const early = await agent.post("/beta/settings/sign-in/activate").type("form").set("Origin", ORIGIN).send({ _csrf: csrf });
  assert.equal(early.status, 409);
  assert.match(early.text, /Test sign-in with these settings first/);
  const wrong = await testSignIn(agent, "beta", kcB, { sub: "x", email: "someone@else.test" });
  assert.equal(wrong.status, 400);
  assert.match(wrong.text, /your admin email here is boss@beta\.test/);
  const unverified = await testSignIn(agent, "beta", kcB, { ...boss, email_verified: false });
  assert.match(unverified.text, /say your email is verified/);

  // A test result can't be used by another admin or replayed.
  const ok = await testSignIn(agent, "beta", kcB, boss);
  assert.equal(ok.headers.location, "/beta/settings/sign-in?ok=signin-tested");
  assert.match((await agent.get("/beta/settings/sign-in")).text, /Tested/);

  // Changing the settings throws the test away.
  await save(agent, csrf, "beta", kcB, { domains: "beta.test", label: "Beta SSO" });
  assert.equal((await agent.post("/beta/settings/sign-in/activate").type("form").set("Origin", ORIGIN).send({ _csrf: csrf })).status, 409);
  assert.equal((await testSignIn(agent, "beta", kcB, boss)).status, 303);

  const activated = await agent.post("/beta/settings/sign-in/activate").type("form").set("Origin", ORIGIN).send({ _csrf: csrf });
  assert.equal(activated.headers.location, "/beta/login?switched=1");
  // Everyone was signed out, the tester is linked, passwords are gone.
  assert.equal((await agent.get("/beta/projects")).status, 303);
  const me = beta.admins.byEmail("boss@beta.test")!;
  assert.equal(me.oidc_subject, `${kcB.issuer} b-boss`);
  assert.equal(me.password_hash, null);
  const after = tenantRow(t, "beta");
  assert.equal(after.auth_mode, "oidc");
  assert.equal(after.oidc_pending, null);
  assert.match(after.oidc_secret!, /^v1\./);

  const login2 = await request(t.app).get("/beta/login?switched=1");
  assert.match(login2.text, /Sign in with Beta SSO/);
  assert.match(login2.text, /everyone signs in with Beta SSO/);
  assert.doesNotMatch(login2.text, /type="password"/);
  const anon = request.agent(t.app);
  const anonPage = await anon.get("/beta/login");
  const pw = await anon.post("/beta/login").type("form").set("Origin", ORIGIN).send({ email: "boss@beta.test", password: PASSWORD, _csrf: csrfFrom(anonPage.text) });
  assert.equal(pw.status, 404);

  const events = beta.audit.list(50).map((e) => e.action);
  for (const a of ["signin.saved", "signin.test_failed", "signin.tested", "signin.changed"]) assert.ok(events.includes(a), a);
  // The other tenant didn't change.
  assert.equal(tenantRow(t, "org").auth_mode, null);
});

test("own provider: invited admins, allowed domains, and everyone else", async () => {
  const t = app();
  const beta = t.reposFor(t.tenants.bySlug("beta")!);
  await switchTo(t, "beta", kcB, boss, { domains: "beta.test" });

  const { agent, res } = await oidcSignIn(t, "beta", kcB, boss);
  assert.equal(res.status, 200, res.text);
  assert.match(res.text, /url=\/beta\/projects/);
  assert.equal((await agent.get("/beta/projects")).status, 200);

  // Adding someone needs no link: they sign in with the provider.
  const admins = await agent.get("/beta/admins");
  assert.match(admins.text, /Sign in with|sign in with Keycloak/i);
  const add = await agent.post("/beta/admins").type("form").set("Origin", ORIGIN).send({ _csrf: csrfFrom(admins.text), email: "pat@partner.test" });
  assert.equal(add.status, 201);
  assert.match(add.text, /pat@partner\.test can now sign in with Keycloak/);
  assert.doesNotMatch(add.text, /\/welcome\//);
  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "p", email: "pat@partner.test" })).res.status, 200);
  assert.equal(beta.admins.byEmail("pat@partner.test")!.source, "invited");

  // Verified email at an allowed domain: joins.
  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "c", email: "carol@beta.test", name: "Carol" })).res.status, 200);
  assert.equal(beta.admins.byEmail("carol@beta.test")!.source, "domain");
  assert.ok(beta.audit.list(50).some((e) => e.action === "user.joined"));
  // Unverified at the domain, or anyone else: refused.
  const unverified = await oidcSignIn(t, "beta", kcB, { sub: "u", email: "uma@beta.test", email_verified: false });
  assert.equal(unverified.res.status, 403);
  const outsider = await oidcSignIn(t, "beta", kcB, { sub: "d", email: "dave@other.test" });
  assert.equal(outsider.res.status, 403);
  assert.match(outsider.res.text, /doesn&#39;t have access|doesn't have access/);
  assert.equal(beta.admins.byEmail("dave@other.test"), undefined);
  // Refusals after the provider signed someone in are in the tenant's audit log.
  const refused = beta.audit.list(50).find((e) => e.action === "user.sign_in_failed" && e.detail.email === "dave@other.test");
  assert.equal(refused?.actor, "system");
  assert.equal(refused?.detail.method, "oidc");

  // Disabled admins are refused at the provider too, and recorded as themselves.
  const carol = beta.admins.byEmail("carol@beta.test")!;
  beta.admins.setDisabled(carol.id, true);
  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "c", email: "carol@beta.test" })).res.status, 403);
  assert.equal(beta.audit.list(1)[0]?.actor, `user:${carol.id}`);

  // An invited admin whose email the provider hasn't verified isn't linked.
  await agent.post("/beta/admins").type("form").set("Origin", ORIGIN).send({ _csrf: csrfFrom(admins.text), email: "vic@partner.test" });
  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "v", email: "vic@partner.test", email_verified: false })).res.status, 409);
  assert.equal(beta.admins.byEmail("vic@partner.test")!.oidc_subject, null);

  // Sessions from a provider last at most 24 hours, even where password sessions last a week.
  t.db.prepare("UPDATE sessions SET created_at = ?, last_seen_at = ?").run(Date.now() - 25 * 3600_000, Date.now());
  assert.equal((await agent.get("/beta/projects")).status, 303);
});

test("own provider: claim rules, from the tokens or userinfo, and required claims", async () => {
  const t = app();
  const beta = t.reposFor(t.tenants.bySlug("beta")!);
  await switchTo(t, "beta", kcB, { ...boss, idClaims: { groups: ["changelog"] } }, { claim_path: "groups", claim_value: "changelog", claim_required: "on" });

  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "g1", email: "gina@x.test", idClaims: { groups: ["changelog", "other"] } })).res.status, 200);
  assert.equal(beta.admins.byEmail("gina@x.test")!.source, "claim");
  // In neither token: looked up at the userinfo endpoint.
  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "g2", email: "hal@x.test", userinfo: { groups: ["changelog"] } })).res.status, 200);
  // Required: even the boss is refused without it now.
  const noClaim = await oidcSignIn(t, "beta", kcB, boss);
  assert.equal(noClaim.res.status, 403);
  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "g3", email: "ivy@x.test", idClaims: { groups: ["other"] } })).res.status, 403);
  // Joining by the claim needs a verified email, so nobody can take an address someone else will be invited with.
  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "g4", email: "joe@x.test", email_verified: false, idClaims: { groups: ["changelog"] } })).res.status, 403);
  // A joined admin's email follows the provider only once it's verified there.
  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "g1", email: "gina.new@x.test", email_verified: false, idClaims: { groups: ["changelog"] } })).res.status, 200);
  assert.ok(beta.admins.byEmail("gina@x.test"));
  assert.equal(beta.admins.byEmail("gina.new@x.test"), undefined);
  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "g1", email: "gina.new@x.test", idClaims: { groups: ["changelog"] } })).res.status, 200);
  assert.ok(beta.admins.byEmail("gina.new@x.test"));
});

test("own provider: a nested claim in the access token (Keycloak client roles)", async () => {
  const t = app();
  await switchTo(t, "beta", kcB, boss, { claim_path: "resource_access.app-b.roles", claim_value: "changelog-admin" });
  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "r1", email: "rae@x.test", accessRoles: { "app-b": ["changelog-admin"] } })).res.status, 200);
  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "r2", email: "rob@x.test", accessRoles: { "app-b": ["viewer"] } })).res.status, 403);
});

test("own provider: two tenants on one provider stay apart", async () => {
  const t = app();
  await switchTo(t, "org", kcB, { sub: "o-boss", email: "boss@org.test" }, { domains: "org.test" });
  await switchTo(t, "beta", kcB, boss, { domains: "beta.test" });
  const org = t.reposFor(t.tenants.bySlug("org")!);
  const beta = t.reposFor(t.tenants.bySlug("beta")!);

  const { agent } = await oidcSignIn(t, "org", kcB, { sub: "o1", email: "olga@org.test" });
  assert.equal((await agent.get("/org/projects")).status, 200);
  assert.ok(org.admins.byEmail("olga@org.test"));
  // Same provider account, other tenant: not an admin there, and the org session doesn't count.
  assert.equal((await agent.get("/beta/projects")).status, 303);
  assert.equal((await oidcSignIn(t, "beta", kcB, { sub: "o1", email: "olga@org.test" }, agent)).res.status, 403);
  assert.equal(beta.admins.byEmail("olga@org.test"), undefined);

  // A test sign-in can't be faked with a hand-made round-trip cookie: only a signed-in admin starts one.
  const forged = Buffer.from(JSON.stringify({ state: "s", nonce: "n", verifier: "v", exp: Date.now() + 60_000, tenant: t.tenants.bySlug("beta")!.id, test: 1 })).toString("base64url");
  const fake = await request(t.app).get("/beta/login/oidc/callback?code=x&state=s").set("Cookie", `cla_oidc_${t.tenants.bySlug("beta")!.id}=${forged}`);
  assert.equal(fake.status, 400);
  assert.doesNotMatch(fake.text, /settings\/sign-in\/tested/);

  // A sign-in started under /org can't be finished under /beta.
  const start = await agent.get("/org/login/oidc");
  const callback = kcB.authorize(start.headers.location!, { sub: "o1", email: "olga@org.test" }).replace("/org/", "/beta/");
  const crossed = await agent.get(callback);
  assert.equal(crossed.status, 400);
  assert.match(crossed.text, /expired/);
});

test("own provider: secrets are kept when left blank, and a provider on the server's network is refused", async () => {
  const t = app();
  const { agent, csrf } = await loggedIn(t, "boss@beta.test", "beta");
  await save(agent, csrf, "beta", kcB);
  const first = tenantRow(t, "beta").oidc_pending_secret;
  await save(agent, csrf, "beta", kcB, { client_secret: "", label: "Renamed" });
  assert.equal(tenantRow(t, "beta").oidc_pending_secret, first);
  assert.equal((await testSignIn(agent, "beta", kcB, boss)).status, 303);
  // A different client starts without a secret.
  await save(agent, csrf, "beta", kcB, { client_secret: "", client_id: "other-client" });
  assert.equal(tenantRow(t, "beta").oidc_pending_secret, null);
  const discard = await agent.post("/beta/settings/sign-in/discard").type("form").set("Origin", ORIGIN).send({ _csrf: csrf });
  assert.equal(discard.status, 303);
  assert.equal(tenantRow(t, "beta").oidc_pending, null);

  // Without the development flag: no http, and no private addresses even over https.
  const strict = testApp({ ENCRYPTION_KEY: KEY });
  const s = await loggedIn(strict, "admin@org.test");
  const http = await save(s.agent, s.csrf, "org", kcB);
  assert.equal(http.status, 400);
  assert.match(http.text, /must use https/);
  const internal = await save(s.agent, s.csrf, "org", kcB, { issuer: kcB.issuer.replace("http:", "https:") });
  assert.equal(internal.status, 303);
  // The guard stops the very first request (discovery), so the test fails before reaching the provider.
  const start = await s.agent.get("/org/login/oidc?test=1");
  assert.match(start.headers.location!, /^\/org\/settings\/sign-in\/tested\?r=/);
  const done = await s.agent.get(start.headers.location!);
  assert.equal(done.status, 400);
  assert.match(done.text, /private or reserved address/);

  // And without ENCRYPTION_KEY, tenants can't store a provider at all.
  const nokey = testApp();
  const n = await loggedIn(nokey, "admin@org.test");
  assert.match((await n.agent.get("/org/settings/sign-in")).text, /no <code>ENCRYPTION_KEY<\/code>/);
  assert.equal((await save(n.agent, n.csrf, "org", kcB)).status, 409);
});

test("own provider: a discovery document for another issuer fails the test", async () => {
  const t = app();
  const { agent, csrf } = await loggedIn(t, "boss@beta.test", "beta");
  await save(agent, csrf, "beta", kcB, { issuer: kcB.issuer.replace("127.0.0.1", "localhost") });
  const start = await agent.get("/beta/login/oidc?test=1");
  assert.equal(start.status, 303);
  const done = await agent.get(start.headers.location!);
  assert.equal(done.status, 400);
  assert.match(done.text, /Test sign-in failed/);
  assert.equal(JSON.parse(tenantRow(t, "beta").oidc_pending!).tested, null);
});

test("own provider: switching back to passwords, re-authentication and CSP", async () => {
  const t = app();
  const beta = t.reposFor(t.tenants.bySlug("beta")!);
  await loggedIn(t, "second@beta.test", "beta");
  await switchTo(t, "beta", kcB, boss);
  const { agent } = await oidcSignIn(t, "beta", kcB, boss);
  const page = await agent.get("/beta/settings/sign-in");
  // Signing out may continue to the tenant's provider; other tenants' pages don't allow it.
  assert.match(page.headers["content-security-policy"]!, new RegExp(`form-action 'self' ${new URL(kcB.issuer).origin.replace(/\./g, "\\.")}`));
  assert.match((await request(t.app).get("/org/login")).headers["content-security-policy"]!, /form-action 'self';/);

  // Sensitive changes need a recent sign-in; with a provider that's max_age=0.
  t.db.prepare("UPDATE sessions SET created_at = created_at - 20 * 60000").run();
  const stale = await agent.post("/beta/settings/sign-in/password").type("form").set("Origin", ORIGIN).send({ _csrf: csrfFrom(page.text), password: NEW_PASSWORD });
  assert.equal(stale.headers.location, "/beta/login?reauth=signin");
  const reauth = await agent.get("/beta/login/oidc?reauth=signin");
  assert.equal(new URL(reauth.headers.location!).searchParams.get("max_age"), "0");
  // Not every provider reports auth_time, so non-Google providers are also asked to prompt.
  assert.equal(new URL(reauth.headers.location!).searchParams.get("prompt"), "login");
  const back = await agent.get(kcB.authorize(reauth.headers.location!, boss));
  assert.match(back.text, /url=\/beta\/settings\/sign-in/);

  const fresh = await agent.get("/beta/settings/sign-in");
  const short = await agent.post("/beta/settings/sign-in/password").type("form").set("Origin", ORIGIN).send({ _csrf: csrfFrom(fresh.text), password: "short" });
  assert.equal(short.status, 400);
  const switched = await agent.post("/beta/settings/sign-in/password").type("form").set("Origin", ORIGIN).send({ _csrf: csrfFrom(fresh.text), password: NEW_PASSWORD });
  assert.equal(switched.headers.location, "/beta/admins?ok=signin-passwords");
  assert.equal(tenantRow(t, "beta").auth_mode, "password");
  assert.equal(tenantRow(t, "beta").oidc_secret, null);
  // Still signed in, with a new session; the other admin needs an invite link.
  const admins = await agent.get("/beta/admins");
  assert.equal(admins.status, 200);
  assert.match(admins.text, /New invite link/);
  assert.equal(beta.admins.byEmail("second@beta.test")!.password_hash, null);
  const anon = request.agent(t.app);
  const login = await anon.get("/beta/login");
  const pw = await anon.post("/beta/login").type("form").set("Origin", ORIGIN).send({ email: "boss@beta.test", password: NEW_PASSWORD, _csrf: formCsrfFrom(login.text) });
  assert.equal(pw.status, 303);
});

test("own provider: the default tenant can leave the server's Keycloak, which then stops serving it (and its MCP sign-in)", async () => {
  const t = app({ OIDC_ISSUER_URL: kcA.issuer, OIDC_CLIENT_ID: kcA.clientId, OIDC_CLIENT_SECRET: kcA.clientSecret, MCP_OAUTH_CLIENTS: "claude" });
  const alice: FakeUser = { sub: "a1", email: "alice@org.test", accessRoles: { "app-a": ["changelog-admin"] } };
  const { agent } = await oidcSignIn(t, "org", kcA, alice);
  assert.equal((await request(t.app).get("/.well-known/oauth-protected-resource/org/mcp")).status, 200);
  const page = await agent.get("/org/settings/sign-in");
  assert.match(page.text, /set up by the server operator/);
  const csrf = csrfFrom(page.text);
  assert.equal((await save(agent, csrf, "org", kcB)).status, 303);
  assert.equal((await testSignIn(agent, "org", kcB, { sub: "a1-b", email: "alice@org.test" })).status, 303);
  assert.equal((await agent.post("/org/settings/sign-in/activate").type("form").set("Origin", ORIGIN).send({ _csrf: csrf })).status, 303);

  assert.match((await request(t.app).get("/org/login")).text, /href="\/org\/login\/oidc"/);
  // The server's Keycloak no longer signs anyone in here...
  assert.equal((await oidcSignIn(t, "org", kcB, { sub: "a1-b", email: "alice@org.test" })).res.status, 200);
  assert.equal((await request(t.app).get("/.well-known/oauth-protected-resource/org/mcp")).status, 404);
  // ...and Alice's admin now belongs to her account at the tenant's provider.
  assert.equal(t.repos.admins.byEmail("alice@org.test")!.oidc_subject, `${kcB.issuer} a1-b`);
});

test("own provider: a new admin can be told by email where to sign in", async () => {
  const mail = fakeMailer();
  const t = app({}, { mailer: mail });
  await switchTo(t, "beta", kcB, boss, { label: "Beta\r\nSSO" });
  const { agent, res } = await oidcSignIn(t, "beta", kcB, boss);
  assert.equal(res.status, 200);
  const page = await agent.get("/beta/admins");
  assert.match(page.text, /Email them where to sign in/);
  const added = await agent.post("/beta/admins").type("form").set("Origin", ORIGIN).send({ _csrf: csrfFrom(page.text), email: "new@beta.test", send_email: "1" });
  assert.equal(added.status, 201);
  assert.match(added.text, /emailed them where to sign in/);
  const m = mail.sent[0]!;
  assert.equal(m.to, "new@beta.test");
  assert.match(m.text, /boss@beta\.test added you as an admin of Beta Inc/);
  // The provider's kind, not the button label an admin typed.
  assert.match(m.text, /Sign in with Keycloak, using this email address:\n\nhttp:\/\/[^/]+\/beta\/login\n/);
  assert.doesNotMatch(m.text, /welcome/);
});
