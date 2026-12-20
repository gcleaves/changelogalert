import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { loggedIn, makeEntry, makeProject, ORIGIN, testApp } from "./helpers.js";

test("seo: robots.txt names the sitemap; the sitemap lists the landing page, extensions' pages and the primary tenant's public changelogs only", async () => {
  const t = testApp({}, { extensions: { sitemap: () => [{ path: "/pricing", lastmod: Date.UTC(2026, 11, 1) }, { path: "//evil.example/x" }] } });
  const robots = await request(t.app).get("/robots.txt");
  assert.equal(robots.status, 200);
  assert.match(robots.text, /^User-agent: \*$/m);
  assert.match(robots.text, new RegExp(`^Sitemap: ${ORIGIN}/sitemap.xml$`, "m"));

  const p = makeProject(t);
  t.repos.projects.update(p.id, { ...t.repos.projects.byId(p.id)!, publicPage: true, languages: ["es"] });
  const live = makeEntry(t, p.id, { title: "Live" });
  makeEntry(t, p.id, { title: "Draft", status: "draft", published_at: null });
  const hidden = makeProject(t);
  makeEntry(t, hidden.id, { title: "Not public" });
  // Another tenant's public page isn't listed.
  const beta = t.reposFor(t.tenants.byId(t.tenants.create("beta", "Beta"))!);
  const bp = beta.projects.create("Beta app", "beta-app");
  beta.projects.update(bp, { ...beta.projects.byId(bp)!, publicPage: true });

  const sm = await request(t.app).get("/sitemap.xml");
  assert.equal(sm.status, 200);
  assert.match(String(sm.headers["content-type"]), /application\/xml/);
  const locs = [...sm.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs, [
    `${ORIGIN}/`, `${ORIGIN}/pricing`,
    `${ORIGIN}/org/changelog/${p.slug}`, `${ORIGIN}/org/changelog/${p.slug}?lang=es`, `${ORIGIN}/org/changelog/${p.slug}/${live}`,
  ]);
  assert.match(sm.text, /<loc>http:\/\/localhost:4000\/pricing<\/loc><lastmod>2026-12-01<\/lastmod>/);
});

test("seo: NOINDEX keeps search engines out of everything", async () => {
  const t = testApp({ NOINDEX: "true" });
  const robots = await request(t.app).get("/robots.txt");
  assert.equal(robots.text, "User-agent: *\nDisallow: /\n");
  for (const path of ["/", "/org/login", "/favicon.ico"]) assert.equal((await request(t.app).get(path)).headers["x-robots-tag"], "noindex", path);
});

test("seo: icons and share image are served; dashboards and sign-in pages say noindex, public pages don't", async () => {
  const t = testApp();
  for (const [path, type] of [["/favicon.ico", /image\/x-icon/], ["/favicon.svg", /image\/svg\+xml/], ["/apple-touch-icon.png", /image\/png/], ["/og-image.png", /image\/png/]] as const) {
    const r = await request(t.app).get(path);
    assert.equal(r.status, 200, path);
    assert.match(String(r.headers["content-type"]), type, path);
  }
  const landing = await request(t.app).get("/");
  assert.equal(landing.headers["x-robots-tag"], undefined);
  assert.match(landing.text, /<link rel="icon" href="\/favicon.svg\?v=[0-9a-f]{12}"/);
  assert.match(landing.text, /url\("\/favicon.svg\?v=[0-9a-f]{12}"\)/);
  assert.match(landing.text, new RegExp(`<meta property="og:image" content="${ORIGIN}/og-image.png\\?v=[0-9a-f]{12}">`));
  assert.match(String(landing.headers["content-security-policy"]), /img-src 'self'/);

  assert.equal((await request(t.app).get("/login")).headers["x-robots-tag"], "noindex");
  assert.equal((await request(t.app).get("/org/login")).headers["x-robots-tag"], "noindex");
  const { agent } = await loggedIn(t);
  const dash = await agent.get("/org/projects");
  assert.equal(dash.headers["x-robots-tag"], "noindex");
  assert.match(dash.text, /<link rel="icon" href="\/favicon.ico\?v=[0-9a-f]{12}"/);

  const p = makeProject(t);
  t.repos.projects.update(p.id, { ...t.repos.projects.byId(p.id)!, publicPage: true });
  const id = t.repos.entries.create(p.id, null, {
    title: "Dark mode", summary: "", body_md: "Easier on the eyes & the battery.", body_html: "<p>Easier on the eyes &amp; the battery.</p>",
    category: "new", status: "published", published_at: Date.now() - 2000,
  });
  makeEntry(t, p.id, { title: "Faster search" });
  const page = await request(t.app).get(`/org/changelog/${p.slug}`);
  assert.equal(page.headers["x-robots-tag"], undefined);
  assert.match(page.text, /<meta name="description" content="What&#39;s new: [^"]+\. (Faster search · Dark mode|Dark mode · Faster search)">/);
  const one = await request(t.app).get(`/org/changelog/${p.slug}/${id}`);
  assert.match(one.text, /<meta name="description" content="Easier on the eyes &amp; the battery.">/);
});
