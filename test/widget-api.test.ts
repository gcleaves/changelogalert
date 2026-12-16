import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { userHash } from "../src/security/identity.js";
import { makeEntry, makeProject, testApp } from "./helpers.js";

const APP = "https://app.example.com";
const ANON = "anonANONanonANON1234";

function feed(t: ReturnType<typeof testApp>, key: string, body: object = { anonymousId: ANON }, origin = APP) {
  return request(t.app).post(`/api/v1/widget/${key}/feed`).set("Origin", origin).send(body);
}
function views(t: ReturnType<typeof testApp>, key: string, body: object, origin = APP) {
  return request(t.app).post(`/api/v1/widget/${key}/views`).set("Origin", origin).send(body);
}

test("feed returns only published, live entries of that project, newest first", async () => {
  const t = testApp();
  const p = makeProject(t);
  const other = makeProject(t);
  makeEntry(t, p.id, { title: "old", published_at: Date.now() - 10_000 });
  makeEntry(t, p.id, { title: "new", published_at: Date.now() - 1_000 });
  makeEntry(t, p.id, { title: "draft", status: "draft" });
  makeEntry(t, p.id, { title: "scheduled", published_at: Date.now() + 3_600_000 });
  makeEntry(t, other.id, { title: "other project" });
  const res = await feed(t, p.publicKey);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.entries.map((e: { title: string }) => e.title), ["new", "old"]);
  assert.equal(res.body.unreadCount, 2);
  assert.equal(res.body.theme.accentColor, "#4f46e5");
  assert.equal("identitySecret" in res.body, false);
  assert.doesNotMatch(JSON.stringify(res.body), /sk_/);
});

test("labels saved before a label existed get its default", async () => {
  const t = testApp();
  const p = makeProject(t, [APP]);
  // Labels as saved by an older version: no previous / next / allUpdates.
  t.db.prepare("UPDATE projects SET labels = ? WHERE id = ?").run(JSON.stringify({ title: "Novedades", view: "Ver" }), p.id);
  const { labels } = (await feed(t, p.publicKey)).body;
  assert.equal(labels.title, "Novedades");
  assert.equal(labels.view, "Ver");
  assert.equal(labels.previous, "Previous");
  assert.equal(labels.next, "Next");
  assert.equal(labels.allUpdates, "All updates");
});

test("CORS: allowed origin is echoed, others are refused, unknown keys 404", async () => {
  const t = testApp();
  const p = makeProject(t, [APP, "https://*.example.org"]);
  const ok = await feed(t, p.publicKey);
  assert.equal(ok.headers["access-control-allow-origin"], APP);
  assert.equal(ok.headers["access-control-allow-credentials"], undefined);
  const wild = await feed(t, p.publicKey, { anonymousId: ANON }, "https://tenant.example.org");
  assert.equal(wild.status, 200);
  const bad = await feed(t, p.publicKey, { anonymousId: ANON }, "https://evil.example");
  assert.equal(bad.status, 403);
  assert.equal(bad.headers["access-control-allow-origin"], undefined);
  const lookalike = await feed(t, p.publicKey, { anonymousId: ANON }, "https://evilexample.org");
  assert.equal(lookalike.status, 403);
  const pre = await request(t.app).options(`/api/v1/widget/${p.publicKey}/feed`).set("Origin", APP).set("Access-Control-Request-Method", "POST");
  assert.equal(pre.status, 204);
  assert.match(pre.headers["access-control-allow-methods"]!, /POST/);
  assert.equal((await feed(t, "pk_doesnotexist123")).status, 404);
});

test("seen tracking: views lower the unread count per user", async () => {
  const t = testApp();
  const p = makeProject(t);
  const a = makeEntry(t, p.id, { title: "a" });
  makeEntry(t, p.id, { title: "b" });
  assert.equal((await views(t, p.publicKey, { anonymousId: ANON, ids: [a], kind: "seen" })).body.recorded, 1);
  const after = await feed(t, p.publicKey);
  assert.equal(after.body.unreadCount, 1);
  assert.equal(after.body.entries.find((e: { id: number }) => e.id === a).seen, true);
  // A different visitor is unaffected.
  assert.equal((await feed(t, p.publicKey, { anonymousId: "someoneELSEsomeone99" })).body.unreadCount, 2);
  // Opening records opened_at; "all" clears the rest.
  await views(t, p.publicKey, { anonymousId: ANON, ids: [a], kind: "opened" });
  await views(t, p.publicKey, { anonymousId: ANON, ids: "all", kind: "seen" });
  const final = await feed(t, p.publicKey);
  assert.equal(final.body.unreadCount, 0);
  assert.equal(final.body.entries.find((e: { id: number }) => e.id === a).opened, true);
  const stats = t.repos.entries.listForAdmin(p.id).find((e) => e.id === a)!;
  assert.equal(stats.seen_count, 1);
  assert.equal(stats.opened_count, 1);
});

test("show again: unread for everyone, statistics kept", async () => {
  const t = testApp();
  const p = makeProject(t);
  const a = makeEntry(t, p.id, { title: "a" });
  const OTHER = "someoneELSEsomeone99";
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const entryA = async (who = ANON) => (await feed(t, p.publicKey, { anonymousId: who })).body.entries.find((e: { id: number }) => e.id === a);
  const stats = () => t.repos.entries.listForAdmin(p.id).find((e) => e.id === a)!;

  await views(t, p.publicKey, { anonymousId: ANON, ids: [a], kind: "opened" });
  await views(t, p.publicKey, { anonymousId: OTHER, ids: [a], kind: "seen" });
  assert.equal((await entryA()).opened, true);
  await tick();
  assert.equal(t.repos.entries.showAgain(p.id, a), true);
  await tick();

  // New again for both, with the counts unchanged.
  assert.deepEqual([(await entryA()).seen, (await entryA()).opened, (await entryA(OTHER)).seen], [false, false, false]);
  assert.equal((await feed(t, p.publicKey)).body.unreadCount, 1);
  assert.deepEqual([stats().seen_count, stats().opened_count], [2, 1]);

  // Seeing it again counts; the earlier "opened" stays in the statistics until it's opened again.
  await views(t, p.publicKey, { anonymousId: ANON, ids: [a], kind: "seen" });
  assert.deepEqual([(await entryA()).seen, (await entryA()).opened], [true, false]);
  assert.deepEqual([stats().seen_count, stats().opened_count], [2, 1]);
  await views(t, p.publicKey, { anonymousId: ANON, ids: [a], kind: "opened" });
  assert.equal((await entryA()).opened, true);
  await views(t, p.publicKey, { anonymousId: OTHER, ids: "all", kind: "seen" });
  assert.equal((await entryA(OTHER)).seen, true);
  assert.deepEqual([stats().seen_count, stats().opened_count], [2, 1]);

  // Only live, published updates; and only this tenant's.
  assert.equal(t.repos.entries.showAgain(p.id, makeEntry(t, p.id, { status: "draft" })), false);
  assert.equal(t.repos.entries.showAgain(p.id, makeEntry(t, p.id, { published_at: Date.now() + 60_000 })), false);
});

test("quiet updates: listed as already seen, never unread; announcing makes them new", async () => {
  const t = testApp();
  const p = makeProject(t);
  const old = makeEntry(t, p.id, { title: "Old improvement", published_at: Date.now() - 90 * 86_400_000, quiet: true });
  const fresh = makeEntry(t, p.id, { title: "Fresh" });
  const byId = async (id: number) => (await feed(t, p.publicKey)).body.entries.find((e: { id: number }) => e.id === id);

  let res = await feed(t, p.publicKey);
  assert.deepEqual(res.body.entries.map((e: { title: string }) => e.title), ["Fresh", "Old improvement"], "listed at its date");
  assert.equal((await byId(old)).seen, true);
  assert.equal((await byId(fresh)).seen, false);
  assert.equal(res.body.unreadCount, 1);
  assert.equal(t.repos.entries.listForAdmin(p.id).find((e) => e.id === old)!.seen_count, 0, "no fake views in the statistics");

  // Announcing ("Show again") makes it new for everyone; so does unticking it for those who haven't seen it.
  assert.equal(t.repos.entries.showAgain(p.id, old), true);
  assert.equal(t.repos.entries.byId(p.id, old)!.quiet, 0);
  assert.equal((await byId(old)).seen, false);
  res = await feed(t, p.publicKey);
  assert.equal(res.body.unreadCount, 2);
  const e = t.repos.entries.byId(p.id, fresh)!;
  t.repos.entries.update(p.id, fresh, { ...e, quiet: true });
  assert.equal((await byId(fresh)).seen, true);
  t.repos.entries.update(p.id, fresh, { ...e, quiet: undefined });
  assert.equal(t.repos.entries.byId(p.id, fresh)!.quiet, 1, "left out on an update: kept");
  t.repos.entries.update(p.id, fresh, { ...e, quiet: false });
  assert.equal((await byId(fresh)).seen, false);
});

test("views cannot touch drafts, scheduled entries or other projects' entries", async () => {
  const t = testApp();
  const p = makeProject(t);
  const other = makeProject(t);
  const draft = makeEntry(t, p.id, { status: "draft" });
  const scheduled = makeEntry(t, p.id, { published_at: Date.now() + 60_000 });
  const foreign = makeEntry(t, other.id);
  const res = await views(t, p.publicKey, { anonymousId: ANON, ids: [draft, scheduled, foreign], kind: "seen" });
  assert.equal(res.body.recorded, 0);
});

test("identity verification: required projects reject anonymous and forged users", async () => {
  const t = testApp();
  const p = makeProject(t, [APP], true);
  makeEntry(t, p.id);
  assert.equal((await feed(t, p.publicKey)).status, 401);
  assert.equal((await feed(t, p.publicKey, { user: { id: "42" } })).status, 401);
  assert.equal((await feed(t, p.publicKey, { user: { id: "42", hash: "0".repeat(64) } })).status, 401);
  assert.equal((await feed(t, p.publicKey, { user: { id: "43", hash: userHash(p.identitySecret, "42") } })).status, 401);
  const ok = await feed(t, p.publicKey, { user: { id: "42", hash: userHash(p.identitySecret, "42") } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.entries.length, 1);
  // Rotating the secret invalidates old hashes.
  t.repos.projects.rotateIdentitySecret(p.id);
  assert.equal((await feed(t, p.publicKey, { user: { id: "42", hash: userHash(p.identitySecret, "42") } })).status, 401);
});

test("verified user ids keep read state across devices", async () => {
  const t = testApp();
  const p = makeProject(t);
  const e = makeEntry(t, p.id);
  const user = { id: "user-7", hash: userHash(p.identitySecret, "user-7") };
  await views(t, p.publicKey, { user, ids: [e], kind: "seen" });
  assert.equal((await feed(t, p.publicKey, { user })).body.unreadCount, 0);
});

test("input validation: malformed bodies are rejected cleanly", async () => {
  const t = testApp();
  const p = makeProject(t);
  assert.equal((await feed(t, p.publicKey, { anonymousId: "short" })).status, 400);
  assert.equal((await feed(t, p.publicKey, { anonymousId: "<script>alert(1)</script>xx" })).status, 400);
  assert.equal((await views(t, p.publicKey, { anonymousId: ANON, ids: ["1 OR 1=1"], kind: "seen" })).status, 400);
  assert.equal((await views(t, p.publicKey, { ids: [1], kind: "seen" })).status, 400);
  const big = await feed(t, p.publicKey, { anonymousId: ANON, pad: "x".repeat(20_000) });
  assert.equal(big.status, 413);
  const broken = await request(t.app).post(`/api/v1/widget/${p.publicKey}/feed`).set("Origin", APP).set("Content-Type", "application/json").send("{nope");
  assert.equal(broken.status, 400);
  assert.doesNotMatch(broken.text, /at .*\.js|SyntaxError/);
});

test("API responses carry hardening headers and the widget script is embeddable", async () => {
  const t = testApp();
  const p = makeProject(t);
  const res = await feed(t, p.publicKey);
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.match(res.headers["content-security-policy"]!, /default-src 'none'/);
  assert.equal(res.headers["cache-control"], "no-store");
  const js = await request(t.app).get("/widget.js");
  assert.equal(js.status, 200);
  assert.match(js.headers["content-type"]!, /javascript/);
  assert.equal(js.headers["cross-origin-resource-policy"], "cross-origin");
});
