import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { renderMarkdown } from "../src/content/markdown.js";
import { validateCustomCss, ThemeSchema } from "../src/content/style.js";
import { html, trustedHtml } from "../src/views/html.js";
import { onColor, themeCss } from "../widget/src/styles.js";

const XSS = [
  "<script>alert(1)</script>",
  "<img src=x onerror=alert(1)>",
  "[click](javascript:alert(1))",
  "[click](JaVaScRiPt:alert(1))",
  "[click](  javascript:alert(1))",
  "[click](vbscript:msgbox(1))",
  "[click](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
  "![x](javascript:alert(1))",
  '<a href="javascript:alert(1)">x</a>',
  "<svg onload=alert(1)>",
  "<iframe src=https://evil.example></iframe>",
  '[x](https://ok.example "title\\" onmouseover=\\"alert(1)")',
  "<style>body{display:none}</style>",
  "<<script>script>alert(1)<</script>/script>",
];

test("markdown: raw HTML and dangerous URLs never survive (checked with a real DOM parser)", () => {
  const ALLOWED = new Set(["P", "A", "STRONG", "EM", "CODE", "PRE", "BR"]);
  for (const src of XSS) {
    const out = renderMarkdown(src);
    const body = new JSDOM(`<body>${out}`).window.document.body;
    for (const el of body.querySelectorAll("*")) {
      assert.ok(ALLOWED.has(el.tagName), `unexpected <${el.tagName}> from ${src} -> ${out}`);
      for (const attr of el.attributes) {
        assert.ok(!/^on/i.test(attr.name), `event handler ${attr.name} from ${src}`);
        if (attr.name === "href" || attr.name === "src") assert.match(attr.value, /^(https?:|mailto:)/i, `unsafe URL from ${src}`);
      }
    }
  }
});

test("markdown: normal content renders; links are hardened; headings demoted", () => {
  const out = renderMarkdown("# Big\n\n**bold** [docs](https://example.com/docs)\n\n![shot](https://cdn.example.com/a.png)\n\n- a\n- b");
  assert.match(out, /<h3>Big<\/h3>/);
  assert.match(out, /<strong>bold<\/strong>/);
  assert.match(out, /<a href="https:\/\/example.com\/docs" rel="noopener noreferrer nofollow" target="_blank">docs<\/a>/);
  assert.match(out, /<img src="https:\/\/cdn.example.com\/a.png" alt="shot" \/>/);
  assert.match(out, /<li>a<\/li>/);
});

test("markdown: insecure images and relative links are dropped", () => {
  assert.doesNotMatch(renderMarkdown("![x](http://insecure.example/a.png)"), /<img/);
  assert.doesNotMatch(renderMarkdown("![x](/relative.png)"), /<img/);
  assert.doesNotMatch(renderMarkdown("[x](/admin/delete)"), /href=/);
});

test("css: dangerous constructs are rejected, including escaped and comment-split forms", () => {
  const bad = [
    "@import url(https://evil.example/x.css);",
    ".a { background: url(https://evil.example/track?x) }",
    ".a { background: \\75 rl(https://evil.example) }",
    ".a { background: u\\rl(https://evil.example) }",
    "@im/**/port 'x';",
    ".a { width: expression(alert(1)) }",
    ".a { -moz-binding: url(x) }",
    ".a { behavior: url(x.htc) }",
    "</style><script>alert(1)</script>",
    "@font-face { font-family: x; src: local(x) }",
    ".a { background-image: image-set('x.png' 1x) }",
  ];
  for (const css of bad) assert.equal(validateCustomCss(css).ok, false, css);
});

test("css: ordinary styling is accepted", () => {
  const r = validateCustomCss(".cla-root { --cla-accent: #ff0066; } .cla-panel { box-shadow: none; border: 2px solid var(--cla-accent); }\n@media (max-width: 600px) { .cla-title { font-size: 14px } }");
  assert.equal(r.ok, true);
});

test("theme: values that could inject CSS are rejected", () => {
  assert.equal(ThemeSchema.safeParse({ accentColor: "red;}body{display:none" }).success, false);
  assert.equal(ThemeSchema.safeParse({ fontFamily: "x;}:host{background:url(//e)}" }).success, false);
  assert.equal(ThemeSchema.safeParse({ borderRadius: "12px;" }).success, false);
  assert.equal(ThemeSchema.safeParse({}).success, true);
});

test("html templates escape every interpolation unless explicitly trusted", () => {
  const evil = `"><script>alert('x')</script>`;
  const out = html`<input value="${evil}"><p>${evil}</p>${[evil]}`.value;
  assert.doesNotMatch(out, /<script>/);
  assert.match(out, /&quot;&gt;&lt;script&gt;alert\(&#39;x&#39;\)/);
  assert.equal(html`${trustedHtml("<b>ok</b>")}`.value, "<b>ok</b>");
});

test("category pills: theme values are validated, older themes get defaults, the widget re-checks them", () => {
  const old = ThemeSchema.parse({ accentColor: "#ff0066" });
  assert.equal(old.catNewColor, "");
  assert.equal(old.catFixColor, "#059669");
  assert.equal(old.categoryStyle, "soft");
  assert.equal(old.categoryShape, "round");
  assert.equal(old.categoryCase, "upper");
  assert.equal(old.unreadStyle, "count");
  assert.deepEqual([old.unreadColor, old.unreadSize, old.unreadRing, old.unreadRingColor, old.unreadCorner, old.unreadOffsetX, old.unreadOffsetY],
    ["", "medium", "show", "", "top-right", 0, 0]);
  assert.equal(themeCss(old).includes(".cla-dot"), false, "defaults add nothing to the base stylesheet");
  const unread = themeCss({ ...old, unreadColor: "#fde047", unreadSize: "large", unreadRingColor: "#123456" } as never);
  assert.match(unread, /\.cla-dot,\.cla-count\{background:#fde047;color:#111827;\}/);
  assert.match(unread, /\.cla-dot\.cla-only-dot\{min-width:16px;width:16px;height:16px;padding:0;\}/);
  assert.match(unread, /\.cla-dot\{box-shadow:0 0 0 2px #123456;\}/);
  assert.match(themeCss({ ...old, unreadRing: "hide", unreadRingColor: "#123456" } as never), /\.cla-dot\{box-shadow:none;\}/);
  const hostileUnread = themeCss({ ...old, unreadColor: "red;}*{x:y", unreadSize: "__proto__", unreadRingColor: "1px;}" } as never);
  assert.equal(hostileUnread.includes(".cla-dot"), false, hostileUnread);
  assert.equal(ThemeSchema.parse({ unreadStyle: "dot" }).unreadStyle, "dot");
  for (const bad of [{ unreadStyle: "number" }, { unreadColor: "red" }, { unreadSize: "huge" }, { unreadRing: "yes" }, { unreadRingColor: "#12" }, { unreadCorner: "center" }, { unreadOffsetX: 30 }, { unreadOffsetY: 1.5 }, { catFixColor: "red;}x{y:z" }, { catNewColor: "accent" }, { categoryStyle: "evil" }, { categoryShape: "x" }, { categoryCase: "lower" }]) {
    assert.equal(ThemeSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }

  // Defaults: New follows the accent; the soft style adds no rule of its own.
  const css = themeCss(old as never);
  assert.match(css, /--cla-cat-new:#ff0066;--cla-cat-new-on:#ffffff;/);
  assert.match(css, /--cla-cat-fix:#059669;/);
  assert.doesNotMatch(css, /\.cla-cat\{/);

  const custom = themeCss({ ...old, catNewColor: "#fde047", categoryStyle: "solid", categoryShape: "square", categoryCase: "as-written" } as never);
  assert.match(custom, /--cla-cat-new:#fde047;--cla-cat-new-on:#111827;/, "dark text on a light colour");
  assert.match(custom, /\.cla-cat\{background:var\(--cla-cat\);color:var\(--cla-cat-on\);border-radius:0;text-transform:none;letter-spacing:0;\}/);
  assert.match(themeCss({ ...old, categoryStyle: "text" } as never), /\.cla-banner \.cla-cat\{background:none;\}/);

  // Values that bypassed the server's checks never reach the stylesheet.
  const hostile = themeCss({ ...old, catFixColor: "red;}*{x:y", categoryStyle: "__proto__", categoryShape: "constructor", categoryCase: "x" } as never);
  assert.doesNotMatch(hostile, /red|x:y|undefined|function/);
  assert.match(hostile, /--cla-cat-fix:#059669;/);
  assert.equal(onColor("#ffffff"), "#111827");
  assert.equal(onColor("#4f46e5"), "#ffffff");
  assert.deepEqual(["#059669", "#0284c7", "#d97706"].map(onColor), ["#ffffff", "#ffffff", "#ffffff"], "the default colours take white");
});
