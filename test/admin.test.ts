import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { csrfFrom, formCsrfFrom, loggedIn, makeEntry, makeProject, ORIGIN, PASSWORD, testApp } from "./helpers.js";
import { parseOrigins } from "../src/content/validate.js";
import { hashPassword } from "../src/security/passwords.js";

test("dashboard requires a session", async () => {
  const t = testApp();
  t.repos.admins.create("a@example.com", await hashPassword(PASSWORD));
  const res = await request(t.app).get("/org/projects").set("Accept", "text/html");
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "/org/login");
  assert.equal((await request(t.app).get("/org/api/preview/1/feed").set("Accept", "application/json")).status, 401);
});

test("admin pages send a strict CSP and anti-framing headers", async () => {
  const t = testApp();
  const { agent } = await loggedIn(t);
  const res = await agent.get("/org/projects");
  const csp = res.headers["content-security-policy"]!;
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers["x-frame-options"], "DENY");
  assert.equal(res.headers["cache-control"], "no-store, no-transform");
});

test("pages load the dashboard's files by a hash of their contents", async () => {
  const t = testApp();
  const { agent } = await loggedIn(t);
  const p = makeProject(t);
  const page = (await agent.get(`/org/projects/${p.id}/settings`)).text;
  for (const file of ["/assets/admin.js", "/assets/admin.css", "/widget.js"]) {
    const url = new RegExp(`"(${file.replace(/[./]/g, "\\$&")}\\?v=[0-9a-f]{12})"`).exec(page)?.[1];
    assert.ok(url, `${file} without a version`);
    // The tagged URL serves the file.
    const res = await request(t.app).get(url);
    assert.equal(res.status, 200, url);
  }
});

test("session cookie is HttpOnly and SameSite=Strict; login rotates it", async () => {
  const t = testApp();
  t.repos.admins.create("a@example.com", await hashPassword(PASSWORD));
  const agent = request.agent(t.app);
  const csrf = csrfFrom((await agent.get("/org/login")).text);
  const res = await agent.post("/org/login").type("form").set("Origin", ORIGIN).send({ email: "a@example.com", password: PASSWORD, _csrf: csrf });
  const cookie = (res.headers["set-cookie"] as unknown as string[]).find((c) => c.startsWith("cla_sid_1="))!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
});

test("login: wrong password fails generically and is rate limited", async () => {
  const t = testApp();
  t.repos.admins.create("a@example.com", await hashPassword(PASSWORD));
  const agent = request.agent(t.app);
  const csrf = csrfFrom((await agent.get("/org/login")).text);
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    const r = await agent.post("/org/login").type("form").set("Origin", ORIGIN).send({ email: "a@example.com", password: "wrong-password", _csrf: csrf });
    statuses.push(r.status);
    if (i === 0) assert.match(r.text, /Email or password is incorrect/);
  }
  assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401]);
  assert.equal(statuses[5], 429);
  // Even the right password is refused while locked out.
  const locked = await agent.post("/org/login").type("form").set("Origin", ORIGIN).send({ email: "a@example.com", password: PASSWORD, _csrf: csrf });
  assert.equal(locked.status, 429);
});

test("CSRF: state changes need a valid token and a same-origin request", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  const body = { name: "X", slug: "x-proj" };
  assert.equal((await agent.post("/org/projects").type("form").set("Origin", ORIGIN).send(body)).status, 403);
  assert.equal((await agent.post("/org/projects").type("form").set("Origin", ORIGIN).send({ ...body, _csrf: "forged" })).status, 403);
  assert.equal((await agent.post("/org/projects").type("form").set("Origin", "https://evil.example").send({ ...body, _csrf: csrf })).status, 403);
  assert.equal((await agent.post("/org/projects").type("form").set("Sec-Fetch-Site", "cross-site").send({ ...body, _csrf: csrf })).status, 403);
  assert.equal((await agent.post("/org/projects").type("form").set("Origin", ORIGIN).send({ ...body, _csrf: csrf })).status, 303);
  assert.equal(t.repos.projects.list().length, 1);
});

test("stored XSS: hostile entry fields are escaped in the dashboard and sanitized for the widget", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  const p = makeProject(t);
  const evil = `"><img src=x onerror=alert(1)><script>alert(2)</script>`;
  const res = await agent.post(`/org/projects/${p.id}/entries`).type("form").set("Origin", ORIGIN).send({
    _csrf: csrf, title: evil, summary: evil, category: "new", action: "publish",
    body_md: `${evil}\n\n[x](javascript:alert(3))`,
  });
  assert.equal(res.status, 303);
  const list = await agent.get(`/org/projects/${p.id}`);
  assert.doesNotMatch(list.text, /<img src=x|<script>alert/);
  assert.match(list.text, /&lt;img src=x onerror=alert\(1\)&gt;/);
  const entry = t.repos.entries.listForAdmin(p.id)[0]!;
  assert.doesNotMatch(entry.body_html, /<img|<script|href="javascript:/i);
  const edit = await agent.get(`/org/projects/${p.id}/entries/${entry.id}`);
  assert.doesNotMatch(edit.text, /<script>alert/);
});

test("entries: draft, publish and schedule", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  const p = makeProject(t);
  const post = (body: object) => agent.post(`/org/projects/${p.id}/entries`).type("form").set("Origin", ORIGIN).send({ _csrf: csrf, category: "fix", summary: "", body_md: "", ...body });
  assert.match((await post({ title: "Draft one", action: "draft" })).headers.location!, /ok=draft/);
  assert.match((await post({ title: "Live one", action: "publish" })).headers.location!, /ok=published/);
  const future = new Date(Date.now() + 86_400_000).toISOString();
  assert.match((await post({ title: "Later", action: "publish", published_at: future })).headers.location!, /ok=scheduled/);
  assert.equal((await post({ title: "", action: "publish" })).status, 400);
  const live = t.repos.feed.feed(p.id, null, 10).map((e) => e.title);
  assert.deepEqual(live, ["Live one"]);
});

test("settings: invalid origins, theme values and CSS are refused; valid ones saved", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  const p = makeProject(t);
  const base = { _csrf: csrf, name: "Acme", slug: p.slug, allowedOrigins: "https://app.example.com" };
  const bad = await agent.post(`/org/projects/${p.id}/settings`).type("form").set("Origin", ORIGIN).send({
    ...base, allowedOrigins: "javascript:alert(1)\nhttps://ok.example/path", "theme.accentColor": "red;}*{x:y", customCss: ".a{background:url(https://t.example)}",
  });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /not a valid origin/);
  assert.match(bad.text, /Custom CSS/);
  // Each problem is under its field too; the first field with one gets the focus.
  assert.match(bad.text, /<a href="#allowed-origins">/);
  assert.match(bad.text, /<textarea name="allowedOrigins" id="allowed-origins" aria-invalid="true" aria-describedby="allowed-origins-error" autofocus/);
  assert.match(bad.text, /<\/textarea><span class="field-error" id="allowed-origins-error"><span>&quot;javascript:alert\(1\)&quot; is not a valid origin/);
  assert.match(bad.text, /<textarea name="customCss" id="custom-css" aria-invalid="true" aria-describedby="custom-css-error" aria-label/);
  assert.equal(bad.text.match(/ autofocus/g)?.length, 1);
  assert.match(bad.text, /name="slug" id="project-slug" required/);
  const good = await agent.post(`/org/projects/${p.id}/settings`).type("form").set("Origin", ORIGIN).send({
    ...base, allowedOrigins: "https://app.example.com/\nhttp://localhost:5173", "theme.accentColor": "#ff0066", customCss: ".cla-title{letter-spacing:.02em}", requireIdentity: "1",
  });
  assert.equal(good.status, 303);
  const saved = t.repos.projects.byId(p.id)!;
  assert.deepEqual(saved.allowedOrigins, ["https://app.example.com", "http://localhost:5173"]);
  assert.equal(saved.theme.accentColor, "#ff0066");
  assert.equal(saved.requireIdentity, true);
});

test("settings: category pill options are saved; Same as accent stores no colour for New", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  const p = makeProject(t);
  const page = await agent.get(`/org/projects/${p.id}/settings`);
  assert.match(page.text, /name="follow" value="catNewColor" checked/);
  assert.match(page.text, /<option value="soft" selected>Soft \(tinted\)<\/option>/);
  const save = (extra: Record<string, string>) => agent.post(`/org/projects/${p.id}/settings`).type("form").set("Origin", ORIGIN).send({
    _csrf: csrf, name: "Acme", slug: p.slug, allowedOrigins: "https://app.example.com", ...extra,
  });

  let res = await save({ "theme.catNewColor": "#123456", "theme.catFixColor": "#00aa00", "theme.categoryStyle": "outline", "theme.categoryShape": "rounded", "theme.categoryCase": "as-written" });
  assert.equal(res.status, 303);
  let theme = t.repos.projects.byId(p.id)!.theme;
  assert.equal(theme.catNewColor, "#123456");
  assert.equal(theme.catFixColor, "#00aa00");
  assert.deepEqual([theme.categoryStyle, theme.categoryShape, theme.categoryCase], ["outline", "rounded", "as-written"]);
  const again = (await agent.get(`/org/projects/${p.id}/settings`)).text;
  assert.doesNotMatch(again, /name="follow" value="catNewColor" checked/);
  assert.match(again, /<option value="outline" selected>/);

  // Ticked, the picker's colour is ignored (the dashboard script also disables it).
  res = await save({ "theme.catNewColor": "#123456", follow: "catNewColor" });
  assert.equal(t.repos.projects.byId(p.id)!.theme.catNewColor, "");
  res = await save({ "theme.categoryStyle": "glow" });
  assert.equal(res.status, 400);
  assert.match(res.text, /categoryStyle/);

  // Unread indicator: a number by default, or a dot.
  assert.match(again, /<select name="theme\.unreadStyle"><option value="count" selected>Number<\/option>/);
  res = await save({ "theme.unreadStyle": "dot" });
  assert.equal(res.status, 303);
  assert.equal(t.repos.projects.byId(p.id)!.theme.unreadStyle, "dot");
  assert.match((await agent.get(`/org/projects/${p.id}/settings`)).text, /<option value="dot" selected>Dot<\/option>/);
  assert.equal((await save({ "theme.unreadStyle": "both" })).status, 400);

  // Its styling. Picked colours are kept unless their "follow" box is ticked; unknown follow names are ignored.
  res = await agent.post(`/org/projects/${p.id}/settings`).type("form").set("Origin", ORIGIN).send(
    `_csrf=${encodeURIComponent(csrf)}&name=Acme&slug=${p.slug}&allowedOrigins=${encodeURIComponent("https://app.example.com")}` +
    "&theme.unreadColor=%23ff0000&theme.unreadSize=large&theme.unreadRing=hide&theme.unreadRingColor=%2300ff00" +
    "&theme.unreadCorner=bottom-left&theme.unreadOffsetX=-3&theme.unreadOffsetY=5&follow=unreadRingColor&follow=accentColor&follow=__proto__");
  assert.equal(res.status, 303, res.text);
  theme = t.repos.projects.byId(p.id)!.theme;
  assert.deepEqual(
    [theme.unreadColor, theme.unreadSize, theme.unreadRing, theme.unreadRingColor, theme.unreadCorner, theme.unreadOffsetX, theme.unreadOffsetY, theme.accentColor],
    ["#ff0000", "large", "hide", "", "bottom-left", -3, 5, "#4f46e5"]);
  const styled = (await agent.get(`/org/projects/${p.id}/settings`)).text;
  assert.match(styled, /name="follow" value="unreadRingColor" checked/);
  assert.doesNotMatch(styled, /name="follow" value="unreadColor" checked/);
  assert.match(styled, /<option value="bottom-left" selected>Bottom left<\/option>/);
  assert.equal((await save({ "theme.unreadOffsetX": "25" })).status, 400);
  assert.equal((await save({ "theme.unreadCorner": "middle" })).status, 400);
});

test("setup: needs the one-time token and is closed once an admin exists", async () => {
  const t = testApp();
  const token = t.setup.token!;
  assert.ok(token);
  const agent = request.agent(t.app);
  const csrf = csrfFrom((await agent.get("/org/setup")).text);
  const wrong = await agent.post("/org/setup").type("form").set("Origin", ORIGIN).send({ _csrf: csrf, token: "nope", email: "a@example.com", password: PASSWORD });
  assert.equal(wrong.status, 400);
  const ok = await agent.post("/org/setup").type("form").set("Origin", ORIGIN).send({ _csrf: csrf, token, email: "a@example.com", password: PASSWORD });
  assert.equal(ok.status, 303);
  assert.equal(t.setup.token, null);
  const again = await request(t.app).get("/org/setup");
  assert.equal(again.headers.location, "/org/login");
});

test("preview feed is session-only and never records views", async () => {
  const t = testApp();
  const { agent } = await loggedIn(t);
  const p = makeProject(t);
  makeEntry(t, p.id);
  const res = await agent.get(`/org/api/preview/${p.id}/feed`);
  assert.equal(res.status, 200);
  assert.equal(res.body.entries.length, 1);
  assert.equal(t.repos.entries.projectStats(p.id).views, 0);
});

test("logout destroys the session server-side", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  await agent.post("/org/logout").type("form").set("Origin", ORIGIN).send({ _csrf: csrf });
  const res = await agent.get("/org/projects").set("Accept", "text/html");
  assert.equal(res.status, 303);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()!.n, 0);
});

test("regression: first sign-in from a fresh browser, and again after logout, passes CSRF", async () => {
  const t = testApp();
  t.repos.admins.create("a@example.com", await hashPassword(PASSWORD));
  const agent = request.agent(t.app);
  const signIn = async () => {
    const page = await agent.get("/org/login");
    // The page must hand out exactly one token, used by both the form and <meta>.
    assert.equal(formCsrfFrom(page.text), csrfFrom(page.text));
    const setCookies = ((page.headers["set-cookie"] as unknown as string[]) ?? []).filter((c) => c.startsWith("cla_csrf_1="));
    assert.ok(setCookies.length <= 1, `expected at most one CSRF cookie, got ${setCookies.length}`);
    return agent.post("/org/login").type("form").set("Origin", ORIGIN)
      .send({ email: "a@example.com", password: PASSWORD, _csrf: formCsrfFrom(page.text) });
  };
  assert.equal((await signIn()).status, 303);
  const csrf = csrfFrom((await agent.get("/org/projects")).text);
  await agent.post("/org/logout").type("form").set("Origin", ORIGIN).send({ _csrf: csrf });
  assert.equal((await signIn()).status, 303);
});

test("regression: first-run setup works on the first try from a fresh browser", async () => {
  const t = testApp();
  const agent = request.agent(t.app);
  const page = await agent.get("/org/setup");
  const res = await agent.post("/org/setup").type("form").set("Origin", ORIGIN)
    .send({ _csrf: formCsrfFrom(page.text), token: t.setup.token!, email: "a@example.com", password: PASSWORD });
  assert.equal(res.status, 303);
});

test("the dashboard shows its own changelog in a What's new button, by project slug", async () => {
  const t = testApp({ DASHBOARD_CHANGELOG: "changelog-alert" });
  const { agent } = await loggedIn(t);
  // No such project yet: no button, no script.
  assert.doesNotMatch((await agent.get("/org/projects")).text, /whats-new|data-project=/);

  const id = t.repos.projects.create("Changelog Alert", "changelog-alert");
  const p = t.repos.projects.byId(id)!;
  makeEntry(t, id, { title: "Dashboard dogfood" });
  const page = (await agent.get("/org/projects")).text;
  const admin = t.repos.admins.byEmail("admin@example.com")!;
  assert.match(page, /<button type="button" class="link whats-new" id="whats-new">What's new<\/button>/);
  const tag = /<script src="\/widget\.js\?v=[0-9a-f]{12}"[^>]*data-project="([^"]+)"[^>]*data-user-id="([^"]+)" data-user-hash="([a-f0-9]{64})"/.exec(page);
  assert.ok(tag, "the widget is set up from data attributes, so the strict CSP needs no inline script");
  assert.equal(tag[1], p.publicKey);
  assert.equal(tag[2], `admin-${admin.id}`);
  assert.doesNotMatch(page, new RegExp(p.identitySecret), "only the hash reaches the page");
  assert.doesNotMatch(page, /<script>(?!<\/script>)/, "no inline script");

  // The hash is accepted, and the page's own origin may call the feed without being an allowed origin.
  const feed = await request(t.app).post(`/api/v1/widget/${p.publicKey}/feed`).set("Origin", ORIGIN)
    .send({ user: { id: tag[2], hash: tag[3] } });
  assert.equal(feed.status, 200);
  assert.equal(feed.body.entries[0].title, "Dashboard dogfood");

  // Rotating the key needs no config change.
  t.repos.projects.rotatePublicKey(id);
  const rotated = t.repos.projects.byId(id)!.publicKey;
  assert.match((await agent.get("/org/projects")).text, new RegExp(`data-project="${rotated}"`));

  // Signed-out pages never show it.
  assert.doesNotMatch((await request(t.app).get("/org/login")).text, /whats-new/);
});

test("DASHBOARD_CHANGELOG is tenant/project, or a project of the default tenant", async () => {
  const { loadConfig } = await import("../src/config.js");
  for (const bad of ["pk_abc def", "a/b/c", "/x", "acme/"]) {
    assert.throws(() => loadConfig({ DASHBOARD_CHANGELOG: bad } as NodeJS.ProcessEnv), /must be tenant\/project/, bad);
  }
  assert.deepEqual(loadConfig({ DASHBOARD_CHANGELOG: "Changelog-Alert" } as NodeJS.ProcessEnv).dashboardChangelog, { tenant: null, project: "changelog-alert" });
  assert.deepEqual(loadConfig({ DASHBOARD_CHANGELOG: "acme/changelog-alert" } as NodeJS.ProcessEnv).dashboardChangelog, { tenant: "acme", project: "changelog-alert" });
  assert.equal(loadConfig({} as NodeJS.ProcessEnv).dashboardChangelog, null);
});

test("don't show as new: set in the editor, kept on edit, offered as Announce; exported and imported", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  const p = makeProject(t);
  const form = await agent.get(`/org/projects/${p.id}/entries/new`);
  assert.match(form.text, /<input type="checkbox" name="quiet" value="1" >/);
  const save = (url: string, extra: object) => agent.post(url).type("form").set("Origin", ORIGIN)
    .send({ _csrf: formCsrfFrom(form.text), title: "Faster search", summary: "", body_md: "", category: "improvement", action: "publish", ...extra });

  let res = await save(`/org/projects/${p.id}/entries`, { quiet: "1", published_at: "2025-03-01T10:00:00.000Z" });
  assert.equal(res.status, 303);
  const id = Number(/entries\/(\d+)/.exec(res.headers.location!)![1]);
  let e = t.repos.entries.byId(p.id, id)!;
  assert.deepEqual([e.quiet, e.status, e.published_at], [1, "published", Date.parse("2025-03-01T10:00:00.000Z")]);
  const page = (await agent.get(`/org/projects/${p.id}/entries/${id}`)).text;
  assert.match(page, /<input type="checkbox" name="quiet" value="1" checked>/);
  assert.match(page, /Announce now/);
  assert.doesNotMatch(page, />Show again</);

  // Saving without the box clears it (the form always sends the current state).
  res = await save(`/org/projects/${p.id}/entries/${id}`, { published_at: "2025-03-01T10:00:00.000Z" });
  assert.equal(t.repos.entries.byId(p.id, id)!.quiet, 0);
  await save(`/org/projects/${p.id}/entries/${id}`, { quiet: "1", published_at: "2025-03-01T10:00:00.000Z" });

  const file = JSON.parse((await agent.get(`/org/projects/${p.id}/export`)).text);
  assert.equal(file.updates[0].quiet, true);
  const to = makeProject(t);
  res = await agent.post(`/org/projects/${to.id}/import`).set("Origin", ORIGIN).set("X-CSRF-Token", csrf).send({ file, as_drafts: false });
  assert.equal(res.status, 200, res.text);
  e = t.repos.entries.listForAdmin(to.id)[0]!;
  assert.deepEqual([e.quiet, e.status], [1, "published"]);

  // Announcing clears it.
  await agent.post(`/org/projects/${p.id}/entries/${id}/show-again`).type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(page) });
  assert.equal(t.repos.entries.byId(p.id, id)!.quiet, 0);
});

test("show again: a live update's page offers it; it's audited and listed", async () => {
  const t = testApp();
  const { agent } = await loggedIn(t);
  const p = makeProject(t);
  const live = makeEntry(t, p.id, { title: "Live one" });
  const draft = makeEntry(t, p.id, { title: "Draft one", status: "draft" });
  assert.doesNotMatch((await agent.get(`/org/projects/${p.id}/entries/${draft}`)).text, /show-again/);

  const page = await agent.get(`/org/projects/${p.id}/entries/${live}`);
  assert.match(page.text, new RegExp(`action="/org/projects/${p.id}/entries/${live}/show-again"`));
  const res = await agent.post(`/org/projects/${p.id}/entries/${live}/show-again`).type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(page.text) });
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, `/org/projects/${p.id}/entries/${live}?ok=shown-again`);
  assert.ok(t.repos.entries.byId(p.id, live)!.shown_again_at);
  assert.match((await agent.get(`/org/projects/${p.id}`)).text, /shown again/);
  const event = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'entry.shown_again'").get() as { detail: string };
  assert.equal(JSON.parse(event.detail).title, "Live one");

  // A draft can't be shown again, and the request needs the CSRF token.
  await agent.post(`/org/projects/${p.id}/entries/${draft}/show-again`).type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(page.text) });
  assert.equal(t.repos.entries.byId(p.id, draft)!.shown_again_at, null);
  assert.equal((await agent.post(`/org/projects/${p.id}/entries/${live}/show-again`).type("form").set("Origin", ORIGIN).send({})).status, 403);
});

test("bulk actions: publish, set to draft, show again and delete the ticked updates", async () => {
  const t = testApp();
  const { agent } = await loggedIn(t);
  const p = makeProject(t);
  const other = makeProject(t);
  const live = makeEntry(t, p.id, { title: "Live one" });
  const draft = makeEntry(t, p.id, { title: "Draft one", status: "draft", published_at: null });
  const later = Date.now() + 86_400_000;
  const scheduled = makeEntry(t, p.id, { title: "Draft for later", status: "draft", published_at: later });
  const elsewhere = makeEntry(t, other.id, { title: "Other project", status: "draft", published_at: null });
  const page = await agent.get(`/org/projects/${p.id}`);
  assert.match(page.text, new RegExp(`action="/org/projects/${p.id}/entries/bulk"`));
  assert.match(page.text, new RegExp(`name="ids" value="${live}"`));
  const csrf = formCsrfFrom(page.text);
  const bulk = (action: string, ids: string | string[]) =>
    agent.post(`/org/projects/${p.id}/entries/bulk`).type("form").set("Origin", ORIGIN).send({ _csrf: csrf, action, ids });
  const get = (id: number) => t.repos.entries.byId(p.id, id)!;

  // Repeated fields; the live one is skipped, the other project's id is ignored.
  let res = await bulk("publish", [String(live), String(draft), String(scheduled), String(elsewhere)]);
  assert.equal(res.headers.location, `/org/projects/${p.id}?ok=bulk-publish&n=2&skip=2`);
  assert.equal(get(draft).status, "published");
  assert.ok(get(draft).published_at! <= Date.now());
  assert.equal(get(scheduled).published_at, later, "a dated draft is scheduled for its date");
  assert.equal(t.repos.entries.byId(other.id, elsewhere)!.status, "draft");
  assert.match((await agent.get(res.headers.location!)).text, /2 updates published\. 2 skipped: already published or scheduled\./);

  // Joined with commas, as the dashboard script sends them; only live ones are shown again.
  res = await bulk("show-again", `${live},${draft},${scheduled}`);
  assert.equal(res.headers.location, `/org/projects/${p.id}?ok=bulk-show-again&n=2&skip=1`);
  assert.ok(get(live).shown_again_at && get(draft).shown_again_at);
  assert.equal(get(scheduled).shown_again_at, null);
  const shown = t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'entry.shown_again'").get() as { n: number };
  assert.equal(shown.n, 2);

  // Don't show as new: any status; ones already quiet are skipped.
  res = await bulk("quiet", `${live},${scheduled}`);
  assert.equal(res.headers.location, `/org/projects/${p.id}?ok=bulk-quiet&n=2&skip=0`);
  assert.deepEqual([get(live).quiet, get(scheduled).quiet, get(draft).quiet], [1, 1, 0]);
  res = await bulk("quiet", `${live},${draft}`);
  assert.equal(res.headers.location, `/org/projects/${p.id}?ok=bulk-quiet&n=1&skip=1`);
  assert.match((await agent.get(res.headers.location!)).text, /1 update won(?:'|&#39;|&#x27;)t show as new\. 1 skipped: already not shown as new\./);
  assert.match((await agent.get(`/org/projects/${p.id}`)).text, /not shown as new/);

  res = await bulk("draft", `${live},${scheduled}`);
  assert.equal(res.headers.location, `/org/projects/${p.id}?ok=bulk-draft&n=2&skip=0`);
  assert.equal(get(live).status, "draft");
  assert.equal(get(scheduled).published_at, later, "the date is kept");

  res = await bulk("delete", `${live},${draft},${elsewhere}`);
  assert.equal(res.headers.location, `/org/projects/${p.id}?ok=bulk-delete&n=2&skip=1`);
  assert.equal(t.repos.entries.byId(p.id, live), undefined);
  assert.equal(t.repos.entries.byId(p.id, draft), undefined);
  assert.ok(t.repos.entries.byId(other.id, elsewhere), "another project's update is untouched");
  assert.ok(get(scheduled));
});

test("bulk actions: nothing ticked, bad ids, unknown actions and missing CSRF are refused", async () => {
  const t = testApp();
  const { agent } = await loggedIn(t);
  const p = makeProject(t);
  const e = makeEntry(t, p.id);
  const csrf = formCsrfFrom((await agent.get(`/org/projects/${p.id}`)).text);
  const post = (body: Record<string, unknown>) => agent.post(`/org/projects/${p.id}/entries/bulk`).type("form").set("Origin", ORIGIN).send(body);

  for (const ids of [undefined, "", "abc", "0", "-1", "1e3", "1.5"]) {
    const res = await post({ _csrf: csrf, action: "delete", ...(ids === undefined ? {} : { ids }) });
    assert.equal(res.headers.location, `/org/projects/${p.id}?ok=bulk-none`, String(ids));
  }
  assert.match((await agent.get(`/org/projects/${p.id}?ok=bulk-none`)).text, /Select one or more updates first/);
  const many = Array.from({ length: 501 }, (_, i) => i + 1).join(",");
  assert.equal((await post({ _csrf: csrf, action: "delete", ids: many })).headers.location, `/org/projects/${p.id}?ok=bulk-too-many`);
  assert.equal((await post({ _csrf: csrf, action: "archive", ids: String(e) })).status, 400);
  assert.equal((await post({ action: "delete", ids: String(e) })).status, 403);
  assert.ok(t.repos.entries.byId(p.id, e));
  // Counts in the URL are only ever shown as numbers.
  assert.match((await agent.get(`/org/projects/${p.id}?ok=bulk-delete&n=<b>&skip=1`)).text, /0 updates deleted\./);
});

test("export: all updates or the ticked ones, as a JSON download without ids or statistics; audited", async () => {
  const t = testApp();
  const { agent } = await loggedIn(t);
  const p = makeProject(t);
  const a = makeEntry(t, p.id, { title: "First" });
  makeEntry(t, p.id, { title: "Second draft", status: "draft", published_at: null });
  const page = await agent.get(`/org/projects/${p.id}`);
  assert.match(page.text, new RegExp(`href="/org/projects/${p.id}/export"`));
  assert.match(page.text, /value="export"/);

  const all = await agent.get(`/org/projects/${p.id}/export`);
  assert.equal(all.status, 200);
  assert.match(String(all.headers["content-type"]), /application\/json/);
  assert.match(String(all.headers["content-disposition"]), new RegExp(`attachment; filename="${p.slug}-updates-\\d{4}-\\d{2}-\\d{2}\\.json"`));
  const file = JSON.parse(all.text);
  assert.equal(file.format, "changelog-alert/updates");
  assert.equal(file.version, 1);
  assert.equal(file.updates.length, 2);
  assert.deepEqual(Object.keys(file.updates[0]).sort(), ["body_markdown", "category", "published_at", "status", "summary", "title"]);
  assert.equal(file.updates.find((u: { title: string }) => u.title === "Second draft").published_at, null);

  const some = await agent.post(`/org/projects/${p.id}/entries/bulk`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: formCsrfFrom(page.text), action: "export", ids: String(a) });
  assert.match(String(some.headers["content-disposition"]), /attachment/);
  assert.deepEqual(JSON.parse(some.text).updates.map((u: { title: string }) => u.title), ["First"]);
  const events = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'entries.exported' ORDER BY id").all() as { detail: string }[];
  assert.deepEqual(events.map((e) => JSON.parse(e.detail).count), [2, 1]);
});

test("import: an export goes into another project as drafts; duplicates skipped; HTML re-rendered from Markdown", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  const from = makeProject(t);
  const to = makeProject(t);
  makeEntry(t, from.id, { title: "Old news", published_at: Date.parse("2026-01-02T03:04:05Z") });
  const file = JSON.parse((await agent.get(`/org/projects/${from.id}/export`)).text);
  file.updates.push({ title: "Sneaky", body_markdown: "<script>alert(1)</script> **bold**", body_html: "<script>alert(2)</script>", status: "published", published_at: null });
  assert.match((await agent.get(`/org/projects/${to.id}/import`)).text, /From another changelog[\s\S]*From a Changelog Alert export/);
  const send = (body: object) => agent.post(`/org/projects/${to.id}/import`).set("Origin", ORIGIN).set("X-CSRF-Token", csrf).send(body);

  let res = await send({ file, as_drafts: true, skip_duplicates: true });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([res.body.imported, res.body.skipped], [2, 0]);
  assert.equal(res.body.redirect, `/org/projects/${to.id}?ok=imported-drafts&n=2&skip=0`);
  const list = t.repos.entries.listForAdmin(to.id);
  assert.deepEqual(list.map((e) => e.status), ["draft", "draft"]);
  const old = list.find((e) => e.title === "Old news")!;
  assert.equal(old.published_at, Date.parse("2026-01-02T03:04:05Z"), "the date is kept");
  const sneaky = list.find((e) => e.title === "Sneaky")!;
  assert.doesNotMatch(sneaky.body_html, /<script/);
  assert.match(sneaky.body_html, /<strong>bold<\/strong>/);
  assert.match((await agent.get(res.body.redirect)).text, /2 updates imported as drafts\./);

  // Again: both are already there. With duplicates allowed and statuses kept, they come in live.
  res = await send({ file, as_drafts: true, skip_duplicates: true });
  assert.deepEqual([res.body.imported, res.body.skipped], [0, 2]);
  res = await send({ file, as_drafts: false, skip_duplicates: false });
  assert.deepEqual([res.body.imported, res.body.skipped], [2, 0]);
  const live = t.repos.entries.listForAdmin(to.id).filter((e) => e.status === "published");
  assert.equal(live.length, 2);
  assert.ok(live.every((e) => e.published_at! <= Date.now()), "a published update without a date goes live now");
  const event = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'entries.imported' ORDER BY id DESC").get() as { detail: string };
  assert.deepEqual(JSON.parse(event.detail), { project: to.id, count: 2, skipped: 0, as_drafts: false });
});

test("import: a bad file stores nothing; files over the usual 200 KB limit are taken; CSRF is required", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  const p = makeProject(t);
  const send = (body: object, token = csrf) => agent.post(`/org/projects/${p.id}/import`).set("Origin", ORIGIN).set("X-CSRF-Token", token).send(body);
  const wrap = (updates: unknown[], extra: object = {}) => ({ file: { format: "changelog-alert/updates", version: 1, updates, ...extra } });

  for (const [body, message] of [
    [{ file: { hello: "world" } }, /isn't a Changelog Alert export file/],
    [{ file: { format: "changelog-alert/updates", version: 2, updates: [] } }, /newer version/],
    [wrap([]), /holds no updates/],
    [wrap(Array.from({ length: 1001 }, () => ({ title: "x" }))), /at most 1000 updates/],
  ] as const) {
    const res = await send(body);
    assert.equal(res.status, 400);
    assert.match(res.body.errors[0], message);
  }
  // One bad update among good ones: refused as a whole, each problem named.
  const res = await send(wrap([{ title: "Fine" }, { title: "x".repeat(141) }, { title: "Bad date", published_at: "yesterday" }, { title: "Bad cat", category: "evil" }]));
  assert.equal(res.status, 400);
  assert.equal(res.body.errors.length, 3);
  assert.match(res.body.errors[0], /^Update 2 \("x+"\): Title must be 140 characters or fewer\.$/);
  assert.match(res.body.errors[1], /^Update 3 \("Bad date"\): published_at is not valid/);
  assert.equal(t.repos.entries.listForAdmin(p.id).length, 0);

  const big = await send(wrap(Array.from({ length: 30 }, (_, i) => ({ title: `Long ${i}`, body_markdown: "word ".repeat(9000) }))));
  assert.equal(big.status, 200, big.text);
  assert.equal(big.body.imported, 30);
  assert.equal((await send(wrap([{ title: "x" }]), "wrong")).status, 403);
});

test("the landing page shows our own changelog to anonymous visitors", async () => {
  const t = testApp({ DASHBOARD_CHANGELOG: "changelog-alert" });
  // No such project yet: a static page with no script, and a CSP to match.
  let home = await request(t.app).get("/");
  assert.doesNotMatch(home.text, /<script|id="whats-new"/);
  assert.doesNotMatch(String(home.headers["content-security-policy"]), /script-src/);

  const id = t.repos.projects.create("Changelog Alert", "changelog-alert");
  makeEntry(t, id, { title: "Landing dogfood" });
  const p = t.repos.projects.byId(id)!;
  home = await request(t.app).get("/");
  assert.equal(home.status, 200);
  assert.equal(home.headers["set-cookie"], undefined);
  assert.match(home.text, /<button type="button" class="whats-new" id="whats-new">What's new<\/button>/);
  const tag = /<script src="\/widget\.js\?v=[0-9a-f]{12}" data-project="([^"]+)" data-variant="badge" data-target="#whats-new" defer><\/script>/.exec(home.text);
  assert.ok(tag);
  assert.equal(tag[1], p.publicKey);
  assert.doesNotMatch(home.text, /data-user-|<script>/, "anonymous: no user, no inline script");
  assert.doesNotMatch(home.text, /\/changelog\/changelog-alert/, "no public page link while it's off");
  const csp = String(home.headers["content-security-policy"]);
  assert.match(csp, /script-src 'self'; connect-src 'self'/);
  assert.doesNotMatch(csp, /unsafe/);

  // Anonymous visitors on our own origin get the feed.
  const feed = await request(t.app).post(`/api/v1/widget/${p.publicKey}/feed`).set("Origin", ORIGIN).send({ anonymousId: "anonANONanonANON1234" });
  assert.equal(feed.status, 200);
  assert.equal(feed.body.entries[0].title, "Landing dogfood");

  // With its public page on, the header links to it.
  t.repos.projects.update(id, { ...p, publicPage: true });
  home = await request(t.app).get("/");
  assert.match(home.text, new RegExp(`<a class="changelog-link" href="${ORIGIN}/org/changelog/changelog-alert">Changelog</a>`));
});

test("allowed origins: a missing scheme is filled in; anything else unclear is refused", () => {
  const { origins, errors } = parseOrigins(["app.example.com", "*.example.com", "APP.example.com:8443/", "localhost:3000", "127.0.0.1", "http://plain.example.com"]);
  assert.deepEqual(origins, ["https://app.example.com", "https://*.example.com", "https://app.example.com:8443", "http://localhost:3000", "http://127.0.0.1", "http://plain.example.com"]);
  assert.deepEqual(errors, []);
  for (const bad of ["app", "app.example.com/login", "https://app.example.com/login", "javascript:alert(1)", "user@example.com", "*", "https://*", "app.example.com:port"]) {
    assert.deepEqual(parseOrigins([bad]).origins, [], bad);
    assert.match(parseOrigins([bad]).errors[0]!, /not a valid origin/, bad);
  }
});
