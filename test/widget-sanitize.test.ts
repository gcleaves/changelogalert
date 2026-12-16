import { test, before } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

let sanitizeToFragment: (html: string) => DocumentFragment;
let dom: JSDOM;

before(async () => {
  dom = new JSDOM("<!DOCTYPE html><body></body>");
  const g = globalThis as Record<string, unknown>;
  g.document = dom.window.document;
  g.Node = dom.window.Node;
  g.DOMParser = dom.window.DOMParser;
  ({ sanitizeToFragment } = await import("../widget/src/sanitize.js"));
});

function render(htmlIn: string): string {
  const div = dom.window.document.createElement("div");
  div.appendChild(sanitizeToFragment(htmlIn));
  return div.innerHTML;
}

test("client sanitizer strips scripts, handlers, and unsafe URLs even if the server failed", () => {
  const cases: [string, RegExp][] = [
    ["<script>alert(1)</script><p>ok</p>", /^<p>ok<\/p>$/],
    ['<img src="https://x/a.png" onerror="alert(1)">', /^<img src="https:\/\/x\/a.png" loading="lazy" referrerpolicy="no-referrer">$/],
    ['<a href="javascript:alert(1)">x</a>', /^<a target="_blank" rel="noopener noreferrer nofollow">x<\/a>$/],
    ['<a href=" JAVASCRIPT:alert(1)">x</a>', /^<a target="_blank" rel="noopener noreferrer nofollow">x<\/a>$/],
    ['<img src="http://insecure/a.png">', /^$/],
    ['<img src="data:image/svg+xml,<svg onload=alert(1)>">', /^$/],
    ["<svg><script>alert(1)</script></svg>after", /^after$/],
    ['<p style="background:url(//evil)" class="x" id="y">t</p>', /^<p>t<\/p>$/],
    ["<div><span>unwrapped</span></div>", /^unwrapped$/],
    ['<form action="https://evil"><input name=a></form>', /^$/],
    ["<template><img src=x onerror=alert(1)></template>", /^$/],
    ["<noscript><p title=\"</noscript><img src=x onerror=alert(1)>\"></p></noscript>", /^$/],
    ['<a href="https://ok.example/">ok</a>', /^<a href="https:\/\/ok.example\/" target="_blank" rel="noopener noreferrer nofollow">ok<\/a>$/],
  ];
  for (const [input, expected] of cases) assert.match(render(input), expected, input);
});

test("client sanitizer keeps text as text", () => {
  assert.equal(render("&lt;script&gt;alert(1)&lt;/script&gt;"), "&lt;script&gt;alert(1)&lt;/script&gt;");
});
