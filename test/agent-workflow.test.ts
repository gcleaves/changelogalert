import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { renderMarkdown } from "../src/content/markdown.js";
import { exportFile, parseImport } from "../src/content/exchange.js";
import type { TokenScope } from "../src/repo/apiTokens.js";
import { formCsrfFrom, loggedIn, makeEntry, makeProject, ORIGIN, testApp, type TestApp } from "./helpers.js";

const ACCEPT = "application/json, text/event-stream";
const PR = "https://github.com/acme/app/pull/123";

function token(t: TestApp, scope: TokenScope, email = "admin@example.com") {
  const admin = t.repos.admins.byEmail(email) ?? t.repos.admins.byId(t.repos.admins.create(email, "unused"))!;
  return t.repos.apiTokens.create(admin.id, `${scope} token`, scope, 30).token;
}

/** An MCP client over supertest: the tool names offered, and tool calls. */
function mcp(t: TestApp, bearer: string) {
  let id = 0;
  const call = (method: string, params?: unknown) => request(t.app).post("/org/mcp").set("Accept", ACCEPT)
    .set("Authorization", `Bearer ${bearer}`).send({ jsonrpc: "2.0", id: ++id, method, params });
  return {
    tools: async () => ((await call("tools/list")).body.result.tools as { name: string }[]).map((x) => x.name),
    instructions: async () => String((await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).body.result.instructions),
    tool: async (name: string, args: Record<string, unknown>) => {
      const r = await call("tools/call", { name, arguments: args });
      const res = r.body.result as { isError?: boolean; content: { text: string }[] } | undefined;
      if (!res) return { isError: true, text: String(r.body.error?.message), json: undefined };
      return { isError: !!res.isError, text: res.content[0]!.text, json: res.isError ? undefined : JSON.parse(res.content[0]!.text) };
    },
  };
}

/** The REST API with a token. */
function api(t: TestApp, bearer: string | null) {
  const go = (r: request.Test) => (bearer ? r.set("Authorization", `Bearer ${bearer}`) : r);
  return {
    get: (path: string) => go(request(t.app).get(`/org/api/v1${path}`)),
    post: (path: string, body: object = {}) => go(request(t.app).post(`/org/api/v1${path}`)).send(body),
    patch: (path: string, body: object) => go(request(t.app).patch(`/org/api/v1${path}`)).send(body),
    delete: (path: string) => go(request(t.app).delete(`/org/api/v1${path}`)),
  };
}

test("agent workflow: a drafts-only token writes and edits drafts over MCP, and can't publish or change what's live", async () => {
  const t = testApp();
  const p = makeProject(t);
  const live = makeEntry(t, p.id, { title: "Already live" });
  const m = mcp(t, token(t, "draft"));

  const tools = await m.tools();
  for (const name of ["list_projects", "get_project", "list_changes", "get_change", "create_change", "update_change"]) assert.ok(tools.includes(name), name);
  for (const name of ["publish_change", "publish_release", "unpublish_change", "show_change_again", "delete_change", "create_project", "update_project"]) {
    assert.ok(!tools.includes(name), `${name} is not offered`);
  }
  assert.match(await m.instructions(), /can only create and edit drafts/);

  const refused = await m.tool("create_change", { project: p.slug, title: "Dark mode", publish: true });
  assert.ok(refused.isError);
  assert.match(refused.text, /only save drafts/);
  assert.match((await m.tool("create_change", { project: p.slug, title: "Dark mode", publish_at: "2030-01-01T00:00:00Z" })).text, /only save drafts/);

  const draft = await m.tool("create_change", { project: p.slug, title: "Dark mode", summary: "Easier on the eyes", external_ref: PR, release: "v2.4.0" });
  assert.equal(draft.json.status, "draft");
  assert.equal(draft.json.external_ref, PR);
  assert.equal(draft.json.release, "v2.4.0");

  // Run twice (an agent retrying, a CI job re-run): the first one comes back, nothing new is made.
  const again = await m.tool("create_change", { project: p.slug, title: "Dark mode, take two", external_ref: PR });
  assert.equal(again.json.id, draft.json.id);
  assert.equal(again.json.already_existed, true);
  assert.equal(again.json.title, "Dark mode");
  assert.equal(t.repos.entries.listForAdmin(p.id).length, 2);

  const edited = await m.tool("update_change", { project: p.slug, change_id: draft.json.id, title: "Dark mode is here" });
  assert.equal(edited.json.title, "Dark mode is here");
  const notDraft = await m.tool("update_change", { project: p.slug, change_id: live, title: "Rewritten" });
  assert.ok(notDraft.isError);
  assert.match(notDraft.text, /is published: this connection can only edit drafts/);
  assert.equal(t.repos.entries.byId(p.id, live)!.title, "Already live");

  // Looking a change up by its reference or release.
  const byRef = await m.tool("list_changes", { project: p.slug, external_ref: PR });
  assert.deepEqual(byRef.json.changes.map((c: { id: number }) => c.id), [draft.json.id]);
  assert.equal((await m.tool("list_changes", { project: p.slug, release: "v9" })).json.total, 0);

  // Another change can't take a reference that's used.
  const other = await m.tool("create_change", { project: p.slug, title: "Other" });
  const taken = await m.tool("update_change", { project: p.slug, change_id: other.json.id, external_ref: PR });
  assert.match(taken.text, /already has this external_ref/);

  // A read token still gets the read tools only; a write token gets them all.
  assert.ok(!(await mcp(t, token(t, "read")).tools()).includes("create_change"));
  assert.ok((await mcp(t, token(t, "write")).tools()).includes("publish_release"));
});

test("agent workflow: publish_release publishes a release's drafts once, keeping backdated ones' dates", async () => {
  const t = testApp();
  const p = makeProject(t);
  const m = mcp(t, token(t, "write"));
  const a = (await m.tool("create_change", { project: p.slug, title: "A", release: "v2.4.0" })).json;
  const b = (await m.tool("create_change", { project: p.slug, title: "B", release: "v2.4.0", publish_at: "2020-01-01T00:00:00Z" })).json;
  const other = (await m.tool("create_change", { project: p.slug, title: "C", release: "v2.5.0" })).json;
  const before = Date.now();

  const out = (await m.tool("publish_release", { project: p.slug, release: "v2.4.0" })).json;
  assert.deepEqual(out.published.map((x: { id: number }) => x.id).sort(), [a.id, b.id].sort());
  const ea = t.repos.entries.byId(p.id, a.id)!, eb = t.repos.entries.byId(p.id, b.id)!;
  assert.equal(ea.status, "published");
  assert.ok(ea.published_at! >= before);
  assert.equal(eb.published_at, Date.parse("2020-01-01T00:00:00Z"));
  assert.equal(t.repos.entries.byId(p.id, other.id)!.status, "draft");

  // Deploying again changes nothing.
  const twice = (await m.tool("publish_release", { project: p.slug, release: "v2.4.0" })).json;
  assert.deepEqual(twice.published, []);
  assert.equal(twice.already_published.length, 2);
  assert.match((await m.tool("publish_release", { project: p.slug, release: "not a release" })).text, /letters, digits/);
});

test("agent workflow: the REST API runs the same operations with API tokens", async () => {
  const t = testApp();
  const p = makeProject(t);
  const draftApi = api(t, token(t, "draft"));

  // Tokens only: none, a wrong one, or a browser's request are refused.
  assert.equal((await api(t, null).get("/projects")).status, 401);
  const wrong = await api(t, "cla_nope").get("/projects");
  assert.equal(wrong.status, 401);
  assert.match(wrong.headers["www-authenticate"] ?? "", /invalid_token/);
  assert.equal((await api(t, "eyJhbGciOi.not.ours").get("/projects")).status, 401);
  assert.equal((await draftApi.get("/projects").set("Origin", "https://evil.example")).status, 403);
  assert.equal((await draftApi.get("/projects")).body.projects[0].slug, p.slug);

  // Created once per reference: 201, then 200 with the same change.
  const body = { title: "Faster exports", summary: "Large files export in seconds.", category: "improvement", external_ref: PR, release: "v2.4.0" };
  const created = await draftApi.post(`/projects/${p.slug}/changes`, body);
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.status, "draft");
  const repeat = await draftApi.post(`/projects/${p.slug}/changes`, body);
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.id, created.body.id);
  assert.equal(repeat.body.already_existed, true);

  const found = await draftApi.get(`/projects/${p.slug}/changes?external_ref=${encodeURIComponent(PR)}&limit=5`);
  assert.equal(found.body.changes.length, 1);
  assert.equal((await draftApi.get(`/projects/${p.id}/changes/${created.body.id}`)).body.body_markdown, "");
  const patched = await draftApi.patch(`/projects/${p.slug}/changes/${created.body.id}`, { body_markdown: "Up to **10×** faster." });
  assert.equal(patched.status, 200);
  assert.match(t.repos.entries.byId(p.id, created.body.id)!.body_html, /<strong>10×<\/strong>/);

  // Checks come back as 422 with the fields, unknown fields included; missing things as 404.
  const bad = await draftApi.post(`/projects/${p.slug}/changes`, { title: "x".repeat(500), colour: "red" });
  assert.equal(bad.status, 422);
  assert.ok(bad.body.details.some((d: { field: string }) => d.field === "title"));
  assert.equal((await draftApi.get("/projects/nope/changes")).status, 404);
  assert.equal((await draftApi.get(`/projects/${p.slug}/changes/99999`)).status, 404);
  assert.equal((await draftApi.post(`/projects/${p.slug}/changes`, { title: "Live now", publish: true })).status, 403);
  assert.equal((await draftApi.get("/nothing-here")).status, 404);

  // A drafts-only token can't publish; a read token can't write at all.
  const noPublish = await draftApi.post(`/projects/${p.slug}/releases/v2.4.0/publish`);
  assert.equal(noPublish.status, 403);
  assert.match(noPublish.body.error, /only create and edit drafts/);
  assert.equal((await draftApi.delete(`/projects/${p.slug}/changes/${created.body.id}`)).status, 403);
  assert.equal((await api(t, token(t, "read")).post(`/projects/${p.slug}/changes`, body)).status, 403);

  // The deploy pipeline publishes the release with a write token.
  const deploy = api(t, token(t, "write"));
  const released = await deploy.post(`/projects/${p.slug}/releases/v2.4.0/publish`);
  assert.equal(released.status, 200);
  assert.equal(released.body.published[0].id, created.body.id);
  assert.equal(t.repos.entries.byId(p.id, created.body.id)!.status, "published");
  // Now live, the drafts-only token can't edit it.
  assert.equal((await draftApi.patch(`/projects/${p.slug}/changes/${created.body.id}`, { title: "Changed" })).status, 403);
});

test("agent workflow: any token exports a project's changes over the REST API as an importable file", async () => {
  const t = testApp();
  const p = makeProject(t);
  t.repos.projects.update(p.id, { ...p, language: "en", languages: ["es"] });
  const live = makeEntry(t, p.id, { title: "Dark mode" });
  t.repos.entries.setTranslations(p.id, live, { es: { title: "Modo oscuro", summary: "", body_md: "", body_html: "", cta_label: null } });
  makeEntry(t, p.id, { title: "Not yet", status: "draft", published_at: null });

  const res = await api(t, token(t, "read")).get(`/projects/${p.slug}/export`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.body.format, exportFile(p, []).format);
  assert.equal(res.body.project.slug, p.slug);
  assert.deepEqual(res.body.updates.map((u: { title: string }) => u.title).sort(), ["Dark mode", "Not yet"]);
  assert.equal(res.body.updates.find((u: { title: string }) => u.title === "Dark mode").translations.es.title, "Modo oscuro");
  assert.deepEqual(parseImport(res.body).errors, [], "the dashboard's Import takes it");

  // By id too; recorded like the dashboard's export; an unknown project is a 404.
  assert.equal((await api(t, token(t, "draft")).get(`/projects/${p.id}/export`)).body.updates.length, 2);
  const event = t.repos.audit.list().find((e) => e.action === "entries.exported");
  assert.deepEqual(event?.detail, { project: p.id, count: 2, via: "API" });
  assert.equal((await api(t, token(t, "read")).get("/projects/nope/export")).status, 404);
  assert.equal((await api(t, null).get(`/projects/${p.slug}/export`)).status, 401);
});

test("agent workflow: the widget API still answers in single-tenant mode, next to the REST API", async () => {
  const t = testApp({ SINGLE_TENANT: "true", DEFAULT_TENANT_SLUG: "org" });
  const p = makeProject(t);
  const feed = await request(t.app).post(`/api/v1/widget/${p.publicKey}/feed`).set("Origin", "https://app.example.com").send({ anonymousId: "anonANONanonANON1234" });
  assert.equal(feed.status, 200);
  const r = await request(t.app).get("/api/v1/projects").set("Authorization", `Bearer ${token(t, "read")}`);
  assert.equal(r.status, 200, r.text);
});

test("agent workflow: the dashboard makes drafts-only tokens, edits release and reference, and publishes a release", async () => {
  const t = testApp();
  const p = makeProject(t);
  const { agent, csrf } = await loggedIn(t);
  const post = (path: string, body: object) => agent.post(`/org${path}`).type("form").set("Origin", ORIGIN).send({ _csrf: csrf, ...body });

  const made = await post("/account/tokens", { name: "Issue agent", scope: "draft", days: "30" });
  assert.equal(made.status, 201);
  assert.match(made.text, /created \(drafts only\)/);
  assert.match(made.text, /\/org\/api\/v1\/projects<\/code>/);
  assert.equal(t.repos.apiTokens.listFor(t.repos.admins.byEmail("admin@example.com")!.id)[0]!.scope, "draft");

  const form = { title: "Dark mode", summary: "", body_md: "", category: "new", action: "draft", release: "v2.4.0", external_ref: PR };
  const saved = await post(`/projects/${p.id}/entries`, form);
  assert.equal(saved.status, 303);
  const e = t.repos.entries.listForAdmin(p.id)[0]!;
  assert.equal(e.release, "v2.4.0");
  assert.equal(e.external_ref, PR);
  const page = await agent.get(`/org/projects/${p.id}/entries/${e.id}`);
  assert.match(page.text, /name="release" maxlength="60" value="v2.4.0"/);

  const dup = await post(`/projects/${p.id}/entries`, { ...form, title: "Again" });
  assert.equal(dup.status, 400);
  assert.match(dup.text, /Another update already has this reference/);
  const badRelease = await post(`/projects/${p.id}/entries`, { ...form, external_ref: "", release: "v 2" });
  assert.match(badRelease.text, /A release is 1–60/);

  const list = await agent.get(`/org/projects/${p.id}`);
  assert.match(list.text, /acme\/app#123/);
  assert.match(list.text, /Publish <span class="mono">v2.4.0<\/span> \(1 draft\)/);
  const csrf2 = formCsrfFrom(list.text);
  const pub = await agent.post(`/org/projects/${p.id}/releases/publish`).type("form").set("Origin", ORIGIN).send({ _csrf: csrf2, release: "v2.4.0" });
  assert.equal(pub.status, 303);
  assert.equal(t.repos.entries.byId(p.id, e.id)!.status, "published");
  assert.ok(t.repos.audit.list(50).some((x) => x.action === "release.published"));
});

test("agent workflow: export and import keep reference and release, without duplicating a reference", () => {
  const t = testApp();
  const p = makeProject(t);
  const id = t.repos.entries.create(p.id, null, {
    title: "Dark mode", summary: "", body_md: "", body_html: "", category: "new", status: "draft", published_at: null, external_ref: PR, release: "v2.4.0",
  });
  const file = exportFile(p, [t.repos.entries.byId(p.id, id)!], Date.now(), () => ({}));
  assert.equal(file.updates[0]!.external_ref, PR);
  assert.equal(file.updates[0]!.release, "v2.4.0");
  const { updates, errors } = parseImport(JSON.parse(JSON.stringify(file)));
  assert.deepEqual(errors, []);
  t.repos.entries.importMany(p.id, null, updates.map((u) => ({ ...u, body_html: renderMarkdown(u.body_md) })));
  const all = t.repos.entries.listForAdmin(p.id);
  assert.equal(all.length, 2);
  assert.equal(all.filter((e) => e.external_ref === PR).length, 1, "the copy is imported without the reference");
  assert.ok(all.every((e) => e.release === "v2.4.0"));
  assert.match(parseImport({ ...file, updates: [{ ...file.updates[0], release: "v 2" }] }).errors[0] ?? "", /A release is/);
});
