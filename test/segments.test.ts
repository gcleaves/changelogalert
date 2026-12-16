import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import request from "supertest";
import { audienceText, inAudience, parseAttributes, parseAudience, parseAudienceText, readAudience, type Attributes, type Audience } from "../src/content/audience.js";
import { exportFile, parseImport } from "../src/content/exchange.js";
import { csrfFrom, formCsrfFrom, loggedIn, makeEntry, makeProject, ORIGIN, testApp, type TestApp } from "./helpers.js";

const APP = "https://app.example.com";
const ANON = "anonANONanonANON1234";
const post = (t: TestApp, key: string, action: string, body: object) =>
  request(t.app).post(`/api/v1/widget/${key}/${action}`).set("Origin", APP).send(body);
const titles = (res: request.Response) => (res.body.entries as { title: string }[]).map((e) => e.title);
const hmac = (secret: string, msg: string) => createHmac("sha256", secret).update(msg).digest("hex");

const rules = (text: string, match: "all" | "any" = "all"): Audience => {
  const r = parseAudienceText(text, match);
  assert.deepEqual(r.errors, []);
  return r.audience!;
};

/** Gives an entry an audience straight in the repository. */
function target(t: TestApp, projectId: number, id: number, audience: Audience | null) {
  t.repos.entries.update(projectId, id, { ...t.repos.entries.byId(projectId, id)!, audience });
}

/* ------------------------------------------------------------ rules -- */

test("audience rules: the editor's text parses, round-trips and reports bad lines", () => {
  const a = rules("plan is pro\nrole one of admin, Owner\nemail contains @acme.com\nseats >= 10\nsigned_up_at < 2026-01-01\nbeta exists\nlegacy missing\nplan is not free");
  assert.deepEqual(a.rules.map((r) => r.op), ["is", "one_of", "contains", "gte", "lt", "exists", "missing", "is_not"]);
  assert.deepEqual(rules("company not one of a, b\nnote does not contain spam\nage > 3\nage <= 9\nx is missing").rules.map((r) => r.op), ["not_one_of", "not_contains", "gt", "lte", "missing"]);
  assert.deepEqual(a.rules[1]!.value, ["admin", "Owner"]);
  assert.deepEqual(parseAudienceText(audienceText(a), "all").audience, a, "round trip");
  assert.equal(parseAudienceText("  \n# a comment\n", "all").audience, null, "empty: everyone");

  const bad = parseAudienceText("plan\nplan is\n9lives is x\nseats > lots\nbeta exists yes\nrole one of ,", "any");
  assert.equal(bad.audience, null);
  assert.equal(bad.errors.length, 6, bad.errors.join("\n"));
  assert.match(bad.errors[3]!, /number or a date/);
  assert.match(parseAudienceText(Array(11).fill("a is b").join("\n"), "all").errors[0]!, /at most 10 rules/);

  assert.deepEqual(parseAudience({ match: "any", rules: [{ attribute: "plan", op: "one_of", value: ["pro", 3, true] }] }).audience,
    { match: "any", rules: [{ attr: "plan", op: "one_of", value: ["pro", "3", "true"] }] });
  assert.match(parseAudience({ rules: [{ attribute: "plan", op: "like", value: "x" }] }).errors[0]!, /op is one of/);
  assert.equal(readAudience("not json"), "invalid");
});

test("audience rules: matching, with missing attributes matching only `missing`", () => {
  const user: Attributes = { plan: "Pro", role: ["admin", "billing"], seats: 12, email: "ann@Acme.com", beta: true, signed_up_at: "2025-06-01" };
  const yes = (text: string, match: "all" | "any" = "all") => inAudience(rules(text, match), user);
  assert.ok(yes("plan is pro"), "text compares without case");
  assert.ok(!yes("plan is not pro"));
  assert.ok(yes("role one of owner, admin"), "a list matches if any item does");
  assert.ok(yes("role contains billing"));
  assert.ok(!yes("role not one of admin"));
  assert.ok(yes("email contains @acme.com"));
  assert.ok(yes("seats >= 12") && yes("seats > 3") && !yes("seats < 12"));
  assert.ok(yes("seats is 12"), "a number equals its text");
  assert.ok(yes("signed_up_at < 2026-01-01") && !yes("signed_up_at > 2026-01-01"), "dates compare as dates");
  assert.ok(yes("beta is true") && yes("beta exists"));
  assert.ok(!yes("company is acme") && !yes("company is not acme") && !yes("company not one of a"), "missing: no match");
  assert.ok(yes("company missing"));
  assert.ok(yes("plan is free\nseats > 10", "any") && !yes("plan is free\nseats > 10", "all"));
  assert.ok(inAudience(null, {}), "no audience: everyone");
  assert.ok(!inAudience("invalid", user), "unreadable: no one");
  assert.ok(!yes("plan > 3"), "text isn't ordered");
});

test("attributes: an object or its JSON text, with limits", () => {
  assert.deepEqual(parseAttributes('{"plan":"pro","seats":3,"x":null}'), { ok: true, attributes: Object.assign(Object.create(null), { plan: "pro", seats: 3 }) });
  for (const bad of ['["x"]', "nope", { "a b": 1 }, { a: { b: 1 } }, { a: [1] }, { a: "x".repeat(201) }, Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`a${i}`, 1]))]) {
    assert.equal(parseAttributes(bad).ok, false, JSON.stringify(bad).slice(0, 40));
  }
  const proto = parseAttributes('{"__proto__":"x","constructor":"y"}');
  assert.ok(proto.ok);
  assert.equal(inAudience(rules("toString exists"), proto.ok ? proto.attributes : {}), false, "no inherited names");
});

/* ------------------------------------------------------- widget API -- */

test("widget: targeted updates only reach users who match, and only they can mark them seen", async () => {
  const t = testApp();
  const p = makeProject(t);
  makeEntry(t, p.id, { title: "For everyone" });
  const pro = makeEntry(t, p.id, { title: "For pro" });
  target(t, p.id, pro, rules("plan is pro"));

  const anon = await post(t, p.publicKey, "feed", { anonymousId: ANON });
  assert.deepEqual(titles(anon), ["For everyone"]);
  assert.equal(anon.body.unreadCount, 1);
  const asPro = await post(t, p.publicKey, "feed", { anonymousId: ANON, attributes: { plan: "pro" } });
  assert.deepEqual(titles(asPro), ["For pro", "For everyone"]);
  assert.equal(asPro.body.unreadCount, 2);

  assert.equal((await post(t, p.publicKey, "views", { anonymousId: ANON, ids: [pro], kind: "seen" })).body.recorded, 0, "not for them");
  assert.equal((await post(t, p.publicKey, "views", { anonymousId: ANON, ids: "all", kind: "seen" })).body.recorded, 1, "all: only what they can see");
  assert.equal((await post(t, p.publicKey, "views", { anonymousId: ANON, attributes: '{"plan":"pro"}', ids: [pro], kind: "seen" })).body.recorded, 1);

  assert.equal((await post(t, p.publicKey, "feed", { anonymousId: ANON, attributes: { "bad name": 1 } })).status, 400);
  assert.equal((await post(t, p.publicKey, "feed", { anonymousId: ANON, attributesHash: "0".repeat(64) })).status, 400);
});

test("widget: with identity verification, attributes must be signed with the user id", async () => {
  const t = testApp();
  const p = makeProject(t, [APP], true);
  const pro = makeEntry(t, p.id, { title: "For pro" });
  target(t, p.id, pro, rules("plan is pro"));
  const user = { id: "42", hash: hmac(p.identitySecret, "42") };
  const attributes = '{"plan":"pro"}';
  const signed = hmac(p.identitySecret, `42\n${attributes}`);

  assert.deepEqual(titles(await post(t, p.publicKey, "feed", { user })), []);
  const unsigned = await post(t, p.publicKey, "feed", { user, attributes: { plan: "pro" } });
  assert.deepEqual([unsigned.status, unsigned.body.error], [401, "attributes_hash_required"]);
  const tampered = await post(t, p.publicKey, "feed", { user, attributes: '{"plan":"pro" }', attributesHash: signed });
  assert.deepEqual([tampered.status, tampered.body.error], [401, "invalid_attributes_hash"]);
  const otherUser = await post(t, p.publicKey, "feed", { user: { id: "43", hash: hmac(p.identitySecret, "43") }, attributes, attributesHash: signed });
  assert.equal(otherUser.status, 401, "the signature is bound to the user id");
  const ok = await post(t, p.publicKey, "feed", { user, attributes, attributesHash: signed });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(titles(ok), ["For pro"]);
  const asObject = await post(t, p.publicKey, "feed", { user, attributes: { plan: "pro" }, attributesHash: signed });
  assert.equal(asObject.status, 400, "only text can be signed");
});

test("targeted updates stay off the public page, RSS and webhooks, until the audience is removed", async () => {
  const calls: string[] = [];
  const t = testApp({}, { webhookFetch: (async (url: string | URL) => { calls.push(String(url)); return new Response(null, { status: 200 }); }) as typeof fetch });
  const p = makeProject(t);
  t.repos.projects.update(p.id, { ...p, publicPage: true, webhooks: ["https://hooks.example.com/x"] });
  const pro = t.repos.entries.create(p.id, null, {
    title: "Secret pro thing", summary: "", body_md: "", body_html: "", category: "new", status: "published",
    published_at: Date.now() - 1000, audience: rules("plan is pro"),
  });
  await t.notifier.runOnce();
  assert.deepEqual(calls, []);
  const page = await request(t.app).get(`/org/changelog/${p.slug}`);
  assert.doesNotMatch(page.text, /Secret pro thing/);
  assert.doesNotMatch((await request(t.app).get(`/org/changelog/${p.slug}/rss.xml`)).text, /Secret pro thing/);
  assert.equal((await request(t.app).get(`/org/changelog/${p.slug}/${pro}`)).status, 404);

  target(t, p.id, pro, null);
  await t.notifier.runOnce();
  assert.equal(calls.length, 1, "for everyone now: announced");
  assert.match((await request(t.app).get(`/org/changelog/${p.slug}`)).text, /Secret pro thing/);
});

/* -------------------------------------------------------- dashboard -- */

test("editor: audience rules are saved, shown in the list, checked, and the preview shows every update", async () => {
  const t = testApp();
  const { agent } = await loggedIn(t);
  const p = makeProject(t);
  const form = (await agent.get(`/org/projects/${p.id}/entries/new`)).text;
  assert.match(form, /doesn't require identity verification/);
  const save = (extra: object) => agent.post(`/org/projects/${p.id}/entries`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: formCsrfFrom(form), title: "Admin tools", summary: "", body_md: "", category: "new", action: "publish", ...extra });

  const bad = await save({ audience: "role is\nseats > many" });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /Audience rule 1: give a value/);
  assert.match(bad.text, /role is\nseats &gt; many/, "kept for fixing");

  const ok = await save({ audience: "role one of admin, owner\r\nseats >= 5", audience_match: "any" });
  assert.equal(ok.status, 303);
  const id = Number(/entries\/(\d+)/.exec(ok.headers.location!)![1]);
  assert.deepEqual(readAudience(t.repos.entries.byId(p.id, id)!.audience), {
    match: "any", rules: [{ attr: "role", op: "one_of", value: ["admin", "owner"] }, { attr: "seats", op: "gte", value: "5" }],
  });
  const edit = (await agent.get(`/org/projects/${p.id}/entries/${id}`)).text;
  assert.match(edit, /role one of admin, owner\nseats &gt;= 5/);
  assert.match(edit, /<option value="any" selected>/);
  assert.match((await agent.get(`/org/projects/${p.id}`)).text, /for: role one of admin, owner or seats &gt;= 5/);
  const preview = await agent.get(`/org/api/preview/${p.id}/feed`);
  assert.deepEqual(titles(preview), ["Admin tools"]);

  // Clearing the box makes it for everyone again.
  const page = (await agent.get(`/org/projects/${p.id}/entries/${id}`)).text;
  await agent.post(`/org/projects/${p.id}/entries/${id}`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: formCsrfFrom(page), title: "Admin tools", summary: "", body_md: "", category: "new", action: "publish", audience: "" });
  assert.equal(t.repos.entries.byId(p.id, id)!.audience, null);
  assert.ok(csrfFrom(page));
});

test("export and import keep the audience; unreadable rules never become everyone", () => {
  const t = testApp();
  const p = makeProject(t);
  const id = makeEntry(t, p.id, { title: "Pro" });
  target(t, p.id, id, rules("plan one of pro, team"));
  const file = exportFile(p, [t.repos.entries.byId(p.id, id)!]);
  assert.deepEqual(file.updates[0]!.audience, { match: "all", rules: [{ attribute: "plan", op: "one_of", value: ["pro", "team"] }] });
  const back = parseImport(JSON.parse(JSON.stringify(file)));
  assert.deepEqual(back.errors, []);
  assert.deepEqual(back.updates[0]!.audience, rules("plan one of pro, team"));
  const broken = exportFile(p, [{ ...t.repos.entries.byId(p.id, id)!, audience: "{oops" }]);
  assert.equal(broken.updates[0]!.audience!.rules[0]!.op, "exists");
  const wrong = parseImport({ ...file, updates: [{ ...file.updates[0], audience: { rules: [{ attribute: "plan", op: "near" }] } }] });
  assert.match(wrong.errors[0]!, /Update 1 \("Pro"\): Audience rule 1/);
});

test("mcp: create and edit a change's audience", async () => {
  const t = testApp();
  const p = makeProject(t);
  const admin = t.repos.admins.byId(t.repos.admins.create("admin@example.com", "unused"))!;
  const { token } = t.repos.apiTokens.create(admin.id, "test", "write", 30);
  let n = 0;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await request(t.app).post("/org/mcp").set("Accept", "application/json, text/event-stream").set("Authorization", `Bearer ${token}`)
      .send({ jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } });
    const res = r.body.result as { isError?: boolean; content: { text: string }[] };
    return { isError: !!res.isError, text: res.content[0]!.text, json: res.isError ? undefined : JSON.parse(res.content[0]!.text) };
  };
  const audience = { match: "all", rules: [{ attribute: "plan", op: "is", value: "pro" }] };
  const made = await tool("create_change", { project: p.slug, title: "Pro reports", publish: true, audience });
  assert.equal(made.isError, false, made.text);
  assert.deepEqual(made.json.audience, audience);
  const id = made.json.id;
  assert.deepEqual((await tool("update_change", { project: p.slug, change_id: id, title: "Pro reports!" })).json.audience, audience, "left out: kept");
  assert.deepEqual((await tool("publish_change", { project: p.slug, change_id: id })).json.audience, audience);
  const bad = await tool("update_change", { project: p.slug, change_id: id, audience: { rules: [{ attribute: "seats", op: "gt", value: "lots" }] } });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /number or a date/);
  assert.equal((await tool("update_change", { project: p.slug, change_id: id, audience: null })).json.audience, undefined, "null: everyone");
});
