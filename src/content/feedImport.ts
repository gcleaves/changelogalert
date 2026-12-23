import { MAX_IMPORT, type ImportedUpdate } from "./exchange.js";
import { htmlToMarkdown, isElement, nodesToMarkdown, parseTree, rawText, textOf, type HtmlOptions, type Node } from "./htmlToMarkdown.js";
import { plainText } from "./markdown.js";
import type { Category } from "./style.js";
import { LIMITS, MAX_EXTERNAL_REF } from "./validate.js";

/**
 * Updates from another changelog's RSS or Atom feed (Headway, WordPress,
 * GitHub releases…). Feeds are fetched from an address an admin gives, so the
 * fetch passed in must be the guarded one (security/guardedFetch.ts), and what
 * comes back is untrusted: it's parsed without DTDs or entities of its own,
 * and its HTML becomes Markdown, which is rendered like any other update's.
 */

/** Larger than the guarded fetch's default: a changelog's whole history can be a few MB. */
export const FEED_MAX_BYTES = 5 * 1024 * 1024;
export const FEED_TIMEOUT_MS = 10_000;
/** For everything: a page that names its feed, redirects and the feed. */
const TOTAL_TIMEOUT_MS = 25_000;
const MAX_REDIRECTS = 4;

/** A problem to show the admin. */
export class FeedError extends Error {}

type Elt = Extract<Node, { attribs: unknown }>;
const kids = (n: Elt): Elt[] => (n.children as Node[]).filter(isElement);
/** A name without its namespace prefix; "content:encoded" is asked for in full. */
const child = (n: Elt, ...names: string[]): Elt | undefined => {
  for (const name of names) {
    const c = kids(n).find((k) => k.name.toLowerCase() === name);
    if (c) return c;
  }
  return undefined;
};
const text = (n: Elt | undefined): string => (n ? rawText(n.children as Node[]).trim() : "");

/** What an admin typed or pasted, as a URL to fetch; https unless http is allowed (development). */
export function feedUrl(input: string, allowHttp = false): string | null {
  let s = input.trim().replace(/^feed:(\/\/)?(?=https?:)/i, "").replace(/^feed:/i, "https:");
  if (s && !/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  else if (/^[a-z0-9.-]+\.[a-z]{2,}:\d+(\/|$)/i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol === "http:" && !allowHttp) u.protocol = "https:";
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || (!u.hostname.includes(".") && !allowHttp)) return null;
    if (u.href.length > LIMITS.ctaUrl) return null;
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

/** The feed at an address, or the one the page there names in a <link rel="alternate">. */
export async function fetchFeed(url: string, fetcher: typeof fetch, allowHttp = false): Promise<{ xml: string; url: string }> {
  const signal = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  const first = await get(url, fetcher, signal, allowHttp);
  if (isFeed(first.body)) return { xml: first.body, url: first.url };
  const named = feedLink(first.body, first.url);
  const next = named && feedUrl(named, allowHttp);
  if (!next || next === first.url) throw new FeedError("There's no RSS or Atom feed at that address, and the page doesn't name one. Look for an RSS link on your changelog and paste its address.");
  const second = await get(next, fetcher, signal, allowHttp);
  if (!isFeed(second.body)) throw new FeedError("That page names a feed, but what's there isn't RSS or Atom.");
  return { xml: second.body, url: second.url };
}

async function get(start: string, fetcher: typeof fetch, signal: AbortSignal, allowHttp: boolean): Promise<{ body: string; url: string }> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetcher(url, { signal, redirect: "manual", headers: { accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/html;q=0.8, */*;q=0.5" } });
    } catch (err) {
      // Not which: that would tell what's on the server's own network.
      console.warn(`[import] feed not fetched: ${(err as Error).message}`);
      throw new FeedError("That address couldn't be read. Check it opens in your browser without signing in; it must be a public https address, and answer within a few seconds with at most 5 MB.");
    }
    if (res.status >= 300 && res.status < 400) {
      const to = res.headers.get("location");
      const next = to && URL.canParse(to, url) ? feedUrl(new URL(to, url).href, allowHttp) : null;
      if (!next) throw new FeedError("That address redirects somewhere that can't be read.");
      url = next;
      continue;
    }
    if (!res.ok) throw new FeedError(`That address answered with an error (${res.status}).`);
    return { body: decode(new Uint8Array(await res.arrayBuffer()), res.headers.get("content-type") ?? ""), url };
  }
  throw new FeedError("That address redirects too many times.");
}

/** Bytes to text, by the charset the server or the XML declaration names. */
function decode(bytes: Uint8Array, contentType: string): string {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 200));
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /^\s*<\?xml[^>]*encoding=["']([\w-]+)["']/i.exec(head)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

const isFeed = (body: string): boolean => /^\s*(?:<\?[^>]*\?>\s*|<!--[\s\S]{0,2000}?-->\s*|<!DOCTYPE[^>]*>\s*){0,10}<(?:rss|feed|(?:\w+:)?RDF)[\s>]/i.test(body.slice(0, 20_000).replace(/^\uFEFF/, ""));

/** The feed an HTML page names, RSS or Atom, absolute. */
function feedLink(html: string, base: string): string | null {
  for (const [tag] of html.slice(0, 500_000).matchAll(/<link\b[^<>]{0,2000}>/gi)) {
    const el = parseTree(tag).find(isElement);
    if (!el || !/\balternate\b/i.test(el.attribs.rel ?? "") || !/^application\/(rss|atom)\+xml\b/i.test(el.attribs.type ?? "") || !el.attribs.href) continue;
    if (URL.canParse(el.attribs.href, base)) return new URL(el.attribs.href, base).href;
  }
  return null;
}

export interface FeedUpdates {
  updates: ImportedUpdate[];
  /** Posts left out: past MAX_IMPORT, or with neither a title nor text. */
  left: number;
}

/** The posts of a feed as drafts. Too-long parts are cut, not refused: the author can't fix the feed. */
export function parseFeed(xml: string, url: string, opts: { quiet: boolean }): FeedUpdates {
  const root = parseTree(xml.replace(/^\uFEFF/, ""), { xml: true }).find((n): n is Elt => isElement(n));
  const name = root?.name.toLowerCase().replace(/^\w+:/, "");
  if (!root || !name || !["rss", "feed", "rdf"].includes(name)) throw new FeedError("That isn't an RSS or Atom feed.");
  const atom = name === "feed";
  const channel = child(root, "channel");
  const posts = atom ? kids(root).filter((k) => k.name.toLowerCase() === "entry")
    : [...(channel ? kids(channel) : []), ...kids(root)].filter((k) => k.name.toLowerCase() === "item");
  if (!posts.length) throw new FeedError("The feed holds no posts.");
  const updates = posts.slice(0, MAX_IMPORT).flatMap((p) => {
    const u = atom ? atomPost(p, url) : rssPost(p, url);
    return u ? [{ ...u, quiet: opts.quiet }] : [];
  });
  if (!updates.length) throw new FeedError("The feed's posts have no titles or text.");
  return { updates, left: posts.length - updates.length };
}

interface Post { title: string; body: string; summary: string; link: string; date: string; categories: string[] }

function rssPost(item: Elt, feed: string): ImportedUpdate | null {
  const guid = text(child(item, "guid"));
  const link = absolute(text(child(item, "link")), feed) ?? absolute(/^https?:/i.test(guid) ? guid : "", feed) ?? "";
  const html = opts(link || feed);
  const full = text(child(item, "content:encoded"));
  const description = text(child(item, "description"));
  return toUpdate({
    // Titles are often escaped twice ("Q&amp;amp;A"); a "<" in one is text.
    title: textOf(parseTree(text(child(item, "title")).slice(0, 5000).replace(/</g, "&lt;"))),
    body: htmlToMarkdown(full || description, html).replace(BOILERPLATE, ""),
    summary: full && description.length < 5000 ? textOf(parseTree(description)).replace(BOILERPLATE, "") : "",
    link, date: text(child(item, "pubdate", "dc:date")),
    categories: kids(item).filter((k) => k.name.toLowerCase() === "category").map(text),
  });
}

function atomPost(entry: Elt, feed: string): ImportedUpdate | null {
  const links = kids(entry).filter((k) => k.name.toLowerCase() === "link");
  const link = absolute((links.find((l) => (l.attribs.rel ?? "alternate") === "alternate") ?? links[0])?.attribs.href ?? "", feed) ?? "";
  const base = opts(link || feed);
  /** A text construct: plain text, escaped HTML, or XHTML in place. */
  const kind = (n: Elt) => (n.attribs.type ?? "text").toLowerCase();
  const markdown = (n: Elt | undefined) => !n ? "" : kind(n) === "xhtml" ? nodesToMarkdown(n.children as Node[], base)
    : kind(n) === "html" || kind(n) === "text/html" ? htmlToMarkdown(text(n), base) : htmlToMarkdown(text(n).replace(/[&<]/g, (c) => (c === "&" ? "&amp;" : "&lt;")).replace(/\n{2,}/g, "<p>"), base);
  const plain = (n: Elt | undefined) => !n ? "" : kind(n) === "html" || kind(n) === "text/html" ? textOf(parseTree(text(n).slice(0, 5000))) : textOf(n.children as Node[]);
  const content = child(entry, "content"), summary = child(entry, "summary");
  const body = markdown(content);
  return toUpdate({
    title: plain(child(entry, "title")), body: body || markdown(summary), summary: body ? plain(summary) : "",
    link, date: text(child(entry, "published", "updated")),
    categories: kids(entry).filter((k) => k.name.toLowerCase() === "category").map((k) => k.attribs.label ?? k.attribs.term ?? ""),
  });
}

/** What WordPress adds after each post: "The post X appeared first on Y." */
const BOILERPLATE = /\s*The post [^\n]{1,1000} appeared first on [^\n]{1,500}$/;

/** Headway puts a post's categories in its text too, as headings. */
const opts = (base: string): HtmlOptions => ({ base, drop: (tag, a) => tag === "h3" && /^category category_\d+$/.test(a.class ?? "") });

function absolute(href: string, base: string): string | null {
  if (!href || !URL.canParse(href, base)) return null;
  const u = new URL(href, base);
  return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
}

function toUpdate(p: Post): ImportedUpdate | null {
  const words = (s: string) => plainText(s).replace(/\s+/g, " ").trim();
  let body = p.body.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/\r\n?/g, "\n").trim();
  // A post with no title is named by how it starts.
  const plainBody = words(body.slice(0, 5000).replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\]\([^)]*\)/g, "").replace(/\\([^\w\s])/g, "$1").replace(/[*#`>[\]]/g, ""));
  const title = cut(words(p.title), LIMITS.title) || cut(plainBody, 80);
  if (!title) return null;
  if (body.length > LIMITS.body) {
    const more = p.link.length <= LIMITS.ctaUrl && p.link ? `\n\n[Read the rest](${p.link.replace(/[()\\]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)})` : "\n\n…";
    const max = LIMITS.body - more.length - 20;
    const line = body.lastIndexOf("\n", max);
    body = body.slice(0, line > max / 2 ? line : max).trimEnd();
    // Cut inside a code block: close it.
    if ((body.match(/^\s*```/gm)?.length ?? 0) % 2) body += "\n```";
    body += more;
  }
  // A short description beside the full text is a summary, unless it only repeats how the text starts.
  const s = words(p.summary).slice(0, LIMITS.summary + 1);
  const repeats = plainBody.toLowerCase().startsWith(s.toLowerCase().replace(/(\s*(\[?…\]?|\[?\.\.\.\]?|\[&hellip;\]))+$/, "").slice(0, 80));
  const at = Date.parse(p.date);
  return {
    title, summary: s && s.length <= LIMITS.summary && !repeats ? s : "", body_md: body, category: categoryOf(p.categories),
    status: "draft", published_at: Number.isFinite(at) && at > 0 ? at : null, quiet: false, pinned: false, expires_at: null, cta_label: null, cta_url: null,
    audience: null, external_ref: p.link && p.link.length <= MAX_EXTERNAL_REF ? p.link : null, release: null, translations: {},
  };
}

/** Cut between words, with an ellipsis, if it's too long. */
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = s.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  return `${(space > max / 2 ? head.slice(0, space) : head).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

/** The category that a post's own ones name, in its order; "new" if none does. */
export function categoryOf(names: string[]): Category {
  for (const n of names) {
    if (/\b(bug|fix)/i.test(n)) return "fix";
    if (/\b(improve|enhance|updated?\b|change[ds]?\b|optimi[sz])/i.test(n)) return "improvement";
    if (/\b(new|features?|added|launch|release)\b/i.test(n)) return "new";
    if (/\b(announce|news\b|notice|maintenance)/i.test(n)) return "announcement";
  }
  return "new";
}
