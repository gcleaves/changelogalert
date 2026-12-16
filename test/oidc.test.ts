import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import request from "supertest";
import { openDatabase, SCHEMA_VERSION } from "../src/db.js";
import { clientIp, TRUSTED_PROXIES } from "../src/security/clientIp.js";
import { hashPassword } from "../src/security/passwords.js";
import { startFakeKeycloak, type FakeUser } from "./fake-keycloak.js";
import { csrfFrom, formCsrfFrom, ORIGIN, PASSWORD, testApp } from "./helpers.js";

let kc: Awaited<ReturnType<typeof startFakeKeycloak>>;
before(async () => { kc = await startFakeKeycloak(); });
after(async () => { await kc.close(); });

const ROLE = "changelog-admin";
const alice: FakeUser = { sub: "u-alice", email: "alice@acme.test", name: "Alice A", accessRoles: { changelog: [ROLE] } };

function oidcApp(extra: Record<string, string> = {}) {
  return testApp({ OIDC_ISSUER_URL: kc.issuer, OIDC_CLIENT_ID: kc.clientId, OIDC_CLIENT_SECRET: kc.clientSecret, ...extra });
}

/** Runs the browser side of a Keycloak sign-in; returns the agent and the callback response. */
async function signIn(t: ReturnType<typeof oidcApp>, user: FakeUser, opts: { state?: string; skipCookie?: boolean } = {}) {
  const agent = request.agent(t.app);
  const start = await agent.get("/org/login/oidc");
  assert.equal(start.status, 303, start.text);
  const callback = kc.authorize(start.headers.location!, user, opts);
  const res = opts.skipCookie ? await request(t.app).get(callback) : await agent.get(callback);
  return { agent, start, res };
}

test("keycloak: an account with the client role signs in and gets a dashboard session", async () => {
  const t = oidcApp();
  const { agent, start, res } = await signIn(t, alice);

  const auth = new URL(start.headers.location!);
  assert.equal(auth.origin + auth.pathname, `${kc.issuer}/protocol/openid-connect/auth`);
  assert.equal(auth.searchParams.get("client_id"), "changelog");
  assert.equal(auth.searchParams.get("redirect_uri"), `${ORIGIN}/org/login/oidc/callback`);
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.ok(auth.searchParams.get("state") && auth.searchParams.get("nonce"));
  // The round-trip cookie must survive the top-level navigation back from Keycloak.
  const pending = ([] as string[]).concat(start.headers["set-cookie"] ?? []).find((c) => c.startsWith("cla_oidc_1="))!;
  assert.match(pending, /HttpOnly/);
  assert.match(pending, /SameSite=Lax/);
  assert.match(pending, /Max-Age=600/);

  assert.equal(res.status, 200);
  assert.match(res.text, /http-equiv="refresh" content="0;url=\/org\/projects"/);
  assert.equal((await agent.get("/org/projects")).status, 200);

  const admin = t.repos.admins.byEmail("alice@acme.test")!;
  assert.equal(admin.name, "Alice A");
  assert.equal(admin.password_hash, null);
  assert.equal(admin.oidc_subject, `${kc.issuer} u-alice`);
  assert.ok(admin.last_login_at);
});

test("keycloak: no role, no access; roles on another client or from another client's token don't count", async () => {
  const t = oidcApp();
  const cases: FakeUser[] = [
    { sub: "u-1", email: "bob@acme.test", accessRoles: { changelog: ["viewer"] } },
    { sub: "u-2", email: "bob@acme.test", accessRoles: { "other-app": [ROLE] } },
    { sub: "u-3", email: "bob@acme.test", accessRoles: { changelog: [ROLE] }, azp: "other-app" },
  ];
  for (const user of cases) {
    const { agent, res } = await signIn(t, user);
    assert.equal(res.status, 403, user.sub);
    assert.match(res.text, /changelog-admin/);
    // Still signed in at Keycloak: offer its sign-out page, to come back with another account.
    const signOut = /<a class="button primary block" href="([^"]+)">Sign out of Keycloak<\/a>/.exec(res.text)?.[1]?.replaceAll("&amp;", "&");
    assert.ok(signOut, user.sub);
    const u = new URL(signOut);
    assert.equal(u.pathname, "/realms/test/protocol/openid-connect/logout");
    assert.equal(u.searchParams.get("post_logout_redirect_uri"), "http://localhost:4000/org/login?signed_out=1");
    assert.equal(u.searchParams.get("client_id"), "changelog");
    assert.equal(u.searchParams.has("id_token_hint"), false);
    assert.equal((await agent.get("/org/projects").set("Accept", "text/html")).status, 303, user.sub);
  }
  assert.equal(t.repos.admins.count(), 0);
});

test("keycloak: the role is also accepted from the ID token (User Client Role mapper)", async () => {
  const t = oidcApp();
  const { res } = await signIn(t, { sub: "u-9", email: "carol@acme.test", idTokenRoles: { changelog: [ROLE] } });
  assert.equal(res.status, 200);
});

test("keycloak: a custom role name and allowed email domains are enforced", async () => {
  const t = oidcApp({ OIDC_ADMIN_ROLE: "editor", OIDC_ALLOWED_EMAIL_DOMAINS: "acme.test, acme.dev" });
  assert.equal((await signIn(t, { ...alice, accessRoles: { changelog: ["editor"] } })).res.status, 200);
  assert.equal((await signIn(t, { ...alice, accessRoles: { changelog: [ROLE] } })).res.status, 403);
  const other = await signIn(t, { sub: "u-x", email: "x@evil.test", accessRoles: { changelog: ["editor"] } });
  assert.equal(other.res.status, 403);
  assert.match(other.res.text, /limited to verified acme\.test, acme\.dev/);
  const unverified = await signIn(t, { sub: "u-y", email: "y@acme.test", email_verified: false, accessRoles: { changelog: ["editor"] } });
  assert.equal(unverified.res.status, 403);
});

test("keycloak: tampered state, a wrong nonce, a missing round-trip cookie or a replayed code all fail", async () => {
  const t = oidcApp();
  assert.equal((await signIn(t, alice, { state: "forged" })).res.status, 400);
  assert.equal((await signIn(t, { ...alice, badNonce: true })).res.status, 400);
  const noCookie = await signIn(t, alice, { skipCookie: true });
  assert.equal(noCookie.res.status, 400);
  assert.match(noCookie.res.text, /expired/);

  const agent = request.agent(t.app);
  const start = await agent.get("/org/login/oidc");
  const callback = kc.authorize(start.headers.location!, alice);
  assert.equal((await agent.get(callback)).status, 200);
  assert.equal((await agent.get(callback)).status, 400, "the round-trip cookie is single-use");
  assert.equal(t.repos.admins.count(), 1);
});

test("keycloak: Keycloak reporting an error (e.g. cancelled) shows a message", async () => {
  const t = oidcApp();
  const agent = request.agent(t.app);
  const start = await agent.get("/org/login/oidc");
  const state = new URL(start.headers.location!).searchParams.get("state")!;
  const res = await agent.get(`/org/login/oidc/callback?error=access_denied&state=${state}`);
  assert.equal(res.status, 403);
  assert.match(res.text, /cancelled/);
});

test("keycloak: an unreachable Keycloak shows a message instead of crashing", async () => {
  const t = testApp({ OIDC_ISSUER_URL: "http://127.0.0.1:9/realms/none", OIDC_CLIENT_ID: "x" });
  const res = await request(t.app).get("/org/login/oidc");
  assert.equal(res.status, 503);
  assert.match(res.text, /Can.+t reach Keycloak/);
});

test("keycloak: password sign-in, setup and adding password admins are off unless PASSWORD_LOGIN=true", async () => {
  const t = oidcApp();
  assert.equal(t.setup.token, null);
  assert.equal((await request(t.app).get("/org/setup")).headers.location, "/org/login");
  const agent = request.agent(t.app);
  const login = await agent.get("/org/login");
  assert.match(login.text, /href="\/org\/login\/oidc"/);
  assert.doesNotMatch(login.text, /type="password"/);
  t.repos.admins.create("old@acme.test", await hashPassword(PASSWORD));
  const res = await agent.post("/org/login").type("form").set("Origin", ORIGIN).send({ email: "old@acme.test", password: PASSWORD, _csrf: csrfFrom(login.text) });
  assert.equal(res.status, 404);

  const { agent: kcAgent } = await signIn(t, alice);
  const page = await kcAgent.get("/org/admins");
  assert.match(page.text, /changelog-admin/);
  assert.doesNotMatch(page.text, /action="\/admins"/);
  const add = await kcAgent.post("/org/admins").type("form").set("Origin", ORIGIN).send({ email: "new@acme.test", password: PASSWORD, _csrf: csrfFrom(page.text) });
  assert.equal(add.status, 404);
  assert.equal(t.repos.admins.byEmail("new@acme.test"), undefined);
  assert.match((await kcAgent.get("/org/account")).text, /managed by Keycloak/);
});

test("keycloak: PASSWORD_LOGIN=true keeps a break-glass password form", async () => {
  const t = oidcApp({ PASSWORD_LOGIN: "true" });
  t.repos.admins.create("root@acme.test", await hashPassword(PASSWORD));
  const agent = request.agent(t.app);
  const page = await agent.get("/org/login");
  assert.match(page.text, /Sign in with Keycloak/);
  assert.match(page.text, /type="password"/);
  const res = await agent.post("/org/login").type("form").set("Origin", ORIGIN).send({ email: "root@acme.test", password: PASSWORD, _csrf: formCsrfFrom(page.text) });
  assert.equal(res.status, 303);
});

test("keycloak: an existing password admin is linked on a verified email, never on an unverified one", async () => {
  const t = oidcApp();
  const id = t.repos.admins.create("alice@acme.test", await hashPassword(PASSWORD));
  assert.equal((await signIn(t, { ...alice, email_verified: false })).res.status, 409);
  assert.equal(t.repos.admins.byId(id)!.oidc_subject, null);
  assert.equal((await signIn(t, alice)).res.status, 200);
  assert.equal(t.repos.admins.byId(id)!.oidc_subject, `${kc.issuer} u-alice`);
  // Another Keycloak account with the same email can't take it over.
  assert.equal((await signIn(t, { ...alice, sub: "u-mallory" })).res.status, 409);
  assert.equal(t.repos.admins.count(), 1);
});

test("keycloak: email and name follow Keycloak; the subject, not the email, identifies the admin", async () => {
  const t = oidcApp();
  await signIn(t, alice);
  await signIn(t, { ...alice, email: "alice.new@acme.test", name: "Alice B" });
  const admins = t.repos.admins.list();
  assert.equal(admins.length, 1);
  assert.equal(admins[0]!.email, "alice.new@acme.test");
  assert.equal(admins[0]!.name, "Alice B");
});

test("keycloak: signing out ends the Keycloak session too", async () => {
  const t = oidcApp();
  const { agent } = await signIn(t, alice);
  const csrf = csrfFrom((await agent.get("/org/projects")).text);
  const res = await agent.post("/org/logout").type("form").set("Origin", ORIGIN).send({ _csrf: csrf });
  assert.equal(res.status, 303);
  const out = new URL(res.headers.location!);
  assert.equal(out.origin + out.pathname, `${kc.issuer}/protocol/openid-connect/logout`);
  assert.equal(out.searchParams.get("post_logout_redirect_uri"), `${ORIGIN}/org/login?signed_out=1`);
  assert.equal(out.searchParams.get("client_id"), "changelog");
  assert.ok(out.searchParams.get("id_token_hint"));
  assert.equal((await agent.get("/org/projects").set("Accept", "text/html")).status, 303);
  assert.match((await request(t.app).get("/org/login?signed_out=1")).text, /signed out/);
});

test("keycloak: the CSP lets the sign-out form redirect to Keycloak, and nowhere else", async () => {
  const t = oidcApp();
  const csp = (await request(t.app).get("/org/login")).headers["content-security-policy"]!;
  assert.match(csp, new RegExp(`form-action 'self' ${new URL(kc.issuer).origin.replace(/[.]/g, "\\.")};`));
  const plain = (await request(testApp().app).get("/org/login")).headers["content-security-policy"]!;
  assert.match(plain, /form-action 'self';/);
});

test("config: Keycloak must be https except on localhost, and needs a client id", () => {
  assert.throws(() => testApp({ OIDC_ISSUER_URL: "http://auth.example.com/realms/x", OIDC_CLIENT_ID: "c" }), /https/);
  assert.throws(() => testApp({ OIDC_ISSUER_URL: "https://auth.example.com/realms/x" }), /OIDC_CLIENT_ID/);
  const t = testApp({ OIDC_ISSUER_URL: "https://auth.example.com/realms/x", OIDC_CLIENT_ID: "c" });
  assert.equal(t.config.passwordLogin, false);
  assert.equal(t.config.sessionMaxMs, 24 * 3600_000);
});

test("migrations keep admins and entry authors, and move old data into the default tenant", () => {
  const file = path.join(os.tmpdir(), `cla-migrate-${process.pid}.db`);
  const v1 = new DatabaseSync(file);
  // The schema as migration 1 shipped it.
  v1.exec(`
    CREATE TABLE admins (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_login_at INTEGER);
    CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE, csrf_token TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, public_key TEXT NOT NULL UNIQUE, identity_secret TEXT NOT NULL, require_identity INTEGER NOT NULL DEFAULT 0, allowed_origins TEXT NOT NULL DEFAULT '[]', theme TEXT NOT NULL DEFAULT '{}', labels TEXT NOT NULL DEFAULT '{}', custom_css TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE entries (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', body_md TEXT NOT NULL DEFAULT '', body_html TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'new', status TEXT NOT NULL DEFAULT 'draft', published_at INTEGER, author_id INTEGER REFERENCES admins(id) ON DELETE SET NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE entry_views (entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_key TEXT NOT NULL, seen_at INTEGER NOT NULL, opened_at INTEGER, PRIMARY KEY (entry_id, user_key)) WITHOUT ROWID;
    INSERT INTO admins VALUES (7, 'a@x.test', 'hash', 1, NULL);
    INSERT INTO sessions VALUES ('h', 7, 'c', 1, 1);
    INSERT INTO projects VALUES (1, 'p', 'P', 'pk', 'sk', 0, '[]', '{}', '{}', '', 1, 1);
    INSERT INTO entries (id, project_id, title, author_id, created_at, updated_at) VALUES (1, 1, 'T', 7, 1, 1);
    INSERT INTO entries (id, project_id, title, status, published_at, created_at, updated_at) VALUES (2, 1, 'Live', 'published', 1000, 1, 1);
    INSERT INTO entries (id, project_id, title, status, published_at, created_at, updated_at) VALUES (3, 1, 'Scheduled', 'published', 32503680000000, 1, 1);
    PRAGMA user_version = 1;
  `);
  v1.close();
  // Data from before tenants needs to know which tenant to move into.
  assert.throws(() => openDatabase(file), /DEFAULT_TENANT_SLUG/);
  const db = openDatabase(file, { defaultTenant: { slug: "acme", name: "Acme" } });
  try {
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
    const tenant = db.prepare("SELECT id, slug, name FROM tenants").all();
    assert.equal(tenant.length, 1);
    assert.deepEqual({ ...tenant[0] }, { id: 1, slug: "acme", name: "Acme" });
    assert.deepEqual({ ...db.prepare("SELECT id, tenant_id, email, password_hash, oidc_subject FROM admins").get() }, { id: 7, tenant_id: 1, email: "a@x.test", password_hash: "hash", oidc_subject: null });
    assert.deepEqual({ ...db.prepare("SELECT id, tenant_id, slug, public_key FROM projects").get() }, { id: 1, tenant_id: 1, slug: "p", public_key: "pk" });
    assert.equal((db.prepare("SELECT author_id FROM entries WHERE id = 1").get() as { author_id: number }).author_id, 7);
    // Publish notifications: updates live before the upgrade count as sent; drafts and scheduled ones don't.
    const notified = db.prepare("SELECT id, notified_at IS NOT NULL AS sent FROM entries ORDER BY id").all().map((r) => ({ ...r }));
    assert.deepEqual(notified, [{ id: 1, sent: 0 }, { id: 2, sent: 1 }, { id: 3, sent: 0 }]);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n, 0, "sessions are dropped: everyone signs in again at the tenant URL");
    assert.equal((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys, 1);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    // Deleting the admin still nulls entry authors through the rebuilt table.
    db.exec("DELETE FROM admins WHERE id = 7");
    assert.equal((db.prepare("SELECT author_id FROM entries WHERE id = 1").get() as { author_id: number | null }).author_id, null);
  } finally {
    db.close();
    for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
  }
});

test("client IP: CF-Connecting-IP is believed only from a Cloudflare edge behind a trusted proxy", async () => {
  const make = (trust: boolean) => {
    const app = express();
    app.set("trust proxy", trust ? TRUSTED_PROXIES : false);
    app.locals.trustProxy = trust;
    app.get("/", (req, res) => void res.send(clientIp(req)));
    return app;
  };
  // Cloudflare → NPM (private network) → app: XFF ends with the Cloudflare edge.
  const viaCf = await request(make(true)).get("/").set("X-Forwarded-For", "203.0.113.7, 172.68.1.1").set("CF-Connecting-IP", "203.0.113.7");
  assert.equal(viaCf.text, "203.0.113.7");
  // Someone hitting the proxy directly can't pick their IP with CF-Connecting-IP.
  const direct = await request(make(true)).get("/").set("X-Forwarded-For", "198.51.100.9").set("CF-Connecting-IP", "1.2.3.4");
  assert.equal(direct.text, "198.51.100.9");
  // Without TRUST_PROXY, forwarded headers are ignored entirely.
  const off = await request(make(false)).get("/").set("X-Forwarded-For", "198.51.100.9").set("CF-Connecting-IP", "1.2.3.4");
  assert.match(off.text, /127\.0\.0\.1|::1/);
});
