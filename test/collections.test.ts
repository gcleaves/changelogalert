import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import request from "supertest";
import { parseAudienceText } from "../src/content/audience.js";
import { formCsrfFrom, loggedIn, makeEntry, makeProject, ORIGIN, testApp, type TestApp } from "./helpers.js";

const APP = "https://app.example.com";
const ANON = "anonANONanonANON1234";
const HOUR = 3_600_000;
const post = (t: TestApp, key: string, action: string, body: object, origin = APP) =>
  request(t.app).post(`/api/v1/widget/${key}/${action}`).set("Origin", origin).send(body);
const hmac = (secret: string, msg: string) => createHmac("sha256", secret).update(msg).digest("hex");

/** Two projects with updates, and a collection of both. */
function setup(over: { requireIdentity?: boolean; publicPage?: boolean } = {}) {
  const t = testApp();
  const a = makeProject(t);
  const b = makeProject(t);
  t.repos.projects.update(a.id, { ...a, name: "Web app" });
  t.repos.projects.update(b.id, { ...b, name: "API" });
  const a1 = makeEntry(t, a.id, { title: "Web old", published_at: Date.now() - 3 * HOUR });
  const b1 = makeEntry(t, b.id, { title: "API new", published_at: Date.now() - HOUR });
  const a2 = makeEntry(t, a.id, { title: "Web newest", published_at: Date.now() - 1000 });
  makeEntry(t, b.id, { title: "API draft", status: "draft" });
  const cid = t.repos.collections.create("Everything", "everything");
  t.repos.collections.update(cid, {
    name: "Everything", slug: "everything", requireIdentity: over.requireIdentity ?? false, allowedOrigins: [APP],
    styleProjectId: b.id, publicPage: over.publicPage ?? false, projectIds: [a.id, b.id],
  });
  const c = t.repos.collections.byId(cid)!;
  return { t, a, b, c, ids: { a1, a2, b1 } };
}

test("collection feed: both projects' live updates in one list, tagged, with one unread count", async () => {
  const { t, a, b, c, ids } = setup();
  assert.match(c.publicKey, /^ck_/);
  const res = await post(t, c.publicKey, "feed", { anonymousId: ANON });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body.entries.map((e: { title: string; project: { name: string } }) => [e.title, e.project.name]),
    [["Web newest", "Web app"], ["API new", "API"], ["Web old", "Web app"]]);
  assert.equal(res.body.unreadCount, 3);
  assert.equal(res.body.project.name, "Everything");
  assert.equal(res.body.theme.accentColor, b.theme.accentColor, "the style project's look");

  // A project's own feed doesn't tag its entries.
  assert.equal((await post(t, a.publicKey, "feed", { anonymousId: ANON })).body.entries[0].project, undefined);

  // Views from the collection count for each update's own project; read state is shared.
  assert.equal((await post(t, c.publicKey, "views", { anonymousId: ANON, ids: [ids.a2, ids.b1], kind: "seen" })).body.recorded, 2);
  assert.deepEqual([t.repos.entries.projectStats(a.id).views, t.repos.entries.projectStats(b.id).views], [1, 1]);
  assert.equal((await post(t, a.publicKey, "feed", { anonymousId: ANON })).body.unreadCount, 1, "seen in the collection: seen in the project");
  assert.equal((await post(t, c.publicKey, "views", { anonymousId: ANON, ids: "all", kind: "seen" })).body.recorded, 3, "every live update of both projects");

  // A project taken out of the collection leaves its feed.
  t.repos.collections.update(c.id, { ...c, projectIds: [a.id] });
  const after = await post(t, c.publicKey, "feed", { anonymousId: ANON });
  assert.deepEqual(after.body.entries.map((e: { title: string }) => e.title), ["Web newest", "Web old"]);
  assert.equal((await post(t, c.publicKey, "views", { anonymousId: ANON, ids: [ids.b1], kind: "opened" })).body.recorded, 0);
});

test("collection widget: its own origins and identity secret, audiences apply, and a disabled tenant's is gone", async () => {
  const { t, a, c, ids } = setup({ requireIdentity: true });
  assert.equal((await post(t, c.publicKey, "feed", { anonymousId: ANON }, "https://evil.example")).status, 403);
  assert.equal((await post(t, c.publicKey, "feed", { anonymousId: ANON })).body.error, "user_hash_required");
  const withProjectSecret = await post(t, c.publicKey, "feed", { user: { id: "7", hash: hmac(a.identitySecret, "7") } });
  assert.equal(withProjectSecret.body.error, "invalid_user_hash", "a project's secret doesn't sign for the collection");
  const user = { id: "7", hash: hmac(c.identitySecret, "7") };
  assert.equal((await post(t, c.publicKey, "feed", { user })).status, 200);

  t.repos.entries.update(a.id, ids.a2, { ...t.repos.entries.byId(a.id, ids.a2)!, audience: parseAudienceText("plan is pro", "all").audience });
  assert.equal((await post(t, c.publicKey, "feed", { user })).body.entries.length, 2);
  const attributes = '{"plan":"pro"}';
  const pro = await post(t, c.publicKey, "feed", { user, attributes, attributesHash: hmac(c.identitySecret, `7\n${attributes}`) });
  assert.equal(pro.body.entries.length, 3);

  t.tenants.setDisabled(t.primaryTenant()!.id, true);
  assert.equal((await post(t, c.publicKey, "feed", { user })).status, 404);
});

test("collections stay in their tenant: other tenants' projects can't be added", async () => {
  const { t, c } = setup();
  const betaId = t.tenants.create("beta", "Beta");
  const beta = t.reposFor(t.tenants.byId(betaId)!);
  const theirs = beta.projects.create("Theirs", "theirs");
  t.repos.collections.update(c.id, { ...c, projectIds: [...c.projectIds, theirs], styleProjectId: theirs });
  const after = t.repos.collections.byId(c.id)!;
  assert.deepEqual(after.projectIds, c.projectIds);
  assert.equal(after.styleProjectId, null);
  assert.equal(beta.collections.byId(c.id), undefined);
  assert.equal(beta.collections.slugTaken("everything"), false);
});

test("dashboard: create a collection, choose its projects; slugs are shared with projects", async () => {
  const t = testApp();
  const { agent } = await loggedIn(t);
  const a = makeProject(t);
  const b = makeProject(t);
  const list = (await agent.get("/org/collections")).text;
  assert.match(list, /No collections yet/);
  const create = (slug: string) => agent.post("/org/collections").type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(list), name: "All", slug });
  const clash = await create(a.slug);
  assert.equal(clash.status, 400);
  assert.match(clash.text, /already used by a project or another collection/);
  const made = await create("all-products");
  assert.equal(made.status, 303);
  const id = Number(/collections\/(\d+)/.exec(made.headers.location!)![1]);

  const page = (await agent.get(`/org/collections/${id}`)).text;
  assert.match(page, /ck_[A-Za-z0-9_-]+/);
  assert.match(page, /data-project=&quot;ck_/, "embed snippets use the collection key");
  const saved = await agent.post(`/org/collections/${id}`).type("form").set("Origin", ORIGIN).send({
    _csrf: formCsrfFrom(page), name: "All products", slug: "all-products", projects: [String(a.id), String(b.id), "99999"],
    styleProjectId: String(a.id), allowedOrigins: APP, publicPage: "1",
  });
  assert.equal(saved.status, 303, saved.text);
  const c = t.repos.collections.byId(id)!;
  assert.deepEqual([c.name, [...c.projectIds].sort(), c.styleProjectId, c.allowedOrigins, c.publicPage], ["All products", [a.id, b.id].sort(), a.id, [APP], true]);

  // Project slugs can't take a collection's.
  const projects = (await agent.get("/org/projects")).text;
  const p = await agent.post("/org/projects").type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(projects), name: "X", slug: "all-products" });
  assert.equal(p.status, 400);
  assert.match(p.text, /already used by another project or collection/);

  const audit = (await agent.get("/org/audit")).text;
  assert.match(audit, /Created a collection/);
  assert.match(audit, /Turned a collection&#39;s public page on|Turned a collection's public page on/);

  const del = await agent.post(`/org/collections/${id}/delete`).type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(page), confirm: "all-products" });
  assert.equal(del.status, 303);
  assert.equal(t.repos.collections.byId(id), undefined);
  assert.ok(t.repos.projects.byId(a.id), "projects stay");
});

test("collection public page: only when on, every project's public updates, each named", async () => {
  const { t, a, c } = setup();
  assert.equal((await request(t.app).get("/org/changelog/everything")).status, 404);
  t.repos.collections.update(c.id, { ...c, publicPage: true });
  const page = await request(t.app).get("/org/changelog/everything");
  assert.equal(page.status, 200);
  assert.match(page.text, /Web newest/);
  assert.match(page.text, /<span class="project">API<\/span>/);
  assert.doesNotMatch(page.text, /API draft/);
  assert.doesNotMatch(page.text, /<script/i);
  const rss = (await request(t.app).get("/org/changelog/everything/rss.xml")).text;
  assert.match(rss, /<title>Web app: Web newest<\/title>/);
  assert.equal((await request(t.app).get(`/org/changelog/${a.slug}`)).status, 404, "the project's own page stays off");
});

test("mcp: list_collections", async () => {
  const { t, a, b, c } = setup({ publicPage: true });
  const admin = t.repos.admins.byId(t.repos.admins.create("admin@example.com", "unused"))!;
  const { token } = t.repos.apiTokens.create(admin.id, "test", "read", 30);
  const r = await request(t.app).post("/org/mcp").set("Accept", "application/json, text/event-stream").set("Authorization", `Bearer ${token}`)
    .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_collections", arguments: {} } });
  const out = JSON.parse(r.body.result.content[0].text);
  assert.equal(out.collections.length, 1);
  assert.deepEqual(out.collections[0].projects.sort(), [a.slug, b.slug].sort());
  assert.equal(out.collections[0].public_key, c.publicKey);
  assert.equal(out.collections[0].public_page.url, `${ORIGIN}/org/changelog/everything`);
});
