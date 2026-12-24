// The Embed tab's prompt for coding assistants (src/views/assistantPrompt.ts).
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { WIDGET_GUIDES } from "../src/views/assistantPrompt.js";
import { loggedIn, makeProject, ORIGIN, testApp } from "./helpers.js";

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
/** What the Copy button copies: the element's text. */
const promptIn = (page: string) => {
  const m = /<button[^>]*data-copy="#code-assistant"[\s\S]*?<code id="code-assistant">([\s\S]*?)<\/code>/.exec(page);
  assert.ok(m, "the page has the prompt and its button");
  assert.doesNotMatch(m[1]!, /<script/, "the snippet in it is escaped");
  return unescape(m[1]!);
};

test("assistant prompt: a project's has its key, snippet, origins and guides, and no secret on the page", async () => {
  const t = testApp();
  const p = makeProject(t, ["https://app.example.com", "http://localhost:3000"]);
  const { agent } = await loggedIn(t);
  const page = (await agent.get(`/org/projects/${p.id}/embed`)).text;
  const prompt = promptIn(page);
  assert.ok(prompt.includes(`<script src="${ORIGIN}/widget.js" data-project="${p.publicKey}" data-variant="launcher" defer></script>`));
  assert.match(prompt, /Origins allowed to load it: https:\/\/app\.example\.com, http:\/\/localhost:3000\n/);
  assert.match(prompt, /Identity verification: optional/);
  assert.match(prompt, /the project's Settings & style tab/);
  for (const g of WIDGET_GUIDES) assert.ok(prompt.includes(g.url));
  assert.ok(!page.includes(p.identitySecret), "the identity secret is nowhere on the page");
});

test("assistant prompt: says when no origin is allowed yet and when identity verification is required", async () => {
  const t = testApp();
  const p = makeProject(t, [], true);
  const { agent } = await loggedIn(t);
  const prompt = promptIn((await agent.get(`/org/projects/${p.id}/embed`)).text);
  assert.match(prompt, /Origins allowed to load it: none yet\n/);
  assert.match(prompt, /Identity verification: required/);
});

test("assistant prompt: a collection's names the collection's key and where its secret is, not the secret", async () => {
  const t = testApp();
  const p = makeProject(t);
  const { agent, csrf } = await loggedIn(t);
  const res = await agent.post("/org/collections").type("form").set("Origin", ORIGIN).send({ _csrf: csrf, name: "Suite", slug: "suite", projectIds: String(p.id) });
  assert.equal(res.status, 303);
  const c = t.repos.collections.list()[0]!;
  const prompt = promptIn((await agent.get(`/org/collections/${c.id}`)).text);
  assert.ok(prompt.includes(`data-project="${c.publicKey}"`));
  assert.match(prompt, /under Keys on the collection's page/);
  assert.ok(!prompt.includes(c.identitySecret));
});

test("assistant prompt: an extension can name its own guides", async () => {
  const t = testApp({}, { extensions: { dashboard: { widgetGuides: [{ label: "Widget", url: "https://docs.example/widget.md" }] } } });
  const p = makeProject(t);
  const { agent } = await loggedIn(t);
  const prompt = promptIn((await agent.get(`/org/projects/${p.id}/embed`)).text);
  assert.match(prompt, /- Widget: https:\/\/docs\.example\/widget\.md\n/);
  assert.doesNotMatch(prompt, /githubusercontent/);
});

test("assistant prompt: the guides it names by default are files in this repository, with what it sends people there for", () => {
  const read = WIDGET_GUIDES.map((g) => {
    const file = new URL(`../${g.url.split("/main/")[1]}`, import.meta.url);
    assert.ok(existsSync(file), g.url);
    return readFileSync(file, "utf8");
  }).join("\n");
  for (const heading of ["## Embedding", "### Your CSP", "### Identity verification"]) assert.ok(read.includes(heading), heading);
});
