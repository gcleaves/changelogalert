import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { startFakeKeycloak, type FakeUser } from "./fake-keycloak.js";
import { csrfFrom, formCsrfFrom, loggedIn, ORIGIN, testApp, type TestApp } from "./helpers.js";
import { createMcpAuth, McpAuthError, type TenantProvider } from "../src/security/mcpAuth.js";
import type { Oidc } from "../src/security/oidc.js";

type Kc = Awaited<ReturnType<typeof startFakeKeycloak>>;
let kcA: Kc;
let kcB: Kc;
before(async () => {
  kcA = await startFakeKeycloak("app-a", "secret-a");
  kcB = await startFakeKeycloak("app-b", "secret-b");
});
after(async () => { await kcA.close(); await kcB.close(); });

const KEY = randomBytes(32).toString("base64");
const ACCEPT = "application/json, text/event-stream";
const boss: FakeUser = { sub: "b-boss", email: "boss@beta.test", name: "Boss" };

/** Tenant "beta" on its own provider (kcB), anyone @beta.test joins; returns a signed-in agent of boss. */
async function betaOnOwnProvider(): Promise<{ t: TestApp; agent: ReturnType<typeof request.agent> }> {
  const t = testApp({ ENCRYPTION_KEY: KEY, TENANT_OIDC_ALLOW_PRIVATE: "true" });
  t.tenants.create("beta", "Beta Inc");
  const { agent, csrf } = await loggedIn(t, boss.email!, "beta");
  const save = await agent.post("/beta/settings/sign-in").type("form").set("Origin", ORIGIN)
    .send({ _csrf: csrf, preset: "keycloak", issuer: kcB.issuer, client_id: kcB.clientId, client_secret: kcB.clientSecret, domains: "beta.test" });
  assert.equal(save.status, 303, save.text);
  const start = await agent.get("/beta/login/oidc?test=1");
  const back = await agent.get(kcB.authorize(start.headers.location!, boss));
  await agent.get(/url=([^"]+)"/.exec(back.text)![1]!);
  const page = await agent.get("/beta/settings/sign-in");
  assert.equal((await agent.post("/beta/settings/sign-in/activate").type("form").set("Origin", ORIGIN).send({ _csrf: csrfFrom(page.text) })).status, 303);
  // Sign in again with the provider (activation signs everyone out).
  const signed = request.agent(t.app);
  const s2 = await signed.get("/beta/login/oidc");
  assert.equal((await signed.get(kcB.authorize(s2.headers.location!, boss))).status, 200);
  return { t, agent: signed };
}

async function setClients(agent: ReturnType<typeof request.agent>, clients: string) {
  const page = await agent.get("/beta/settings/sign-in");
  return agent.post("/beta/settings/sign-in/mcp").type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(page.text), clients });
}

const call = (t: TestApp, token: string, tenant = "beta") =>
  request(t.app).post(`/${tenant}/mcp`).set("Accept", ACCEPT).set("Authorization", `Bearer ${token}`).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });

const claims = (over: Record<string, unknown> = {}) => ({ sub: "b-boss", email: "boss@beta.test", azp: "claude", aud: [kcB.clientId], ...over });

test("mcp+own provider: off until the tenant lists an MCP client, then its access tokens work", async () => {
  const { t, agent } = await betaOnOwnProvider();
  const token = await kcB.accessToken(claims());
  assert.equal((await request(t.app).get("/.well-known/oauth-protected-resource/beta/mcp")).status, 404);
  assert.equal((await call(t, token)).status, 401);

  const page = await agent.get("/beta/settings/sign-in");
  assert.match(page.text, /AI assistants \(MCP\)/);
  assert.equal((await setClients(agent, "claude\nnaïve")).status, 400);
  // The dashboard's own client is refused: a separate client for assistants only.
  assert.equal((await setClients(agent, `claude\n${kcB.clientId}`)).status, 400);
  const saved = await setClients(agent, "claude\n");
  assert.equal(saved.status, 303, saved.text);

  const meta = await request(t.app).get("/.well-known/oauth-protected-resource/beta/mcp");
  assert.equal(meta.status, 200);
  assert.deepEqual(meta.body.authorization_servers, [kcB.issuer]);
  const none = await request(t.app).post("/beta/mcp").set("Accept", ACCEPT).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(none.headers["www-authenticate"], `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/beta/mcp"`);

  const ok = await call(t, token);
  assert.equal(ok.status, 200, ok.text);
  // The token's audience may also be the /mcp URL itself.
  assert.equal((await call(t, await kcB.accessToken(claims({ aud: `${ORIGIN}/beta/mcp` })))).status, 200);
  // The account page says assistants sign in with the provider.
  assert.match((await agent.get("/beta/account")).text, /sign in with Keycloak when asked|sign in with .* when asked/);

  const log = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'signin.mcp_clients'").get() as { detail: string };
  assert.deepEqual(JSON.parse(log.detail).to, ["claude"]);
});

test("mcp+own provider: tokens of the wrong client, audience, type, issuer, key or age are refused", async () => {
  const { t, agent } = await betaOnOwnProvider();
  await setClients(agent, "claude");
  const bad = [
    await kcB.accessToken(claims({ azp: "other-app" })),
    await kcB.accessToken(claims({ aud: ["account"] })),
    await kcB.accessToken(claims({ typ: "ID" })),
    await kcB.accessToken(claims({ nonce: "n" })),
    await kcB.accessToken(claims(), { forge: true }),
    await kcA.accessToken(claims()), // another tenant's provider
    await kcB.accessToken(claims({ exp: Math.floor(Date.now() / 1000) - 120 })),
  ];
  for (const [i, token] of bad.entries()) {
    const r = await call(t, token);
    assert.equal(r.status, 401, `token ${i}: ${r.text}`);
    assert.match(r.headers["www-authenticate"] ?? "", /error="invalid_token"/, `token ${i}`);
  }
  // A good token for beta's provider is no use on another tenant's /mcp.
  assert.equal((await call(t, await kcB.accessToken(claims()), "org")).status, 401);

  // A client taken off the list stops at once, even for a token accepted a moment ago.
  await setClients(agent, "claude\nold-app");
  const old = await kcB.accessToken(claims({ azp: "old-app" }));
  assert.equal((await call(t, old)).status, 200);
  await setClients(agent, "claude");
  assert.equal((await call(t, old)).status, 401);

  // Refusals stay 401s with a usable challenge whatever the provider's label holds.
  t.db.prepare("UPDATE tenants SET oidc = json_set(oidc, '$.label', 'Beta – SSO') WHERE slug = 'beta'").run();
  const r = await call(t, await kcB.accessToken(claims({ azp: "other-app" })));
  assert.equal(r.status, 401);
  assert.match(r.headers["www-authenticate"] ?? "", /error_description="This Beta \? SSO client/);
});

test("mcp+own provider: the membership rules decide, with userinfo when the token has no email", async () => {
  const { t, agent } = await betaOnOwnProvider();
  await setClients(agent, "claude");
  const beta = t.reposFor(t.tenants.bySlug("beta")!);

  // Joins by the allowed domain, as at sign-in.
  assert.equal((await call(t, await kcB.accessToken(claims({ sub: "carol", email: "carol@beta.test" })))).status, 200);
  assert.equal(beta.admins.byEmail("carol@beta.test")!.source, "domain");
  const eve = await call(t, await kcB.accessToken(claims({ sub: "eve", email: "eve@else.test" })));
  assert.equal(eve.status, 403);
  assert.match(eve.headers["www-authenticate"] ?? "", /insufficient_scope/);
  // Unverified emails don't join.
  assert.equal((await call(t, await kcB.accessToken(claims({ sub: "mal", email: "mal@beta.test", email_verified: false })))).status, 403);

  // No email in the access token: userinfo supplies it.
  const dan: FakeUser = { sub: "dan", email: "dan@beta.test", userinfo: { email_verified: true } };
  const noEmail = await kcB.accessToken({ sub: "dan", azp: "claude", aud: [kcB.clientId], email_verified: undefined }, { userinfo: dan });
  assert.equal((await call(t, noEmail)).status, 200);
  assert.ok(beta.admins.byEmail("dan@beta.test"));

  // userinfo's "verified" is about userinfo's own email, never the token's.
  const swapped = await kcB.accessToken({ sub: "mel", email: "victim@beta.test", azp: "claude", aud: [kcB.clientId], email_verified: undefined },
    { userinfo: { sub: "mel", email: "mel@else.test", userinfo: { email_verified: true } } });
  t.db.prepare("UPDATE tenants SET oidc = json_set(oidc, '$.claim', json('{\"path\":\"groups\",\"value\":\"x\",\"required\":false}')) WHERE slug = 'beta'").run();
  assert.equal((await call(t, swapped)).status, 403);
  assert.equal(beta.admins.byEmail("victim@beta.test"), undefined);
  t.db.prepare("UPDATE tenants SET oidc = json_set(oidc, '$.claim', json('null')) WHERE slug = 'beta'").run();

  // Disabled admins are refused, even with a token that was accepted before.
  const carolToken = await kcB.accessToken(claims({ sub: "carol", email: "carol@beta.test" }));
  assert.equal((await call(t, carolToken)).status, 200);
  beta.admins.setDisabled(beta.admins.byEmail("carol@beta.test")!.id, true);
  assert.equal((await call(t, carolToken)).status, 403);
});

test("mcp+own provider: leaving the provider turns MCP sign-in off", async () => {
  const { t, agent } = await betaOnOwnProvider();
  await setClients(agent, "claude");
  const page = await agent.get("/beta/settings/sign-in");
  const res = await agent.post("/beta/settings/sign-in/password").type("form").set("Origin", ORIGIN)
    .send({ _csrf: csrfFrom(page.text), password: "a brand new password" });
  assert.equal(res.status, 303, res.text);
  assert.equal(t.signIn.mcpClients(t.tenants.bySlug("beta")!).length, 0);
  assert.equal((await request(t.app).get("/.well-known/oauth-protected-resource/beta/mcp")).status, 404);
  assert.equal((await call(t, await kcB.accessToken(claims()))).status, 401);
});

/* ------------------------------------------------- Google (opaque) -- */

test("mcp+google: opaque tokens are checked with tokeninfo (client and expiry), then the rules apply", async () => {
  const t = testApp();
  const repos = t.reposFor(t.tenants.bySlug("org")!);
  const settings = {
    preset: "google" as const, issuer: "https://accounts.google.com", clientId: "dash.apps.googleusercontent.com", label: "Google",
    domains: ["acme.com"], claim: null, hostedDomain: "acme.com",
  };
  const users: Record<string, Record<string, unknown>> = {
    good: { azp: "claude.apps", sub: "g1", email: "ann@acme.com", email_verified: "true", exp: String(Math.floor(Date.now() / 1000) + 600) },
    other: { azp: "someone-elses-app", sub: "g1", email: "ann@acme.com", email_verified: "true", exp: String(Math.floor(Date.now() / 1000) + 600) },
    gmail: { azp: "claude.apps", sub: "g2", email: "bob@acme.com", email_verified: "true", exp: String(Math.floor(Date.now() / 1000) + 600) },
  };
  const hd: Record<string, string | undefined> = { g1: "acme.com", g2: undefined };
  let tokeninfoCalls = 0;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    assert.equal(url, "https://tokeninfo.test/");
    assert.equal(init.method, "POST"); // the token never goes in a URL
    tokeninfoCalls++;
    const token = new URLSearchParams(String(init.body)).get("access_token")!;
    const u = users[token];
    return u ? Response.json(u) : Response.json({ error: "invalid_token" }, { status: 400 });
  }) as unknown as typeof fetch;
  const oidc = { userinfo: async (_t: string, sub: string) => ({ sub, name: "Ann", hd: hd[sub] }) } as unknown as Oidc;
  const p: TenantProvider = { oidc, settings, clients: ["claude.apps"], key: "1:x" };
  const auth = createMcpAuth({ apiTokens: t.repos.apiTokens, apiTokensEnabled: true, keycloak: null, tenantProvider: () => p, fetch: fakeFetch, googleTokeninfo: "https://tokeninfo.test/" });
  const at = { repos, resource: `${ORIGIN}/org/mcp` };
  const fails = async (token: string) => {
    try { await auth.authenticate(`Bearer ${token}`, at); } catch (err) { return err as McpAuthError; }
    assert.fail("accepted");
  };

  const who = await auth.authenticate("Bearer good", at);
  assert.equal(who.admin.email, "ann@acme.com");
  assert.equal(who.admin.oidc_subject, "https://accounts.google.com g1");
  await auth.authenticate("Bearer good", at);
  assert.equal(tokeninfoCalls, 1); // cached
  assert.equal((await fails("other")).status, 401); // issued to another app: userinfo alone would have let it in
  assert.equal((await fails("expired-or-unknown")).status, 401);
  assert.equal((await fails("gmail")).status, 403); // not in the Workspace domain
});
