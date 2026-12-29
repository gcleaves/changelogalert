import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import request from "supertest";
import { openDatabase } from "../src/db.js";
import { ApiTokenRepo, type TokenScope } from "../src/repo/apiTokens.js";
import { loggedIn, makeEntry, makeProject, ORIGIN, testApp, type TestApp } from "./helpers.js";

const adminOf = (t: TestApp, email = "admin@example.com") =>
  t.repos.admins.byEmail(email) ?? t.repos.admins.byId(t.repos.admins.create(email, "unused"))!;
const tokenFor = (t: TestApp, projectIds: number[] | null, scope: TokenScope = "write") =>
  t.repos.apiTokens.create(adminOf(t).id, "test", scope, 30, { projectIds });

function mcp(t: TestApp, bearer: string) {
  let id = 0;
  const call = async (method: string, params?: unknown) => (await request(t.app).post("/org/mcp").set("Accept", "application/json, text/event-stream")
    .set("Authorization", `Bearer ${bearer}`).send({ jsonrpc: "2.0", id: ++id, method, params })).body;
  return {
    tools: async () => ((await call("tools/list")).result.tools as { name: string }[]).map((x) => x.name),
    instructions: async () => String((await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).result.instructions),
    tool: async (name: string, args: Record<string, unknown> = {}) => {
      const b = await call("tools/call", { name, arguments: args });
      const isError = !!b.error || !!b.result.isError;
      const text = String(b.error?.message ?? b.result.content[0].text);
      return { isError, text, json: isError ? undefined : JSON.parse(text) };
    },
  };
}

test("token projects: over MCP, every tool stays within the token's projects", async () => {
  const t = testApp();
  const mine = makeProject(t), other = makeProject(t);
  const change = makeEntry(t, mine.id), hidden = makeEntry(t, other.id, { title: "Secret plans" });
  const m = mcp(t, tokenFor(t, [mine.id]).token);

  assert.deepEqual((await m.tool("list_projects")).json.projects.map((p: { id: number }) => p.id), [mine.id]);
  assert.equal((await m.tool("get_change", { project: mine.slug, change_id: change })).json.id, change);
  assert.equal((await m.tool("update_project", { project: mine.slug, name: "Renamed" })).json.name, "Renamed");

  // Every tool that takes a project, by slug and by id: the answer an unknown project gets.
  const extra: Record<string, Record<string, unknown>> = {
    get_project: {}, list_changes: {}, get_change: { change_id: hidden }, create_change: { title: "Hi" }, update_change: { change_id: hidden, title: "Hi" },
    publish_change: { change_id: hidden }, publish_release: { release: "v1" }, unpublish_change: { change_id: hidden },
    show_change_again: { change_id: hidden }, delete_change: { change_id: hidden }, update_project: { name: "Taken over" },
  };
  const tools = await m.tools();
  assert.deepEqual(tools.filter((x) => !["list_projects", "list_collections"].includes(x)).sort(), Object.keys(extra).sort(), "a new tool needs a case here");
  for (const [name, args] of Object.entries(extra)) {
    for (const ref of [other.slug, String(other.id)]) {
      const r = await m.tool(name, { project: ref, ...args });
      assert.ok(r.isError, `${name} ${ref}`);
      assert.equal(r.text, `No project "${ref}". Call list_projects to see the projects.`, name);
    }
  }
  assert.equal((await m.tool("get_change", { project: mine.slug, change_id: hidden })).isError, true, "another project's change through its own project");
  assert.equal(t.repos.entries.byId(other.id, hidden)!.title, "Secret plans");
  assert.equal(t.repos.entries.byId(other.id, hidden)!.status, "published");
  assert.equal(t.repos.projects.byId(other.id)!.name, "Acme");
  assert.equal(t.repos.entries.listForAdmin(other.id).length, 1);

  const said = await m.instructions();
  assert.match(said, new RegExp(`only reaches these projects: ${mine.slug}\\.`));
  assert.ok(!said.includes(other.slug));

  // Unlimited tokens are as before, projects made later included.
  const all = mcp(t, tokenFor(t, null).token);
  const later = makeProject(t);
  assert.deepEqual((await all.tool("list_projects")).json.projects.map((p: { id: number }) => p.id).sort(), [mine.id, other.id, later.id].sort());
  assert.ok((await all.tools()).includes("create_project"));
  assert.doesNotMatch(await all.instructions(), /only reaches/);
  assert.equal((await m.tool("list_projects")).json.projects.length, 1, "a later project stays out of reach");
});

test("token projects: collections show only when the token reaches everything in them", async () => {
  const t = testApp();
  const a = makeProject(t), b = makeProject(t), c = makeProject(t);
  const collection = (slug: string, projectIds: number[]) => {
    const id = t.repos.collections.create(slug, slug);
    t.repos.collections.update(id, { name: slug, slug, requireIdentity: false, allowedOrigins: [], styleProjectId: null, publicPage: false, projectIds });
  };
  collection("both", [a.id, b.id]); collection("mixed", [a.id, c.id]); collection("empty", []);
  const seen = async (ids: number[] | null) =>
    (await mcp(t, tokenFor(t, ids).token).tool("list_collections")).json.collections.map((x: { slug: string }) => x.slug).sort();
  assert.deepEqual(await seen([a.id, b.id]), ["both"]);
  assert.deepEqual(await seen([a.id]), []);
  assert.deepEqual(await seen(null), ["both", "empty", "mixed"]);
});

test("token projects: the REST API answers 404 for the others, and keeps the token's access level", async () => {
  const t = testApp();
  const mine = makeProject(t), other = makeProject(t);
  const hidden = makeEntry(t, other.id);
  const { token } = tokenFor(t, [mine.id]);
  const go = (method: "get" | "post" | "patch" | "delete", url: string, body?: object, bearer = token) =>
    request(t.app)[method](`/org/api/v1${url}`).set("Authorization", `Bearer ${bearer}`).send(body);

  assert.deepEqual((await go("get", "/projects")).body.projects.map((p: { slug: string }) => p.slug), [mine.slug]);
  assert.equal((await go("get", `/projects/${mine.slug}/export`)).status, 200);
  assert.equal((await go("post", `/projects/${mine.slug}/changes`, { title: "Hi" })).status, 201);
  const o = `/projects/${other.slug}`;
  for (const [method, url, body] of [
    ["get", o], ["get", `${o}/export`], ["get", `${o}/changes`], ["post", `${o}/changes`, { title: "Hi" }], ["get", `${o}/changes/${hidden}`],
    ["patch", `${o}/changes/${hidden}`, { title: "Hi" }], ["post", `${o}/changes/${hidden}/publish`], ["post", `${o}/changes/${hidden}/unpublish`],
    ["delete", `${o}/changes/${hidden}`], ["post", `${o}/releases/v1/publish`],
  ] as ["get" | "post" | "patch" | "delete", string, object?][]) {
    assert.equal((await go(method, url, body)).status, 404, `${method} ${url}`);
  }
  assert.ok(t.repos.entries.byId(other.id, hidden));

  const draft = tokenFor(t, [mine.id], "draft").token;
  assert.equal((await go("post", `/projects/${mine.slug}/changes`, { title: "Hi", publish: true }, draft)).status, 403);
  assert.equal((await go("post", `/projects/${mine.slug}/changes`, { title: "Hi" }, draft)).status, 201);
});

test("token projects: deleting a token's last project leaves it with none, not all", async () => {
  const t = testApp();
  const a = makeProject(t), b = makeProject(t);
  const { id, token } = tokenFor(t, [a.id]);
  t.repos.projects.delete(a.id);
  assert.deepEqual(t.repos.apiTokens.listFor(adminOf(t).id).find((x) => x.id === id)!.projectIds, []);
  const m = mcp(t, token);
  assert.deepEqual((await m.tool("list_projects")).json.projects, []);
  assert.equal((await m.tool("get_project", { project: b.slug })).isError, true);
  assert.match(await m.instructions(), /since been deleted/);
  t.repos.apiTokens.revoke(adminOf(t).id, id);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM api_token_projects").get()!.n, 0);
});

test("token projects: another tenant's project can't be added", () => {
  const t = testApp();
  const mine = makeProject(t);
  const beta = t.reposFor(t.tenants.byId(t.tenants.create("beta", "Beta"))!);
  const theirs = beta.projects.create("Theirs", "theirs");
  const { id } = tokenFor(t, [mine.id, theirs]);
  assert.deepEqual(t.repos.apiTokens.listFor(adminOf(t).id).find((x) => x.id === id)!.projectIds, [mine.id]);
});

test("token projects: the Account page limits a token, and refuses unclear choices", async () => {
  const t = testApp();
  const a = makeProject(t), b = makeProject(t);
  t.repos.projects.update(b.id, { ...b, name: "Beta <app>" });
  const { agent, csrf } = await loggedIn(t);
  const make = (body: object) => agent.post("/org/account/tokens").type("form").set("Origin", ORIGIN).send({ _csrf: csrf, name: "CI", scope: "draft", days: "30", ...body });
  const tokens = () => t.repos.apiTokens.listFor(adminOf(t).id);

  for (const [body, message] of [
    [{ project_access: "some" }, /Tick at least one project/],
    [{ project_access: "some", projects: "99999" }, /Tick at least one project/],
    [{ project_access: "all", projects: String(a.id) }, /You ticked projects but chose all projects/],
    [{ projects: String(a.id) }, /You ticked projects but chose all projects/],
    [{ project_access: "sum" }, /Choose which projects/],
  ] as [object, RegExp][]) {
    const r = await make(body);
    assert.equal(r.status, 400);
    assert.match(r.text, message);
    // Filled in again, so sending it once more doesn't quietly ask for more access.
    assert.match(r.text, /value="draft" selected/);
    assert.match(r.text, /name="name"[^>]* value="CI"/);
  }
  assert.equal(tokens().length, 0);

  const made = await make({ project_access: "some", projects: [String(b.id)] });
  assert.equal(made.status, 201);
  assert.match(made.text, /created \(drafts only, only for Beta &lt;app&gt;\)/);
  assert.match(made.text, /Only Beta &lt;app&gt;/);
  assert.deepEqual(tokens()[0]!.projectIds, [b.id]);
  assert.deepEqual(t.repos.audit.list().find((e) => e.action === "token.created")!.detail, { token: tokens()[0]!.id, name: "CI", scope: "draft", days: 30, projects: [b.id] });

  const all = await make({ project_access: "all" });
  assert.match(all.text, /created \(drafts only\)/);
  assert.equal(tokens()[0]!.projectIds, null);
});

test("token projects: tokens from before the upgrade still reach every project", () => {
  const file = path.join(os.tmpdir(), `cla-token-projects-${process.pid}.db`);
  try {
    const db = openDatabase(file, { defaultTenant: { slug: "org", name: "Org" } });
    const admin = Number(db.prepare("INSERT INTO admins (tenant_id, email, password_hash, created_at) VALUES (1, 'a@example.com', 'x', 0)").run().lastInsertRowid);
    const { token } = new ApiTokenRepo(db).create(admin, "old", "write", 30);
    db.close();
    // Back to how version 14 left it.
    const old = new DatabaseSync(file);
    old.exec("DROP TABLE api_token_projects; ALTER TABLE api_tokens DROP COLUMN limited; PRAGMA user_version = 14;");
    old.close();
    const upgraded = openDatabase(file);
    const t = new ApiTokenRepo(upgraded).resolve(token, 1);
    assert.equal(t?.name, "old");
    assert.equal(t?.projectIds, null);
    upgraded.close();
  } finally {
    for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
  }
});
