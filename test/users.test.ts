/**
 * Phase 2: managing a tenant's admins. Invite and reset links, disabling,
 * re-authentication before sensitive actions, and the audit log.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { sha256 } from "../src/security/tokens.js";
import { hashPassword } from "../src/security/passwords.js";
import { startFakeKeycloak, type FakeUser } from "./fake-keycloak.js";
import { csrfFrom, formCsrfFrom, loggedIn, ORIGIN, PASSWORD, testApp, type TestApp } from "./helpers.js";

const ACCEPT = "application/json, text/event-stream";
const NEW_PASSWORD = "a brand new passphrase";

let kc: Awaited<ReturnType<typeof startFakeKeycloak>>;
before(async () => { kc = await startFakeKeycloak(); });
after(async () => { await kc.close(); });

type Agent = ReturnType<typeof request.agent>;

/** Makes every session look like its sign-in was 20 minutes ago. */
const ageSessions = (t: TestApp) => t.db.prepare("UPDATE sessions SET created_at = ?").run(Date.now() - 20 * 60_000);

const post = (agent: Agent, path: string, csrf: string, body: Record<string, string> = {}) =>
  agent.post(path).type("form").set("Origin", ORIGIN).send({ _csrf: csrf, ...body });

const linkIn = (html: string) => {
  const m = /<code id="new-link">([^<]+)<\/code>/.exec(html);
  if (!m) throw new Error("no link in page");
  return new URL(m[1]!).pathname;
};

/** Signs in through a one-time link and returns the new agent. */
async function useLink(t: TestApp, path: string, password = NEW_PASSWORD) {
  const agent = request.agent(t.app);
  const page = await agent.get(path);
  assert.equal(page.status, 200, page.text);
  const res = await agent.post(path).type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(page.text), password });
  return { agent, res };
}

async function invite(t: TestApp, admin: { agent: Agent; csrf: string }, email = "bob@example.com", name = "Bob") {
  const res = await post(admin.agent, "/org/admins", admin.csrf, { email, name });
  assert.equal(res.status, 201, res.text);
  return { res, path: linkIn(res.text) };
}

test("users: an invite link lets a new admin set their own password, once", async () => {
  const t = testApp();
  const admin = await loggedIn(t);
  const { res, path } = await invite(t, admin);
  assert.match(path, /^\/org\/welcome\/[A-Za-z0-9_-]{43}$/);
  assert.match(res.text, /Invite link for bob@example\.com/);
  const bob = t.repos.admins.byEmail("bob@example.com")!;
  assert.equal(bob.password_hash, null);
  // Only the hash of the token is stored.
  const token = path.split("/").pop()!;
  const row = t.db.prepare("SELECT token_hash, purpose FROM user_links WHERE admin_id = ?").get(bob.id) as { token_hash: string; purpose: string };
  assert.deepEqual({ ...row }, { token_hash: sha256(token), purpose: "invite" });
  // Bob can't sign in before setting a password.
  const early = await request(t.app).post("/org/login").type("form").set("Origin", ORIGIN)
    .set("Cookie", "cla_csrf_1=" + "x".repeat(43)).send({ _csrf: "x".repeat(43), email: "bob@example.com", password: "" });
  assert.equal(early.status, 401);

  // The page holding the token sends no Referer and isn't cached.
  const page = await request(t.app).get(path);
  // same-origin, not no-referrer: with no-referrer browsers send `Origin: null`
  // on the form's own POST, and the CSRF check would refuse it.
  assert.equal(page.headers["referrer-policy"], "same-origin");
  assert.match(String(page.headers["cache-control"]), /no-store/);
  assert.match(page.text, /<meta name="referrer" content="same-origin">/);
  assert.match(page.text, /value="bob@example\.com" readonly/);

  const short = await useLink(t, path, "short");
  assert.equal(short.res.status, 400);
  const { agent, res: done } = await useLink(t, path);
  assert.equal(done.status, 303);
  assert.equal(done.headers.location, "/org/projects?ok=welcome");
  assert.match((await agent.get("/org/projects")).text, /bob@example\.com/);

  // Used up: the link is gone, and the password works.
  assert.equal((await request(t.app).get(path)).status, 410);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM user_links").get()!.n, 0);
  const again = request.agent(t.app);
  const login = await again.get("/org/login");
  const signIn = await again.post("/org/login").type("form").set("Origin", ORIGIN)
    .send({ _csrf: formCsrfFrom(login.text), email: "bob@example.com", password: NEW_PASSWORD });
  assert.equal(signIn.status, 303, "the new password works");
});

test("users: expired, malformed and other tenants' links don't work", async () => {
  const t = testApp();
  const admin = await loggedIn(t);
  const { path } = await invite(t, admin);
  const token = path.split("/").pop()!;
  t.tenants.create("beta", "Beta");
  assert.equal((await request(t.app).get(`/beta/welcome/${token}`)).status, 410, "a link only works in its own tenant");
  for (const bad of ["x", "a".repeat(43), `${token}x`]) assert.equal((await request(t.app).get(`/org/welcome/${bad}`)).status, 410);
  t.db.prepare("UPDATE user_links SET expires_at = ?").run(Date.now() - 1);
  const expired = await request(t.app).get(path);
  assert.equal(expired.status, 410);
  assert.match(expired.text, /expired or was already used/);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM user_links").get()!.n, 0, "deleted on sight");
});

test("users: a reset link replaces the old one and, once used, ends sessions and revokes API tokens", async () => {
  const t = testApp();
  const admin = await loggedIn(t);
  const bob = await loggedIn(t, "bob@example.com");
  const bobId = t.repos.admins.byEmail("bob@example.com")!.id;
  const { token: apiToken } = t.repos.apiTokens.create(bobId, "laptop", "write", 30);

  const first = linkIn((await post(admin.agent, `/org/admins/${bobId}/link`, admin.csrf)).text);
  const second = await post(admin.agent, `/org/admins/${bobId}/link`, admin.csrf);
  assert.match(second.text, /Password reset link for bob@example\.com/);
  assert.equal((await request(t.app).get(first)).status, 410, "a new link replaces the old one");
  // Creating a link changes nothing yet.
  assert.equal((await bob.agent.get("/org/projects")).status, 200);

  const { res } = await useLink(t, linkIn(second.text));
  assert.equal(res.status, 303);
  assert.equal((await bob.agent.get("/org/projects")).status, 303, "the old session is gone");
  const mcp = await request(t.app).post("/org/mcp").set("Accept", ACCEPT).set("Authorization", `Bearer ${apiToken}`).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(mcp.status, 401, "API tokens are revoked");
  await assert.rejects(loggedIn(t, "bob@example.com"), /login failed/, "the old password no longer works");
});

test("users: changing your password ends every other session, and copies of this one", async () => {
  const t = testApp();
  const here = await loggedIn(t);
  const elsewhere = await loggedIn(t);
  const colleague = await loggedIn(t, "bob@example.com");
  const copied = here.cookies.map((c) => c.split(";")[0]!).filter((c) => !c.endsWith("=")).join("; ");
  const withCopy = () => request(t.app).get("/org/projects").set("Cookie", copied);
  assert.equal((await withCopy()).status, 200);

  // A wrong current password, or a short new one, changes nothing.
  assert.equal((await post(here.agent, "/org/account/password", here.csrf, { current: "not my password", password: NEW_PASSWORD })).status, 400);
  assert.equal((await post(here.agent, "/org/account/password", here.csrf, { current: PASSWORD, password: "short" })).status, 400);
  assert.equal((await elsewhere.agent.get("/org/projects")).status, 200);

  const res = await post(here.agent, "/org/account/password", here.csrf, { current: PASSWORD, password: NEW_PASSWORD });
  assert.equal(res.headers.location, "/org/account?ok=password");
  assert.equal((await here.agent.get("/org/projects")).status, 200, "this browser stays signed in");
  const refused = await elsewhere.agent.get("/org/projects");
  assert.equal(refused.status, 303);
  assert.equal(refused.headers.location, "/org/login");
  assert.equal((await post(elsewhere.agent, "/org/account/password", elsewhere.csrf, { current: NEW_PASSWORD, password: "an attacker's password" })).status, 403);
  assert.equal((await withCopy()).status, 303, "a copy of this browser's old cookie is refused too");
  assert.equal((await colleague.agent.get("/org/projects")).status, 200, "other people stay signed in");
  await assert.rejects(loggedIn(t), /login failed/, "the old password no longer works");
});

test("users: after a password change, the page says API tokens still work and revokes them all when asked", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  await loggedIn(t, "bob@example.com");
  const me = t.repos.admins.byEmail("admin@example.com")!.id;
  const bob = t.repos.admins.byEmail("bob@example.com")!.id;
  const make = (admin: number, name: string) => t.repos.apiTokens.create(admin, name, "read", 30).token;
  const use = async (token: string) => (await request(t.app).get("/org/api/v1/projects").set("Authorization", `Bearer ${token}`)).status;
  const change = async (from: string, to: string, token: string) => {
    const res = await post(agent, "/org/account/password", token, { current: from, password: to });
    assert.equal(res.status, 303);
    return agent.get(res.headers.location!);
  };

  // No tokens, or only expired ones: nothing to say.
  t.repos.apiTokens.create(me, "long gone", "read", 30, { now: Date.now() - 31 * 86_400_000 });
  let page = await change(PASSWORD, NEW_PASSWORD, csrf);
  assert.match(page.text, /Password changed/);
  assert.doesNotMatch(page.text, /still work/);

  const mine = [make(me, "<b>CI</b>"), make(me, "laptop")];
  const theirs = make(bob, "bob's");
  assert.doesNotMatch((await agent.get("/org/account")).text, /still work/, "only after a password change");
  ageSessions(t); // the change itself counts as a recent sign-in
  page = await change(NEW_PASSWORD, PASSWORD, csrfFrom(page.text));
  assert.match(page.text, /Your 2 API tokens still work: laptop, &lt;b&gt;CI&lt;\/b&gt;/);
  assert.match(page.text, /action="\/org\/account\/tokens\/revoke-all"/);
  assert.deepEqual([await use(mine[0]!), await use(mine[1]!)], [200, 200]);

  assert.equal((await post(agent, "/org/account/tokens/revoke-all", "wrong")).status, 403);
  const revoked = await post(agent, "/org/account/tokens/revoke-all", csrfFrom(page.text));
  assert.equal(revoked.headers.location, "/org/account?ok=tokens-revoked");
  assert.match((await agent.get(revoked.headers.location!)).text, /All your API tokens were revoked/);
  assert.deepEqual([await use(mine[0]!), await use(mine[1]!), await use(theirs)], [401, 401, 200], "only your own");
  assert.match((await agent.get("/org/audit")).text, /Revoked all their API tokens/);

  ageSessions(t);
  assert.equal((await post(agent, "/org/account/tokens/revoke-all", csrfFrom((await agent.get("/org/account")).text))).headers.location, "/org/login?reauth=account");
});

test("users: disabling an admin signs them out, revokes their tokens and blocks sign-in until enabled", async () => {
  const t = testApp();
  const admin = await loggedIn(t);
  const bob = await loggedIn(t, "bob@example.com");
  const bobId = t.repos.admins.byEmail("bob@example.com")!.id;
  const { token: apiToken } = t.repos.apiTokens.create(bobId, "laptop", "write", 30);

  const res = await post(admin.agent, `/org/admins/${bobId}/disable`, admin.csrf);
  assert.equal(res.headers.location, "/org/admins?ok=admin-disabled");
  assert.equal((await bob.agent.get("/org/projects")).status, 303);
  const mcp = await request(t.app).post("/org/mcp").set("Accept", ACCEPT).set("Authorization", `Bearer ${apiToken}`).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(mcp.status, 401);
  // Same answer as a wrong password, so it doesn't reveal the account state.
  const page = await request.agent(t.app).get("/org/login");
  const login = await request(t.app).post("/org/login").type("form").set("Origin", ORIGIN)
    .set("Cookie", String(page.headers["set-cookie"]).split(";")[0]!).send({ _csrf: formCsrfFrom(page.text), email: "bob@example.com", password: PASSWORD });
  assert.equal(login.status, 401);
  assert.match(login.text, /Email or password is incorrect/);
  assert.match((await admin.agent.get("/org/admins")).text, /Disabled/);
  assert.equal((await post(admin.agent, `/org/admins/${bobId}/link`, admin.csrf)).status, 404, "no links for disabled admins");

  await post(admin.agent, `/org/admins/${bobId}/enable`, admin.csrf);
  await loggedIn(t, "bob@example.com");
});

test("users: admins can't disable, remove or reset themselves, and a tenant always keeps an active admin", async () => {
  const t = testApp();
  const admin = await loggedIn(t);
  const me = t.repos.admins.byEmail("admin@example.com")!;
  for (const action of ["disable", "delete", "link"]) {
    await post(admin.agent, `/org/admins/${me.id}/${action}`, admin.csrf);
  }
  assert.equal(t.repos.admins.byId(me.id)!.disabled_at, null);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM user_links").get()!.n, 0);
  assert.equal((await admin.agent.get("/org/projects")).status, 200);
  assert.doesNotMatch((await admin.agent.get("/org/admins")).text, new RegExp(`/org/admins/${me.id}/`));
  assert.equal(t.repos.admins.activeCount(), 1);
});

test("users: managing admins and API tokens needs a recent sign-in", async () => {
  const t = testApp();
  const admin = await loggedIn(t);
  ageSessions(t);
  const stale = await post(admin.agent, "/org/admins", admin.csrf, { email: "bob@example.com" });
  assert.equal(stale.status, 303);
  assert.equal(stale.headers.location, "/org/login?reauth=admins");
  assert.equal(t.repos.admins.byEmail("bob@example.com"), undefined, "nothing happened");
  const tokens = await post(admin.agent, "/org/account/tokens", admin.csrf, { name: "x", scope: "read", days: "30" });
  assert.equal(tokens.headers.location, "/org/login?reauth=account");
  // Reading is fine.
  assert.equal((await admin.agent.get("/org/admins")).status, 200);

  const page = await admin.agent.get("/org/login?reauth=admins");
  assert.equal(page.status, 200, "signed-in admins get the form instead of a redirect");
  assert.match(page.text, /sign in again to continue/);
  assert.match(page.text, /name="reauth" value="admins"/);
  assert.match(page.text, /value="admin@example\.com"/);
  const again = await admin.agent.post("/org/login").type("form").set("Origin", ORIGIN)
    .send({ _csrf: formCsrfFrom(page.text), email: "admin@example.com", password: PASSWORD, reauth: "admins" });
  assert.equal(again.headers.location, "/org/admins");
  const csrf = csrfFrom((await admin.agent.get("/org/admins")).text);
  assert.equal((await post(admin.agent, "/org/admins", csrf, { email: "bob@example.com" })).status, 201);

  // Unknown return keys are ignored rather than followed.
  const odd = await admin.agent.get("/org/login?reauth=https://evil.example");
  assert.equal(odd.status, 303);
  assert.equal(odd.headers.location, "/org/projects");
});

/* ------------------------------------------------------------ Keycloak -- */

const ROLE = "changelog-admin";
const alice: FakeUser = { sub: "u-alice", email: "alice@acme.test", name: "Alice", accessRoles: { changelog: [ROLE] } };
const kcApp = () => testApp({ OIDC_ISSUER_URL: kc.issuer, OIDC_CLIENT_ID: kc.clientId, OIDC_CLIENT_SECRET: kc.clientSecret, MCP_OAUTH_CLIENTS: "mcp-client" });

async function kcSignIn(t: TestApp, user: FakeUser, agent = request.agent(t.app), start = "/org/login/oidc") {
  const s = await agent.get(start);
  assert.equal(s.status, 303, s.text);
  const res = await agent.get(kc.authorize(s.headers.location!, user));
  return { agent, start: s, res };
}

test("users: with Keycloak, signing in again forces Keycloak to ask for credentials (max_age=0)", async () => {
  const t = kcApp();
  const { agent } = await kcSignIn(t, alice);
  const csrf = csrfFrom((await agent.get("/org/account")).text);
  ageSessions(t);
  const stale = await post(agent, "/org/account/tokens", csrf, { name: "x", scope: "read", days: "30" });
  assert.equal(stale.headers.location, "/org/login?reauth=account");
  const page = await agent.get("/org/login?reauth=account");
  assert.match(page.text, /href="\/org\/login\/oidc\?reauth=account"/);

  // A silent SSO sign-in (old auth_time) doesn't count as signing in again.
  const silent = await kcSignIn(t, { ...alice, authTime: Math.floor(Date.now() / 1000) - 3600 }, agent, "/org/login/oidc?reauth=account");
  assert.equal(kc.lastMaxAge, "0");
  assert.equal(silent.res.status, 400);

  const fresh = await kcSignIn(t, alice, agent, "/org/login/oidc?reauth=account");
  assert.equal(fresh.res.status, 200);
  assert.match(fresh.res.text, /content="0;url=\/org\/account"/);
  const csrf2 = csrfFrom((await agent.get("/org/account")).text);
  assert.equal((await post(agent, "/org/account/tokens", csrf2, { name: "x", scope: "read", days: "30" })).status, 201);

  // An ordinary sign-in doesn't send max_age.
  await kcSignIn(t, alice);
  assert.equal(kc.lastMaxAge, null);
});

test("users: a disabled Keycloak admin can't sign in to the dashboard or MCP, even holding the role", async () => {
  const t = kcApp();
  await kcSignIn(t, alice);
  const id = t.repos.admins.byEmail("alice@acme.test")!.id;
  t.repos.admins.setDisabled(id, true);
  const { res } = await kcSignIn(t, alice);
  assert.equal(res.status, 403);
  assert.match(res.text, /disabled/);
  const token = await kc.accessToken({ sub: "u-alice", email: "alice@acme.test", name: "Alice", azp: "mcp-client", aud: [kc.clientId], resource_access: { [kc.clientId]: { roles: [ROLE] } } });
  const mcp = await request(t.app).post("/org/mcp").set("Accept", ACCEPT).set("Authorization", `Bearer ${token}`).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(mcp.status, 403);
  assert.match(mcp.body.error.message, /disabled/);
});

/* ----------------------------------------------------------- audit log -- */

test("audit: security-relevant events are recorded per tenant and shown escaped", async () => {
  const t = testApp();
  t.tenants.create("beta", "Beta");
  const beta = await loggedIn(t, "b@example.com", "beta");
  const admin = await loggedIn(t);
  const { path } = await invite(t, admin, "eve@example.com", "<img src=x onerror=alert(1)>");
  await useLink(t, path);
  const eveId = t.repos.admins.byEmail("eve@example.com")!.id;
  await post(admin.agent, `/org/admins/${eveId}/disable`, admin.csrf);
  const created = await post(admin.agent, "/org/account/tokens", admin.csrf, { name: "<b>bold</b>", scope: "read", days: "30" });
  assert.equal(created.status, 201);

  const actions = t.repos.audit.list().map((e) => e.action).reverse();
  assert.deepEqual(actions, ["user.signed_in", "user.invited", "user.password_set", "user.disabled", "token.created"]);
  const signIn = t.repos.audit.list().find((e) => e.action === "user.signed_in")!;
  assert.equal(signIn.actor_label, "admin@example.com");
  assert.ok(signIn.ip);

  const page = await admin.agent.get("/org/audit");
  assert.equal(page.status, 200);
  assert.match(page.text, /Invited an admin/);
  assert.match(page.text, /Disabled an admin/);
  assert.doesNotMatch(page.text, /<b>bold<\/b>/);
  assert.match(page.text, /&lt;b&gt;bold&lt;\/b&gt;/);
  // Other tenants see only their own events.
  const betaPage = await beta.agent.get("/beta/audit");
  assert.doesNotMatch(betaPage.text, /eve@example\.com|admin@example\.com/);
  assert.match(betaPage.text, /b@example\.com/);
});

test("audit: failed sign-ins of existing admins are recorded, unknown emails are not", async () => {
  const t = testApp();
  t.repos.admins.create("a@example.com", await hashPassword(PASSWORD));
  for (const email of ["a@example.com", "nobody@example.com"]) {
    const agent = request.agent(t.app);
    const page = await agent.get("/org/login");
    await agent.post("/org/login").type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(page.text), email, password: "wrong password" });
  }
  const events = t.repos.audit.list();
  assert.equal(events.length, 1);
  assert.equal(events[0]!.action, "user.sign_in_failed");
  assert.equal(events[0]!.actor_label, "a@example.com");
});
