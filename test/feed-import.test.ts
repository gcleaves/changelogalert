// Importing another changelog's RSS or Atom feed (content/feedImport.ts, htmlToMarkdown.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { categoryOf, FeedError, feedUrl, fetchFeed, parseFeed } from "../src/content/feedImport.js";
import { htmlToMarkdown } from "../src/content/htmlToMarkdown.js";
import { renderMarkdown } from "../src/content/markdown.js";
import { createGuardedFetch } from "../src/security/guardedFetch.js";
import { loggedIn, makeProject, ORIGIN, testApp } from "./helpers.js";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const rss = (items: string, head = "") => `<?xml version="1.0" encoding="UTF-8"?>${head}
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Acme</title><link>https://headway.example/acme</link>${items}</channel></rss>`;
const item = (title: string, html: string, more = "") => `<item><title>${title}</title><description>${esc(html)}</description>${more}</item>`;
const FEED = rss(
  item("Dark mode ", `<span class="beforeCategories">&nbsp;</span><h3 class='category category_1'>New</h3>&nbsp;<p>Switch <strong>themes</strong>, <a href="/docs">read more</a>.</p>`,
    "<pubDate>Wed, 14 Jun 2023 09:00:00 -0000</pubDate><link>https://headway.example/acme/dark-mode-1</link><guid>1</guid><category>New</category>")
  + item("Fixed Q&amp;amp;A", "<ul><li><p>One</p></li><li>Two<ul><li>Deep</li></ul></li></ul>",
    "<pubDate>Tue, 13 Jun 2023 09:00:00 -0000</pubDate><link>https://headway.example/acme/fixed-2</link><category>Fix</category>"));

/** A fetch that answers from a table; what isn't there fails as an unreachable host would. */
function site(pages: Record<string, { status?: number; type?: string; location?: string; body?: string | Uint8Array<ArrayBuffer> }>) {
  const calls: string[] = [];
  const f = (async (url: string | URL) => {
    calls.push(String(url));
    const p = pages[String(url)];
    if (!p) throw new Error("connect ECONNREFUSED 10.0.0.7:443");
    return new Response(p.body ?? "", { status: p.status ?? 200, headers: { "content-type": p.type ?? "text/html", ...(p.location ? { location: p.location } : {}) } });
  }) as typeof fetch;
  return { f, calls };
}

test("feed import: a changelog's page address finds its feed; posts become drafts, once", async () => {
  const { f, calls } = site({
    "https://headway.example/acme": { body: `<html><head><link rel="stylesheet" href="/x.css"><link rel="alternate" type="application/rss+xml" title="Acme" href="/acme/rss"></head></html>` },
    "https://headway.example/acme/rss": { type: "application/rss+xml", body: FEED },
  });
  const t = testApp({}, { feedFetch: f });
  const { agent, csrf } = await loggedIn(t);
  const p = makeProject(t);
  const post = (body: object, origin = ORIGIN) => agent.post(`/org/projects/${p.id}/import/feed`).type("form").set("Origin", origin).send({ _csrf: csrf, ...body });

  const form = await agent.get(`/org/projects/${p.id}/import`);
  assert.match(form.text, /name="quiet" value="1" checked/);
  const res = await post({ url: "headway.example/acme", quiet: "1" });
  assert.equal(res.status, 303);
  assert.deepEqual(calls, ["https://headway.example/acme", "https://headway.example/acme/rss"]);
  const page = await agent.get(res.headers.location!);
  assert.match(page.text, /2 updates imported as drafts\. Look them over, then tick them and choose Publish\./);

  const entries = t.repos.entries.listForAdmin(p.id);
  const dark = entries.find((e) => e.title === "Dark mode")!;
  assert.deepEqual([dark.status, dark.quiet, dark.category, dark.published_at, dark.external_ref],
    ["draft", 1, "new", Date.UTC(2023, 5, 14, 9), "https://headway.example/acme/dark-mode-1"]);
  assert.equal(dark.body_md, "Switch **themes**, [read more](https://headway.example/docs).");
  assert.match(dark.body_html, /<strong>themes<\/strong>/);
  const fixed = entries.find((e) => e.title === "Fixed Q&A")!;
  assert.deepEqual([fixed.category, fixed.body_md], ["fix", "- One\n- Two\n  - Deep"]);
  assert.equal(t.repos.feed.feed(p.id, null, 10).length, 0, "nothing goes live");

  // Again, after one was renamed here: both are skipped.
  t.repos.entries.update(p.id, dark.id, { ...dark, title: "Renamed", quiet: true, pinned: false, audience: undefined });
  const again = await post({ url: "https://headway.example/acme/rss" });
  assert.match((await agent.get(again.headers.location!)).text, /0 updates imported as drafts\. 2 skipped: already in this project\.<\/div>/);
  assert.equal(t.repos.entries.listForAdmin(p.id).length, 2);

  const audit = t.repos.audit.list(10).filter((a) => a.action === "entries.imported");
  assert.equal(audit.length, 2);
  assert.match(JSON.stringify(audit), /headway\.example/);
  assert.equal((await post({ url: "headway.example/acme" }, "https://evil.example")).status, 403);
  assert.equal((await agent.post(`/org/projects/${p.id}/import/feed`).type("form").set("Origin", ORIGIN).send({ url: "x.example" })).status, 403);
});

test("feed import: problems show under the address, and don't say what's on the server's network", async () => {
  const { f } = site({
    "https://plain.example/": { body: "<html><body>No feed</body></html>" },
    "https://gone.example/feed": { status: 404 },
    "https://empty.example/feed": { type: "application/rss+xml", body: rss("") },
    "https://loop.example/": { status: 302, location: "https://loop.example/" },
  });
  const t = testApp({}, { feedFetch: f });
  const { agent, csrf } = await loggedIn(t);
  const p = makeProject(t);
  const post = (url: string) => agent.post(`/org/projects/${p.id}/import/feed`).type("form").set("Origin", ORIGIN).send({ _csrf: csrf, url });
  for (const [url, message] of [
    ["", /Enter the address/], ["not a url", /Enter the address/], ["ftp://x.example/", /Enter the address/], ["https://user:pw@x.example/", /Enter the address/],
    ["https://plain.example/", /no RSS or Atom feed at that address/], ["https://gone.example/feed", /an error \(404\)/], ["https://empty.example/feed", /holds no posts/],
    ["https://loop.example/", /too many times/], ["https://down.example/", /couldn&#39;t be read/],
  ] as const) {
    const res = await post(url);
    assert.equal(res.status, 400, url);
    const error = /id="feed-url-error"><span>(.*?)<\/span>/.exec(res.text)?.[1] ?? "";
    assert.match(error, message, url);
    assert.doesNotMatch(res.text, /ECONNREFUSED|10\.0\.0\.7/);
  }
  assert.match((await post("https://gone.example/feed")).text, /value="https:\/\/gone\.example\/feed"/);
  for (let i = 0; i < 20; i++) await post("https://gone.example/feed");
  assert.equal((await post("https://gone.example/feed")).status, 429);
});

test("feed import: private addresses are refused, also when reached by a redirect or a page's link", async () => {
  const guarded = createGuardedFetch();
  const inside = ["https://127.0.0.1/feed", "https://169.254.169.254/latest", "https://[::1]/feed", "https://10.0.0.1/rss"];
  for (const target of inside) {
    await assert.rejects(fetchFeed(target, guarded), FeedError, target);
    for (const first of [{ status: 302, location: target }, { body: `<link rel="alternate" type="application/atom+xml" href="${target}">` }]) {
      const { f } = site({ "https://out.example/": first });
      const reached: string[] = [];
      const both = ((url: string, init?: RequestInit) => (reached.push(url), url === "https://out.example/" ? f(url) : guarded(url, init))) as typeof fetch;
      await assert.rejects(fetchFeed("https://out.example/", both), (e: Error) => e instanceof FeedError && /can't be read|couldn't be read|doesn't name one/.test(e.message));
      assert.ok(reached.length <= 2);
    }
  }
  // http is never fetched: the address is tried over https.
  const { f, calls } = site({ "https://a.example/": { status: 301, location: "http://a.example/feed" }, "https://a.example/feed": { body: FEED } });
  assert.equal((await fetchFeed(feedUrl("http://a.example")!, f)).url, "https://a.example/feed");
  assert.deepEqual(calls, ["https://a.example/", "https://a.example/feed"]);
});

test("feed import: hostile feeds give harmless text, quickly", () => {
  const url = "https://x.example/feed";
  const xxe = parseFeed(rss(item("A &xxe; &lol;", "<p>Hi</p>"), `<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd"><!ENTITY lol "lollol">]>`), url, { quiet: true });
  assert.doesNotMatch(xxe.updates[0]!.title, /root:|lollol/);

  const bad = parseFeed(rss(item("&lt;img src=x onerror=alert(1)&gt;", `<script>alert(1)</script><p onclick="x()">Text <a href="javascript:alert(1)">link</a> <img src="data:image/svg+xml,x"><img src="http://x.example/i.png" alt="Old"></p>
    <a href="https://x.example/a)](javascript:alert(1)">q</a><p>&lt;b&gt;typed&lt;/b&gt; ](javascript:alert(2)) \`x\`</p><iframe src="https://video.example/1"></iframe>`)), url, { quiet: true }).updates[0]!;
  const html = renderMarkdown(bad.body_md);
  assert.doesNotMatch(html, /<script|onclick|onerror|href="javascript|<b>|<iframe|data:image/i);
  assert.match(html, /&lt;b&gt;typed&lt;\/b&gt;/);
  assert.match(html, /<a href="http:\/\/x\.example\/i\.png"[^>]*>Old<\/a>/);
  assert.match(html, /<a href="https:\/\/video\.example\/1"[^>]*>Video<\/a>/);

  // XML nested as deep, outside any post.
  let start = performance.now();
  assert.throws(() => parseFeed(`<rss>${"<a>".repeat(1_500_000)}`, url, { quiet: true }), FeedError);
  assert.ok(performance.now() - start < 5000);

  const size = 4_500_000;
  const fill = (s: string) => s.repeat(Math.ceil(size / s.length));
  for (const [name, body] of Object.entries({
    nested: fill("<div>"), bold: fill("<b> "), lists: fill("<ul><li>"), spaces: fill(" <i> </i>"), breaks: fill("<br> "), links: fill("<a href=x>"), ticks: fill("<code>`"),
    cells: fill("<tr><td>"), wide: `<table><tr>${fill("<td>x")}`, quotes: fill("<blockquote>a"), brackets: fill("!["), pre: `<pre>${fill("\n ")}`,
  })) {
    start = performance.now();
    const { updates } = (() => { try { return parseFeed(rss(item("Big", `<p>x</p>${body}`)), url, { quiet: true }); } catch (e) { assert.ok(e instanceof FeedError, `${name}: ${e}`); return { updates: [] }; } })();
    for (const u of updates) assert.ok(u.body_md.length <= 50_000, name);
    const ms = performance.now() - start;
    assert.ok(ms < 5000, `${name}: ${ms.toFixed(0)} ms`);
  }
});

test("feed import: Atom, RSS 1.0, summaries, long and untitled posts, charsets", async () => {
  const atom = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title>R</title>
    <entry><id>1</id><title type="html">v2 &amp;lt;beta&amp;gt;</title><link rel="self" href="/api/1"/><link href="/r/1"/><updated>2026-01-03T10:00:00Z</updated><published>2026-01-02T10:00:00Z</published>
      <summary>Short and sweet</summary><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Hello <em>there</em></p></div></content><category term="bugfix" label="Bug fixes"/></entry>
    <entry><id>2</id><title>Plain</title><updated>2026-01-01T10:00:00Z</updated><content>1. not &lt;b&gt; a list</content></entry></feed>`, "https://r.example/feed.atom", { quiet: false }).updates;
  assert.deepEqual(atom.map((u) => [u.title, u.summary, u.body_md, u.category, u.external_ref, u.published_at]), [
    ["v2 <beta>", "Short and sweet", "Hello *there*", "fix", "https://r.example/r/1", Date.UTC(2026, 0, 2, 10)],
    ["Plain", "", "1\\. not \\<b> a list", "new", null, Date.UTC(2026, 0, 1, 10)],
  ]);

  const rdf = parseFeed(`<rdf:RDF xmlns:rdf="x"><channel><title>c</title></channel><item><title>One</title><dc:date>2026-01-02T10:00:00Z</dc:date></item><item></item></rdf:RDF>`, "https://r.example/", { quiet: true });
  assert.deepEqual([rdf.updates.length, rdf.left, rdf.updates[0]!.published_at], [1, 1, Date.UTC(2026, 0, 2, 10)]);

  const word = "lorem ipsum ";
  const long = parseFeed(rss(item("", `<p>${word.repeat(20)}</p>${`<p>${word.repeat(50)}</p>`.repeat(200)}`, "<link>https://r.example/long</link>")
    + `<item><title>${word.repeat(20)}</title><content:encoded><![CDATA[<p>All of it</p>]]></content:encoded><description>In short</description></item>`), "https://r.example/", { quiet: true }).updates;
  assert.match(long[0]!.title, /^lorem ipsum .*…$/);
  assert.ok(long[0]!.body_md.length <= 50_000 && long[0]!.body_md.endsWith("[Read the rest](https://r.example/long)"));
  assert.ok(long[1]!.title.length <= 140);
  assert.deepEqual([long[1]!.summary, long[1]!.body_md], ["In short", "All of it"]);

  const latin = Buffer.from(FEED.replace("UTF-8", "ISO-8859-1").replace("Dark mode", "Café"), "latin1");
  const { f } = site({ "https://l.example/feed": { type: "application/xml", body: new Uint8Array(latin) } });
  assert.match((await fetchFeed("https://l.example/feed", f)).xml, /Café/);
  assert.throws(() => parseFeed("<html></html>", "https://x.example/", { quiet: true }), FeedError);
});

test("feed import: HTML becomes the Markdown that renders the same", () => {
  const md = (html: string) => htmlToMarkdown(html, { base: "https://x.example/post" });
  assert.equal(md("<h1>Big</h1><h4>Small</h4>a<br>b<br><hr>c"), "### Big\n\n#### Small\n\na\\\nb\n\n---\n\nc");
  assert.equal(md("<pre><code>if (a) {\n  b*c\n}</code></pre>"), "```\nif (a) {\n  b*c\n}\n```");
  assert.equal(md("<ol start=3><li>x<p>y</p></li><li>z</li></ol>"), "3. x\n\n   y\n4. z");
  assert.equal(md("<b> bold </b>text <a href='#top'>top</a> <a href='https://x.example/post#h'>h</a>"), "**bold** text top h");
  assert.equal(md("<table><tr><th>A</th><th>B|C</th></tr><tr><td>1</td></tr></table>"), "| A | B\\|C |\n| --- | --- |\n| 1 |  |");
  assert.equal(md("<div><span><p>In</p></span>side</div>"), "In\n\nside");
  // Text that looks like Markdown stays text.
  for (const text of ["# no", "- no", "1. no", "> no", "*no* _no_ `no` ~~no~~", "[no](/x)", "&amp; &lt;", "snake_case_name", "a | b", "+ no", "=== no", "\\* no"]) {
    const html = renderMarkdown(md(`<p>${esc(text)}</p>`)).trim();
    assert.equal(html, `<p>${esc(text)}</p>`, text);
  }
  assert.deepEqual([["Bug fixes"], ["Security", "Improvement"], ["What's new"], ["News"], ["Updated"], [], ["Misc"]].map(categoryOf),
    ["fix", "improvement", "new", "announcement", "improvement", "new", "new"]);
});
