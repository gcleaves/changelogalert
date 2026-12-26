import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.js";
import { sha256 } from "../src/security/tokens.js";
import { startFakeKeycloak } from "./fake-keycloak.js";
import { loggedIn, makeProject, ORIGIN, testApp, type TestApp } from "./helpers.js";

const ACCEPT = "application/json, text/event-stream";
const APP = "https://app.example.com";

let kc: Awaited<ReturnType<typeof startFakeKeycloak>>;
before(async () => { kc = await startFakeKeycloak(); });
after(async () => { await kc.close(); });

function tokenFor(t: TestApp, scope: "read" | "draft" | "write" = "write", email = "admin@example.com") {
  const admin = t.repos.admins.byEmail(email) ?? t.repos.admins.byId(t.repos.admins.create(email, "unused"))!;
  return { admin, ...t.repos.apiTokens.create(admin.id, "test", scope, 30) };
}

/** A minimal JSON-RPC client over supertest. */
function mcp(t: TestApp, token: string | null) {
  let id = 0;
  const call = (method: string, params?: unknown) => {
    const req = request(t.app).post("/org/mcp").set("Accept", ACCEPT);
    if (token) req.set("Authorization", `Bearer ${token}`);
    return req.send({ jsonrpc: "2.0", id: ++id, method, params });
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await call("tools/call", { name, arguments: args });
    assert.equal(r.status, 200, r.text);
    if (r.body.error) return { isError: true, text: String(r.body.error.message), json: undefined };
    const res = r.body.result as { isError?: boolean; content: { text: string }[] };
    return { isError: !!res.isError, text: res.content[0]!.text, json: res.isError ? undefined : JSON.parse(res.content[0]!.text) };
  };
  return { call, tool };
}

const feed = (t: TestApp, key: string) =>
  request(t.app).post(`/api/v1/widget/${key}/feed`).set("Origin", APP).send({ anonymousId: "anonANONanonANON1234" });

/* ------------------------------------------------------- API tokens -- */

test("mcp: no token gets 401 with a bearer challenge, and no OAuth metadata without Keycloak", async () => {
  const t = testApp();
  const r = await mcp(t, null).call("tools/list");
  assert.equal(r.status, 401);
  assert.equal(r.headers["www-authenticate"], 'Bearer realm="changelog-alert"');
  assert.equal((await mcp(t, "cla_nope").call("tools/list")).status, 401);
  assert.equal((await mcp(t, "eyJhbGciOi.x.y").call("tools/list")).status, 401);
  assert.equal((await request(t.app).get("/.well-known/oauth-protected-resource/org/mcp")).status, 404);
});

test("mcp: every tool sets all four hints, matching what the connection can do", async () => {
  const t = testApp();
  const hints = async (scope: "read" | "draft" | "write") => {
    const r = await mcp(t, tokenFor(t, scope).token).call("tools/list");
    const tools = r.body.result.tools as { name: string; annotations: Record<string, unknown> }[];
    return Object.fromEntries(tools.map(({ name, annotations: a }) =>
      [name, [a.readOnlyHint, a.destructiveHint, a.idempotentHint, a.openWorldHint]]));
  };
  // readOnly, destructive, idempotent, openWorld
  const READ = [true, false, true, false];
  const read = { list_projects: READ, get_project: READ, list_changes: READ, list_collections: READ, get_change: READ };
  assert.deepEqual(await hints("read"), read);
  assert.deepEqual(await hints("draft"), {
    ...read,
    create_change: [false, false, false, false],
    update_change: [false, true, true, false],
  });
  assert.deepEqual(await hints("write"), {
    ...read,
    create_change: [false, true, false, true],
    update_change: [false, true, true, true],
    publish_change: [false, true, true, true],
    publish_release: [false, true, true, true],
    unpublish_change: [false, true, true, true],
    show_change_again: [false, true, false, true],
    delete_change: [false, true, true, true],
    create_project: [false, false, false, false],
    update_project: [false, true, true, true],
  });
});

test("mcp: a token works with the official MCP client over real HTTP", async () => {
  const t = testApp();
  const p = makeProject(t);
  const { token } = tokenFor(t);
  const server = t.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/org/mcp`);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    assert.match(client.getInstructions() ?? "", /drafts unless publish is true/);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((x) => x.name).sort(), [
      "create_change", "create_project", "delete_change", "get_change", "get_project", "list_changes", "list_collections",
      "list_projects", "publish_change", "publish_release", "show_change_again", "unpublish_change", "update_change", "update_project",
    ]);
    const res = await client.callTool({ name: "list_projects", arguments: {} });
    const out = JSON.parse((res.content as { text: string }[])[0]!.text);
    assert.equal(out.projects[0].slug, p.slug);
    await client.close();
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("mcp: write, publish, edit, unpublish and delete a change; the widget sees it and the markup is sanitized", async () => {
  const t = testApp();
  const p = makeProject(t, [APP]);
  const { admin, token } = tokenFor(t);
  const { tool } = mcp(t, token);

  const draft = await tool("create_change", {
    project: p.slug, title: "Dark mode", summary: "Easier on the eyes.", category: "improvement",
    body_markdown: "Try it.\n\n[bad](javascript:alert(1)) <script>alert(1)</script> <img src=x onerror=alert(1)>",
  });
  assert.equal(draft.isError, false, draft.text);
  assert.equal(draft.json.status, "draft");
  assert.equal(draft.json.publish_at, null);
  assert.equal(t.repos.entries.byId(p.id, draft.json.id)!.author_id, admin.id);
  assert.equal((await feed(t, p.publicKey)).body.entries.length, 0, "drafts never reach the widget");

  const published = await tool("publish_change", { project: String(p.id), change_id: draft.json.id });
  assert.equal(published.json.status, "published");
  const live = (await feed(t, p.publicKey)).body.entries;
  assert.equal(live.length, 1);
  assert.equal(live[0].title, "Dark mode");
  assert.doesNotMatch(live[0].body_html, /href="javascript|<script|<img/i, "no live link, script or image");
  assert.match(live[0].body_html, /&lt;script&gt;/, "raw HTML is shown as text");

  const edited = await tool("update_change", { project: p.slug, change_id: draft.json.id, title: "Dark mode is here" });
  assert.equal(edited.json.title, "Dark mode is here");
  assert.equal(edited.json.summary, "Easier on the eyes.", "fields not given are kept");
  assert.equal(edited.json.status, "published", "editing doesn't change the status");

  await request(t.app).post(`/api/v1/widget/${p.publicKey}/views`).set("Origin", APP)
    .send({ anonymousId: "anonANONanonANON1234", ids: [draft.json.id], kind: "seen" });
  const listed = await tool("list_changes", { project: p.slug, status: "published" });
  assert.equal(listed.json.total, 1);
  assert.equal(listed.json.changes[0].seen_by, 1);

  await new Promise((r) => setTimeout(r, 5)); // a view from before, not the same millisecond
  const again = await tool("show_change_again", { project: p.slug, change_id: draft.json.id });
  assert.ok(again.json.shown_again_at);
  assert.equal((await feed(t, p.publicKey)).body.unreadCount, 1, "unread again for the visitor who saw it");

  assert.equal((await tool("unpublish_change", { project: p.slug, change_id: draft.json.id })).json.status, "draft");
  assert.equal((await feed(t, p.publicKey)).body.entries.length, 0);
  assert.equal((await tool("show_change_again", { project: p.slug, change_id: draft.json.id })).isError, true, "drafts can't be shown again");

  const deleted = await tool("delete_change", { project: p.slug, change_id: draft.json.id });
  assert.equal(deleted.json.deleted.id, draft.json.id);
  const gone = await tool("get_change", { project: p.slug, change_id: draft.json.id });
  assert.equal(gone.isError, true);
  assert.match(gone.text, /has no change/);
});

test("mcp: a future publish_at schedules the change", async () => {
  const t = testApp();
  const p = makeProject(t, [APP]);
  const { tool } = mcp(t, tokenFor(t).token);
  const when = new Date(Date.now() + 86_400_000).toISOString();
  const r = await tool("create_change", { project: p.slug, title: "Soon", publish: true, publish_at: when });
  assert.equal(r.json.status, "scheduled");
  assert.equal(r.json.publish_at, when);
  assert.equal((await feed(t, p.publicKey)).body.entries.length, 0);
  const bad = await tool("create_change", { project: p.slug, title: "x", publish_at: "next tuesday" });
  assert.equal(bad.isError, true);
});

test("mcp: a past change added with show_as_new false is listed but never new; update_change can change it", async () => {
  const t = testApp();
  const p = makeProject(t, [APP]);
  const { tool } = mcp(t, tokenFor(t).token);
  const when = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const r = await tool("create_change", { project: p.slug, title: "Faster search", publish: true, publish_at: when, show_as_new: false });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.show_as_new, false);
  assert.equal(r.json.status, "published");
  let f = (await feed(t, p.publicKey)).body;
  assert.deepEqual([f.entries.length, f.unreadCount, f.entries[0].seen], [1, 0, true]);

  const edited = await tool("update_change", { project: p.slug, change_id: r.json.id, title: "Much faster search" });
  assert.equal(edited.json.show_as_new, false, "kept when left out");
  const announced = await tool("update_change", { project: p.slug, change_id: r.json.id, show_as_new: true });
  assert.equal(announced.json.show_as_new, undefined);
  f = (await feed(t, p.publicKey)).body;
  assert.equal(f.unreadCount, 1);
  const normal = await tool("create_change", { project: p.slug, title: "New thing", publish: true });
  assert.equal(normal.json.show_as_new, undefined, "shown as new by default");
});

test("mcp: the same validation as the dashboard; nothing is saved when any field is wrong", async () => {
  const t = testApp();
  const p = makeProject(t, [APP]);
  const { tool } = mcp(t, tokenFor(t).token);

  const tooLong = await tool("create_change", { project: p.slug, title: "   " });
  assert.equal(tooLong.isError, true);
  assert.match(tooLong.text, /Title is required/);

  const bad = await tool("update_project", {
    project: p.slug, name: "Renamed", allowed_origins: ["javascript:alert(1)"],
    theme: { accentColor: "red;}body{x:y" }, custom_css: ".x { background: url(https://evil.test/p.gif) }",
  });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /not a valid origin/);
  assert.match(bad.text, /theme\.accentColor/);
  assert.match(bad.text, /url\(\)/);
  assert.equal(t.repos.projects.byId(p.id)!.name, "Acme", "a rejected update changes nothing");

  const ok = await tool("update_project", {
    project: p.slug, allowed_origins: ["https://app.example.com/", "https://*.example.org"],
    theme: { accentColor: "#ff0000" }, labels: { title: "Product news" }, custom_css: ".x { color: red }",
  });
  assert.equal(ok.isError, false, ok.text);
  const after = t.repos.projects.byId(p.id)!;
  assert.deepEqual(after.allowedOrigins, ["https://app.example.com", "https://*.example.org"]);
  assert.equal(after.theme.accentColor, "#ff0000");
  assert.equal(after.theme.position, p.theme.position, "theme values not given are kept");
  assert.equal(after.labels.title, "Product news");
  assert.equal(after.labels.readMore, p.labels.readMore);
  assert.equal(ok.json.widget.public_key, p.publicKey);
  assert.equal(JSON.stringify(ok.json).includes(p.identitySecret), false, "the identity secret is never exposed");

  const created = await tool("create_project", { name: "Beta", slug: "beta" });
  assert.equal(created.json.slug, "beta");
  assert.match((await tool("create_project", { name: "Beta 2", slug: "beta" })).text, /already used/);
  assert.match((await tool("get_project", { project: "nope" })).text, /No project "nope"/);
});

test("mcp: a read-only token sees and can call only read tools", async () => {
  const t = testApp();
  const p = makeProject(t);
  const { call, tool } = mcp(t, tokenFor(t, "read").token);
  const names = (await call("tools/list")).body.result.tools.map((x: { name: string }) => x.name).sort();
  assert.deepEqual(names, ["get_change", "get_project", "list_changes", "list_collections", "list_projects"]);
  const r = await tool("create_change", { project: p.slug, title: "Nope" });
  assert.equal(r.isError, true);
  assert.equal(t.repos.entries.listForAdmin(p.id).length, 0);
});

test("mcp: tokens are created once in the dashboard, stored hashed, and stop working when revoked or expired", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  const res = await agent.post("/org/account/tokens").type("form").set("Origin", ORIGIN)
    .send({ _csrf: csrf, name: "Claude Code", scope: "write", days: "30" });
  assert.equal(res.status, 201);
  const token = /<code id="new-token">(cla_[A-Za-z0-9_-]+)<\/code>/.exec(res.text)?.[1];
  assert.ok(token, "the new token is shown once");
  assert.match(res.text, new RegExp(`claude mcp add --transport http changelog-alert ${ORIGIN}/org/mcp`));

  const rows = t.db.prepare("SELECT * FROM api_tokens").all() as { token_hash: string; prefix: string }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.token_hash, sha256(token));
  assert.equal(JSON.stringify(rows).includes(token), false, "the token itself is not stored");

  const page = await agent.get("/org/account");
  assert.equal(page.text.includes(token), false, "never shown again");
  assert.match(page.text, new RegExp(`${rows[0]!.prefix}…`));

  assert.equal((await mcp(t, token).call("tools/list")).status, 200);
  const id = (t.db.prepare("SELECT id FROM api_tokens").get() as { id: number }).id;
  // Another admin can't revoke it.
  const other = await loggedIn(t, "other@example.com");
  await other.agent.post(`/org/account/tokens/${id}/delete`).type("form").set("Origin", ORIGIN).send({ _csrf: other.csrf });
  assert.equal((await mcp(t, token).call("tools/list")).status, 200);
  const revoked = await agent.post(`/org/account/tokens/${id}/delete`).type("form").set("Origin", ORIGIN).send({ _csrf: csrf });
  assert.equal(revoked.status, 303);
  assert.equal((await mcp(t, token).call("tools/list")).status, 401);

  const expiring = tokenFor(t);
  t.db.prepare("UPDATE api_tokens SET expires_at = ? WHERE id = ?").run(Date.now() - 1, expiring.id);
  assert.equal((await mcp(t, expiring.token).call("tools/list")).status, 401);
  assert.equal(t.db.prepare("SELECT 1 FROM api_tokens WHERE id = ?").get(expiring.id), undefined, "expired tokens are deleted");

  const doomed = tokenFor(t, "write", "leaver@example.com");
  t.repos.admins.delete(doomed.admin.id);
  assert.equal((await mcp(t, doomed.token).call("tools/list")).status, 401, "removing an admin revokes their tokens");
});

test("mcp: token creation needs a name and a valid lifetime, and CSRF protection applies", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  const bad = await agent.post("/org/account/tokens").type("form").set("Origin", ORIGIN).send({ _csrf: csrf, name: "", days: "9999" });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /Give the token a name/);
  assert.match(bad.text, /Choose when the token expires/);
  const forged = await agent.post("/org/account/tokens").type("form").set("Origin", "https://evil.test").send({ _csrf: csrf, name: "x", days: "30" });
  assert.equal(forged.status, 403);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM api_tokens").get()!.n, 0);
});

test("mcp: API_TOKENS=false turns tokens off everywhere", async () => {
  const t = testApp({ API_TOKENS: "false" });
  const { agent, csrf } = await loggedIn(t);
  const { token } = tokenFor(t);
  assert.equal((await mcp(t, token).call("tools/list")).status, 401);
  assert.match((await agent.get("/org/account")).text, /API tokens are turned off/);
  assert.equal((await agent.post("/org/account/tokens").type("form").set("Origin", ORIGIN).send({ _csrf: csrf, name: "x", days: "30" })).status, 404);
});

test("mcp: browsers on other sites are refused, only POST is served, and failed sign-ins are rate limited", async () => {
  const t = testApp();
  const { token } = tokenFor(t);
  const cross = await request(t.app).post("/org/mcp").set("Origin", "https://evil.test").set("Authorization", `Bearer ${token}`)
    .set("Accept", ACCEPT).send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(cross.status, 403);
  assert.equal(cross.headers["access-control-allow-origin"], undefined);
  const get = await request(t.app).get("/org/mcp").set("Authorization", `Bearer ${token}`);
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, "POST");

  for (let i = 0; i < 30; i++) await mcp(t, `cla_wrong${i}`).call("tools/list");
  const blocked = await mcp(t, token).call("tools/list");
  assert.equal(blocked.status, 429, "even a good token waits once the IP is blocked");
  assert.ok(Number(blocked.headers["retry-after"]) > 0);
});

/* -------------------------------------------------------- Keycloak -- */

const MCP_CLIENT = "claude-mcp";
function kcApp(extra: Record<string, string> = {}) {
  return testApp({
    OIDC_ISSUER_URL: kc.issuer, OIDC_CLIENT_ID: kc.clientId, OIDC_CLIENT_SECRET: kc.clientSecret,
    MCP_OAUTH_CLIENTS: MCP_CLIENT, ...extra,
  });
}
/** Claims of an access token Keycloak issued to Claude for someone with the admin role. */
const claims = (over: Record<string, unknown> = {}) => ({
  sub: "u-alice", email: "alice@acme.test", name: "Alice A", azp: MCP_CLIENT,
  aud: [kc.clientId, "account"], resource_access: { [kc.clientId]: { roles: ["changelog-admin"] } }, ...over,
});

test("mcp+keycloak: publishes protected-resource metadata and challenges with it", async () => {
  const t = kcApp();
  const meta = await request(t.app).get("/.well-known/oauth-protected-resource/org/mcp");
  assert.equal(meta.status, 200);
  assert.equal(meta.body.resource, `${ORIGIN}/org/mcp`);
  assert.deepEqual(meta.body.authorization_servers, [kc.issuer]);
  // Metadata only exists per tenant.
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource/nope/mcp"]) {
    assert.equal((await request(t.app).get(path)).status, 404, path);
  }
  const r = await mcp(t, null).call("tools/list");
  assert.equal(r.status, 401);
  assert.equal(r.headers["www-authenticate"], `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/org/mcp"`);
});

test("mcp+keycloak: an access token with the role works and maps to the same admin as the dashboard", async () => {
  const t = kcApp();
  const p = makeProject(t);
  const { tool } = mcp(t, await kc.accessToken(claims()));
  const r = await tool("create_change", { project: p.slug, title: "From Claude" });
  assert.equal(r.isError, false, r.text);
  const admin = t.repos.admins.byOidcSubject(`${kc.issuer} u-alice`)!;
  assert.equal(admin.email, "alice@acme.test");
  assert.equal(t.repos.entries.byId(p.id, r.json.id)!.author_id, admin.id);
});

test("mcp+keycloak: tokens are refused without the role or with the wrong signature, client, audience, type or expiry", async () => {
  const t = kcApp({ OIDC_ALLOWED_EMAIL_DOMAINS: "acme.test" });
  const status = async (token: string) => {
    const r = await mcp(t, token).call("tools/list");
    return { status: r.status, challenge: r.headers["www-authenticate"] ?? "", message: r.body.error?.message as string };
  };
  const noRole = await status(await kc.accessToken(claims({ resource_access: { [kc.clientId]: { roles: ["viewer"] } } })));
  assert.equal(noRole.status, 403);
  assert.match(noRole.challenge, /error="insufficient_scope"/);
  assert.match(noRole.message, /changelog-admin/);
  // Keycloak leaves our client out of `aud` when the account lacks its roles;
  // the person must still hear about the role, not get an "invalid token".
  const noRoleNoAud = await status(await kc.accessToken(claims({ aud: "account", resource_access: {} })));
  assert.equal(noRoleNoAud.status, 403);
  assert.match(noRoleNoAud.message, /changelog-admin/);

  const refused = [
    await kc.accessToken(claims(), { forge: true }),
    await kc.accessToken(claims({ azp: "some-other-app" })),
    await kc.accessToken(claims({ aud: ["account"] })),
    await kc.accessToken(claims({ typ: "ID" })),
    await kc.accessToken(claims({ iss: "https://evil.test/realms/test" })),
    await kc.accessToken(claims({ exp: Math.floor(Date.now() / 1000) - 120 })),
  ];
  for (const [i, token] of refused.entries()) {
    const r = await status(token);
    assert.equal(r.status, 401, `case ${i}: ${r.message}`);
    assert.match(r.challenge, /error="invalid_token"/);
  }
  const wrongDomain = await status(await kc.accessToken(claims({ email: "mallory@evil.test" })));
  assert.equal(wrongDomain.status, 403);
  assert.equal(t.repos.admins.count(), 0, "no admin is created for a refused token");
});

test("mcp+keycloak: Keycloak tokens aren't accepted unless MCP_OAUTH_CLIENTS is set", async () => {
  const t = kcApp({ MCP_OAUTH_CLIENTS: "" });
  assert.equal((await mcp(t, await kc.accessToken(claims())).call("tools/list")).status, 401);
  assert.equal((await request(t.app).get("/.well-known/oauth-protected-resource/org/mcp")).status, 404);
  assert.throws(() => loadConfig({ MCP_OAUTH_CLIENTS: "claude" } as NodeJS.ProcessEnv), /needs the server's sign-in/);
});
