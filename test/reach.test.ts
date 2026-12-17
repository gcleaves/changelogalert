import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import request from "supertest";
import { webhookKind } from "../src/notify/webhooks.js";
import { formCsrfFrom, loggedIn, makeEntry, makeProject, ORIGIN, testApp, type TestApp } from "./helpers.js";

const APP = "https://app.example.com";
const ANON = "anonANONanonANON1234";
const feed = (t: TestApp, key: string) => request(t.app).post(`/api/v1/widget/${key}/feed`).set("Origin", APP).send({ anonymousId: ANON });
const views = (t: TestApp, key: string, body: object) => request(t.app).post(`/api/v1/widget/${key}/views`).set("Origin", APP).send({ anonymousId: ANON, ...body });
const DAY = 86_400_000;

/** A fetch that records requests and answers with `status`. */
function recorder(status = 200) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetchFn = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: String(init?.body ?? "") });
    return new Response(null, { status });
  }) as typeof fetch;
  return { calls, fetchFn };
}

/* ---------------------------------------------------------- pin / end -- */

test("pin and end date: pinned first, ended ones leave the feed and stop counting views; the editor checks the dates", async () => {
  const t = testApp();
  const p = makeProject(t);
  const old = makeEntry(t, p.id, { title: "Old but pinned", published_at: Date.now() - 10 * DAY });
  const fresh = makeEntry(t, p.id, { title: "Fresh" });
  const ended = makeEntry(t, p.id, { title: "Maintenance done", published_at: Date.now() - 2 * DAY });
  const cur = (id: number) => t.repos.entries.byId(p.id, id)!;
  t.repos.entries.update(p.id, old, { ...cur(old), pinned: true });
  t.repos.entries.update(p.id, ended, { ...cur(ended), expires_at: Date.now() - 1000 });

  const res = await feed(t, p.publicKey);
  assert.deepEqual(res.body.entries.map((e: { title: string }) => e.title), ["Old but pinned", "Fresh"]);
  assert.deepEqual(res.body.entries.map((e: { pinned: boolean }) => e.pinned), [true, false]);
  assert.equal((await views(t, p.publicKey, { ids: [ended], kind: "seen" })).body.recorded, 0);
  assert.equal(cur(fresh).pinned, 0, "left out on an update: kept");

  const { agent } = await loggedIn(t);
  const list = (await agent.get(`/org/projects/${p.id}`)).text;
  assert.match(list, /Ended/);
  assert.match(list, /pinned/);
  const form = (await agent.get(`/org/projects/${p.id}/entries/new`)).text;
  const save = (extra: object) => agent.post(`/org/projects/${p.id}/entries`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: formCsrfFrom(form), title: "Planned downtime", summary: "", body_md: "", category: "announcement", action: "publish", ...extra });
  const bad = await save({ published_at: "2026-06-02T10:00:00.000Z", expires_at: "2026-06-01T10:00:00.000Z" });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /must be later than the publish date/);
  const ok = await save({ pinned: "1", published_at: "2026-06-01T10:00:00.000Z", expires_at: "2026-06-02T10:00:00.000Z" });
  assert.equal(ok.status, 303);
  const id = Number(/entries\/(\d+)/.exec(ok.headers.location!)![1]);
  assert.deepEqual([cur(id).pinned, cur(id).expires_at], [1, Date.parse("2026-06-02T10:00:00.000Z")]);
});

/* ---------------------------------------------------------------- CTA -- */

test("button: only http(s) or a path in the host app; in the feed; clicks counted once per user", async () => {
  const t = testApp();
  const { agent } = await loggedIn(t);
  const p = makeProject(t);
  const form = (await agent.get(`/org/projects/${p.id}/entries/new`)).text;
  const save = (extra: object) => agent.post(`/org/projects/${p.id}/entries`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: formCsrfFrom(form), title: "Dark mode", summary: "", body_md: "", category: "new", action: "publish", ...extra });

  for (const url of ["javascript:alert(1)", "//evil.example/x", "/\\evil.example", "data:text/html,x", "https://user:pw@example.com/", "ftp://example.com"]) {
    const res = await save({ cta_label: "Try it", cta_url: url });
    assert.equal(res.status, 400, url);
    assert.match(res.text, /Button link must start with/);
  }
  assert.match((await save({ cta_label: "Try it", cta_url: "" })).text, /Add a link for the button/);
  assert.match((await save({ cta_label: "x".repeat(41), cta_url: "/settings" })).text, /40 characters or fewer/);

  const res = await save({ cta_label: "Try it", cta_url: "/settings/appearance" });
  assert.equal(res.status, 303);
  const id = Number(/entries\/(\d+)/.exec(res.headers.location!)![1]);
  const e = (await feed(t, p.publicKey)).body.entries[0];
  assert.deepEqual(e.cta, { label: "Try it", url: "/settings/appearance" });

  assert.equal((await views(t, p.publicKey, { ids: [id], kind: "clicked" })).status, 200);
  assert.equal((await views(t, p.publicKey, { ids: [id], kind: "clicked" })).status, 200);
  assert.equal((await views(t, p.publicKey, { ids: "all", kind: "clicked" })).status, 400);
  const row = t.repos.entries.listForAdmin(p.id)[0]!;
  assert.deepEqual([row.clicked_count, row.seen_count], [1, 1], "a click also counts as seen");
  assert.match((await agent.get(`/org/projects/${p.id}`)).text, /Clicked/);

  // Removing the link removes the button (and its text).
  const form2 = (await agent.get(`/org/projects/${p.id}/entries/${id}`)).text;
  await agent.post(`/org/projects/${p.id}/entries/${id}`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: formCsrfFrom(form2), title: "Dark mode", summary: "", body_md: "", category: "new", action: "publish", cta_label: "", cta_url: "" });
  assert.deepEqual([t.repos.entries.byId(p.id, id)!.cta_url, t.repos.entries.byId(p.id, id)!.cta_label], [null, null]);
  assert.equal((await feed(t, p.publicKey)).body.entries[0].cta, undefined);
});

/* -------------------------------------------------------- public page -- */

test("public page: off by default; when on, live updates only, pinned first, a page per update, RSS; no scripts", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  const p = makeProject(t);
  const live = makeEntry(t, p.id, { title: "Faster <exports> & more", published_at: Date.now() - DAY });
  makeEntry(t, p.id, { title: "Secret draft", status: "draft", published_at: null });
  makeEntry(t, p.id, { title: "Coming soon", published_at: Date.now() + DAY });
  const ended = makeEntry(t, p.id, { title: "Old maintenance" });
  const quiet = makeEntry(t, p.id, { title: "Quiet past one", published_at: Date.now() - 30 * DAY, quiet: true });
  const cur = (id: number) => t.repos.entries.byId(p.id, id)!;
  t.repos.entries.update(p.id, ended, { ...cur(ended), expires_at: Date.now() - 1000 });
  t.repos.entries.update(p.id, quiet, { ...cur(quiet), pinned: true, cta_label: "Open it", cta_url: "/inside-the-app" });
  t.repos.entries.update(p.id, live, { ...cur(live), cta_label: "See docs", cta_url: "https://docs.example.com/x" });

  const base = `/org/changelog/${p.slug}`;
  assert.equal((await request(t.app).get(base)).status, 404);
  assert.equal((await request(t.app).get(`${base}/rss.xml`)).status, 404);

  const settings = (await agent.get(`/org/projects/${p.id}/settings`)).text;
  const saved = await agent.post(`/org/projects/${p.id}/settings`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: formCsrfFrom(settings), name: p.name, slug: p.slug, allowedOrigins: APP, publicPage: "1" });
  assert.equal(saved.status, 303, saved.text);
  assert.match((await agent.get(`/org/projects/${p.id}/settings`)).text, new RegExp(`${ORIGIN}/org/changelog/${p.slug}/rss.xml`));

  const page = await request(t.app).get(base);
  assert.equal(page.status, 200);
  assert.match(String(page.headers["cache-control"]), /public, max-age=60, no-transform/);
  const nonce = /style-src 'nonce-([^']+)'/.exec(String(page.headers["content-security-policy"]))?.[1];
  assert.ok(nonce);
  assert.match(page.text, new RegExp(`<style nonce="${nonce.replace(/[+/=]/g, "\\$&")}">`));
  assert.doesNotMatch(page.text, /<script/);
  assert.doesNotMatch(page.headers["set-cookie"]?.toString() ?? "", /./, "no cookies");
  assert.ok(page.text.indexOf("Quiet past one") < page.text.indexOf("Faster"), "pinned first");
  assert.match(page.text, /Faster &lt;exports&gt; &amp; more/);
  for (const hidden of ["Secret draft", "Coming soon", "Old maintenance"]) assert.doesNotMatch(page.text, new RegExp(hidden));
  assert.match(page.text, /href="https:\/\/docs\.example\.com\/x"/);
  assert.doesNotMatch(page.text, /inside-the-app/, "a path in the host app means nothing here");
  assert.match(page.text, new RegExp(`href="${ORIGIN}/org/changelog/${p.slug}/${live}"`));

  const one = await request(t.app).get(`${base}/${live}`);
  assert.equal(one.status, 200);
  assert.match(one.text, /<meta property="og:title" content="Faster &lt;exports&gt; &amp; more/);
  for (const path of [`${base}/${ended}`, `${base}/999999`, `${base}/abc`]) assert.equal((await request(t.app).get(path)).status, 404, path);

  const rss = await request(t.app).get(`${base}/rss.xml`);
  assert.equal(rss.status, 200);
  assert.match(String(rss.headers["content-type"]), /application\/rss\+xml/);
  assert.match(rss.text, /<title>Faster &lt;exports&gt; &amp; more<\/title>/);
  assert.match(rss.text, new RegExp(`<guid isPermaLink="true">${ORIGIN}/org/changelog/${p.slug}/${live}</guid>`));
  assert.ok(rss.text.indexOf("Faster") < rss.text.indexOf("Quiet past one"), "RSS is newest first, pins aside");
  assert.doesNotMatch(rss.text, /Secret draft|Coming soon|Old maintenance/);

  // Another tenant's project with the same slug isn't reachable through this tenant.
  const betaId = t.tenants.create("beta", "Beta");
  const beta = t.reposFor(t.tenants.byId(betaId)!);
  const bp = beta.projects.create("Beta app", "beta-app");
  beta.projects.update(bp, { ...beta.projects.byId(bp)!, publicPage: true });
  assert.equal((await request(t.app).get(`/org/changelog/beta-app`)).status, 404);
  assert.equal((await request(t.app).get(`/beta/changelog/beta-app`)).status, 200);
  void csrf;
});

test("public page: pages of 20; single-tenant mode serves it at /changelog/<slug>", async () => {
  const t = testApp({ SINGLE_TENANT: "true" });
  const p = makeProject(t);
  t.repos.projects.update(p.id, { ...t.repos.projects.byId(p.id)!, publicPage: true });
  for (let i = 0; i < 25; i++) makeEntry(t, p.id, { title: `Update ${i}`, published_at: Date.now() - (i + 1) * 60_000 });
  const first = await request(t.app).get(`/changelog/${p.slug}`);
  assert.equal(first.status, 200);
  assert.equal((first.text.match(/<article /g) ?? []).length, 20);
  assert.match(first.text, /rel="next"/);
  const second = await request(t.app).get(`/changelog/${p.slug}?page=2`);
  assert.equal((second.text.match(/<article /g) ?? []).length, 5);
  assert.match(second.text, /rel="prev"/);
  assert.equal((await request(t.app).get(`/changelog/${p.slug}?page=9`)).status, 302);
});

/* ------------------------------------------------------ notifications -- */

test("webhook kinds are told apart by host", () => {
  assert.equal(webhookKind("https://hooks.slack.com/services/T/B/x"), "slack");
  assert.equal(webhookKind("https://discord.com/api/webhooks/1/abc"), "discord");
  assert.equal(webhookKind("https://acme.webhook.office.com/webhookb2/x"), "teams");
  assert.equal(webhookKind("https://prod-01.westeurope.logic.azure.com/workflows/x"), "teams");
  assert.equal(webhookKind("https://hooks.slack.com.evil.example/x"), "json");
  assert.equal(webhookKind("https://example.com/hook"), "json");
});

test("notifications: each update once when it goes live; quiet, imported, ended and old ones never; JSON is signed", async () => {
  const { calls, fetchFn } = recorder();
  const t = testApp({}, { webhookFetch: fetchFn });
  const { agent, csrf } = await loggedIn(t);
  const p = makeProject(t);
  const before = makeEntry(t, p.id, { title: "Before webhooks" });
  await t.notifier.runOnce();
  assert.equal(calls.length, 0, "nothing to send to");
  assert.ok(t.repos.entries.byId(p.id, before)!.notified_at, "claimed anyway, so adding a webhook later doesn't send it");

  const settings = (await agent.get(`/org/projects/${p.id}/settings`)).text;
  const save = (webhooks: string) => agent.post(`/org/projects/${p.id}/settings`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: formCsrfFrom(settings), name: p.name, slug: p.slug, allowedOrigins: APP, webhooks, publicPage: "1" });
  assert.match((await save("http://example.com/hook")).text, /must start with https/);
  assert.match((await save(Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`).join("\n"))).text, /At most 5 webhooks/);
  assert.equal((await save("https://hooks.slack.com/services/T/B/x\nhttps://example.com/hook")).status, 303);
  const proj = t.repos.projects.byId(p.id)!;
  assert.deepEqual(proj.webhooks, ["https://hooks.slack.com/services/T/B/x", "https://example.com/hook"]);
  assert.match(proj.webhookSecret!, /^whsec_/);

  const now = Date.now();
  const live = makeEntry(t, p.id, { title: "Dark <mode> & more" });
  makeEntry(t, p.id, { title: "Quiet", quiet: true });
  const scheduled = makeEntry(t, p.id, { title: "Later", published_at: now + 60_000 });
  makeEntry(t, p.id, { title: "A draft", status: "draft", published_at: null });
  const gone = makeEntry(t, p.id, { title: "Already ended" });
  t.repos.entries.update(p.id, gone, { ...t.repos.entries.byId(p.id, gone)!, expires_at: now - 1 });
  await agent.post(`/org/projects/${p.id}/import`).set("Origin", ORIGIN).set("X-CSRF-Token", csrf)
    .send({ file: { format: "changelog-alert/updates", version: 1, updates: [{ title: "Imported", status: "published", published_at: new Date(now - DAY).toISOString() }] }, as_drafts: false });

  await t.notifier.runOnce(now);
  assert.equal(calls.length, 2, "one update, two webhooks");
  const slack = calls.find((c) => c.url.startsWith("https://hooks.slack.com"))!;
  const json = calls.find((c) => c.url === "https://example.com/hook")!;
  const sb = JSON.parse(slack.body);
  assert.match(sb.blocks[0].text.text, new RegExp(`<${ORIGIN}/org/changelog/${p.slug}/${live}\\|Dark &lt;mode&gt; &amp; more>`));
  const jb = JSON.parse(json.body);
  assert.deepEqual([jb.event, jb.update.id, jb.update.title], ["update.published", live, "Dark <mode> & more"]);
  const [, ts, sig] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(json.headers["x-changelog-signature"]!)!;
  assert.equal(sig, createHmac("sha256", proj.webhookSecret!).update(`${ts}.${json.body}`).digest("hex"));
  assert.equal(slack.headers["x-changelog-signature"], undefined);
  assert.deepEqual(t.repos.projects.byId(p.id)!.webhookStatus!.results.map((r) => r.ok), [true, true]);

  await t.notifier.runOnce(now + 1000);
  assert.equal(calls.length, 2, "never twice");
  await t.notifier.runOnce(now + 61_000);
  assert.equal(calls.length, 4, "the scheduled one when its time comes");
  assert.equal(JSON.parse(calls[3]!.body).update?.id ?? scheduled, scheduled);

  // The test button.
  const res = await agent.post(`/org/projects/${p.id}/webhooks/test`).type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(settings) });
  assert.equal(res.headers.location, `/org/projects/${p.id}/settings?ok=webhook-test-ok#notifications`);
  assert.equal(calls.length, 6);
});

test("notifications: a failing webhook is reported, not retried; shown on the settings page", async () => {
  const { calls, fetchFn } = recorder(500);
  const t = testApp({}, { webhookFetch: fetchFn });
  const p = makeProject(t);
  t.repos.projects.update(p.id, { ...t.repos.projects.byId(p.id)!, webhooks: ["https://example.com/hook"] });
  makeEntry(t, p.id, { title: "One" });
  await t.notifier.runOnce();
  await t.notifier.runOnce();
  assert.equal(calls.length, 1);
  assert.deepEqual(t.repos.projects.byId(p.id)!.webhookStatus!.results, [{ host: "example.com", ok: false, detail: "HTTP 500" }]);

  const { agent } = await loggedIn(t);
  assert.match((await agent.get(`/org/projects/${p.id}/settings`)).text, /example\.com: failed \(HTTP 500\)/);
});

/* ---------------------------------------------------------------- MCP -- */

function tokenFor(t: TestApp) {
  const admin = t.repos.admins.byEmail("admin@example.com") ?? t.repos.admins.byId(t.repos.admins.create("admin@example.com", "unused"))!;
  return t.repos.apiTokens.create(admin.id, "test", "write", 30);
}

function mcpClient(t: TestApp, token: string) {
  let id = 0;
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await request(t.app).post("/org/mcp").set("Accept", "application/json, text/event-stream").set("Authorization", `Bearer ${token}`)
      .send({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } });
    assert.equal(r.status, 200, r.text);
    const res = r.body.result as { isError?: boolean; content: { text: string }[] };
    return { isError: !!res.isError, text: res.content[0]!.text, json: res.isError ? undefined : JSON.parse(res.content[0]!.text) };
  };
  return { tool };
}

test("mcp: button, pin and end date on changes; public page on projects", async () => {
  const t = testApp();
  const p = makeProject(t);
  const { tool } = mcpClient(t, tokenFor(t).token);
  const bad = await tool("create_change", { project: p.slug, title: "X", button_text: "Go", button_link: "javascript:alert(1)" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /Button link must start with/);
  const made = await tool("create_change", {
    project: p.slug, title: "Dark mode", publish: true, pinned: true, ends_at: "2099-01-01T00:00:00Z",
    button_text: "Try it", button_link: "https://example.com/dark",
  });
  assert.equal(made.isError, false, made.text);
  assert.deepEqual([made.json.pinned, made.json.ends_at, made.json.button], [true, "2099-01-01T00:00:00.000Z", { text: "Try it", link: "https://example.com/dark" }]);
  const id = made.json.id as number;
  const kept = await tool("update_change", { project: p.slug, change_id: id, title: "Dark mode is here" });
  assert.deepEqual([kept.json.pinned, kept.json.button?.link], [true, "https://example.com/dark"], "left out: kept");
  const cleared = await tool("update_change", { project: p.slug, change_id: id, pinned: false, ends_at: null, button_link: null });
  assert.deepEqual([cleared.json.pinned, cleared.json.ends_at, cleared.json.button], [undefined, undefined, undefined]);

  const on = await tool("update_project", { project: p.slug, public_page: true });
  assert.equal(on.json.public_page.rss, `${ORIGIN}/org/changelog/${p.slug}/rss.xml`);
  assert.equal((await tool("get_project", { project: p.slug })).json.public_page.url, `${ORIGIN}/org/changelog/${p.slug}`);
});
