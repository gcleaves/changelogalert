import { DomHandler, Parser, type parseDocument } from "htmlparser2";

/**
 * HTML from another service, as Markdown an admin can edit. It only has to
 * read well: the result goes through renderMarkdown like anything typed in
 * the editor, which is what makes it safe to show.
 */
export type Node = ReturnType<typeof parseDocument>["children"][number];
type El = Extract<Node, { attribs: unknown }>;

export const isElement = (n: Node): n is El => "attribs" in n;
const children = (n: Node): Node[] => ("children" in n ? (n.children as Node[]) : []);

/** Deeper than any real post: what's below is dropped, so nesting can't exhaust the stack. */
const MAX_DEPTH = 60;
/** Longer than any update may be, markup included; the rest is dropped before it costs anything. */
const MAX_HTML = 250_000;

/** Parsing takes time that grows with the square of the nesting, so it stops at a depth no real page or feed has. */
const MAX_NESTING = 250;
class TooDeep extends Error {}
class ShallowHandler extends DomHandler {
  override onopentag(name: string, attribs: Record<string, string>): void {
    if (this.tagStack.length > MAX_NESTING) throw new TooDeep();
    super.onopentag(name, attribs);
  }
}

/** Parsed HTML or XML; what comes after nesting that's too deep is left out. */
export function parseTree(source: string, o: { xml?: boolean } = {}): Node[] {
  const handler = new ShallowHandler();
  try {
    new Parser(handler, { xmlMode: !!o.xml }).end(source);
  } catch (err) {
    if (!(err instanceof TooDeep)) throw err;
  }
  return handler.dom as Node[];
}
const DROPPED = new Set(["script", "style", "noscript", "template", "head", "title", "svg", "math", "form", "button", "input", "select", "textarea", "object"]);
const BLOCKS = new Set(["address", "article", "aside", "blockquote", "body", "center", "dd", "details", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "html", "li", "main", "nav", "ol", "p", "pre", "section", "summary", "table", "ul"]);

export interface HtmlOptions {
  /** What relative links and images are relative to. */
  base?: string;
  /** Elements to leave out, contents and all. */
  drop?: (tag: string, attribs: Record<string, string>) => boolean;
}

export function htmlToMarkdown(html: string, opts: HtmlOptions = {}): string {
  return nodesToMarkdown(parseTree(html.slice(0, MAX_HTML)), opts);
}

export function nodesToMarkdown(nodes: Node[], opts: HtmlOptions = {}): string {
  return blocks(nodes, opts, 0).join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** The text of some nodes as one line. */
export function textOf(nodes: Node[]): string {
  return rawText(nodes, 0).replace(/\s+/g, " ").trim();
}

export function rawText(nodes: Node[], depth = 0): string {
  if (depth > MAX_DEPTH) return "";
  let out = "";
  for (const n of nodes) {
    if (n.type === "text") out += (n as { data: string }).data;
    else if (isElement(n) && DROPPED.has(n.name)) continue;
    else if (isElement(n) && n.name === "br") out += "\n";
    else out += rawText(children(n), depth + 1);
  }
  return out;
}

/** Keeps characters that mean something in Markdown as they are. */
function escapeText(s: string): string {
  return s
    .replace(/[\\`*[\]<~|]/g, "\\$&")
    .replace(/(^|[^\p{L}\p{N}])_|_(?=$|[^\p{L}\p{N}])/gu, (m) => m.replace("_", "\\_"))
    .replace(/&(?=#?\w+;)/g, "\\&");
}

/** A line of text that would start a heading, list or rule. */
const escapeStart = (s: string): string => s.replace(/^(\s*)([#+=>-])/, "$1\\$2").replace(/^(\s*\d{1,9})([.)])(?=\s|$)/, "$1\\$2");

/** An absolute http(s) or mailto URL fit for a Markdown link, or null. */
function linkUrl(raw: string | undefined, base: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const u = new URL(raw.trim(), base);
    if (!["https:", "http:", "mailto:"].includes(u.protocol)) return null;
    return u.href.replace(/[()\\<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  } catch {
    return null;
  }
}

/** Puts text between two marks, with its outer spaces outside: "** a**" isn't bold. */
function wrap(text: string, open: string, close = open): string {
  const inner = text.trim();
  if (!inner) return text;
  const at = text.indexOf(inner);
  return text.slice(0, at) + open + inner + close + text.slice(at + inner.length);
}

/** The longest run of backticks, for a fence that's longer. */
const longestTicks = (s: string): number => (s.match(/`+/g) ?? []).reduce((a, r) => Math.max(a, r.length), 0);

function codeSpan(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return "";
  const fence = "`".repeat(longestTicks(t) + 1);
  return t.startsWith("`") || t.endsWith("`") ? `${fence} ${t} ${fence}` : `${fence}${t}${fence}`;
}

function inline(nodes: Node[], o: HtmlOptions, depth: number): string {
  if (depth > MAX_DEPTH) return "";
  let out = "";
  for (const n of nodes) {
    if (n.type === "text") { out += escapeText((n as { data: string }).data.replace(/\s+/g, " ")); continue; }
    if (!isElement(n)) { out += inline(children(n), o, depth + 1); continue; }
    if (DROPPED.has(n.name) || o.drop?.(n.name, n.attribs)) continue;
    const inner = () => inline(children(n), o, depth + 1);
    switch (n.name) {
      case "br": out += "\\\n"; break;
      case "strong": case "b": out += wrap(inner(), "**"); break;
      case "em": case "i": out += wrap(inner(), "*"); break;
      case "del": case "s": case "strike": out += wrap(inner(), "~~"); break;
      case "code": case "kbd": case "samp": case "tt": out += codeSpan(rawText(children(n), depth + 1)); break;
      case "a": {
        const text = inner();
        const href = linkUrl(n.attribs.href, o.base);
        // Dropped: a link to a place on the page itself, or around an image (which is worth more).
        out += href && !text.includes("![") && !samePage(href, o.base) ? wrap(text, "[", `](${href})`) : text;
        break;
      }
      case "img": {
        const src = linkUrl(n.attribs.src, o.base);
        const alt = escapeText((n.attribs.alt ?? "").replace(/\s+/g, " ").trim());
        // Only https images are shown; others stay reachable as a link.
        if (src?.startsWith("https:")) out += `![${alt}](${src})`;
        else if (src?.startsWith("http:")) out += `[${alt || "Image"}](${src})`;
        break;
      }
      case "iframe": case "video": case "audio": case "embed": {
        const src = linkUrl(n.attribs.src ?? children(n).filter(isElement).find((c) => c.name === "source")?.attribs.src, o.base);
        if (src) out += `[${n.name === "audio" ? "Audio" : "Video"}](${src})`;
        break;
      }
      default: out += inner();
    }
  }
  return out;
}

const samePage = (href: string, base: string | undefined): boolean => href.includes("#") && href.split("#")[0] === base?.split("#")[0];

/** A paragraph's lines: trimmed, without line breaks at either end, none starting something else. */
function paragraph(text: string): string {
  // A "\\" at a line's end is a break; one alone on its line is a second break in a row.
  const lines = text.split("\n").map((l) => escapeStart(l.replace(/\s+/g, " ").trim())).filter((l) => l && l !== "\\");
  if (lines.length) lines.push(lines.pop()!.replace(/(^|[^\\])\\$/, "$1").trimEnd());
  return lines.join("\n");
}

const indent = (s: string, by: string): string => s.split("\n").map((l, i) => (i === 0 || !l ? l : by + l)).join("\n");

/** Block-level Markdown, one string per block; runs of inline content become paragraphs. */
function blocks(nodes: Node[], o: HtmlOptions, depth: number): string[] {
  if (depth > MAX_DEPTH) return [];
  const out: string[] = [];
  let run: Node[] = [];
  const flush = () => {
    const p = paragraph(inline(run, o, depth + 1));
    if (p) out.push(p);
    run = [];
  };
  for (const n of nodes) {
    // Inline elements with blocks inside (a link around a heading, say) are taken apart.
    if (!isElement(n) || !(BLOCKS.has(n.name) || hasBlock(n, depth))) { run.push(n); continue; }
    flush();
    if (DROPPED.has(n.name) || o.drop?.(n.name, n.attribs)) continue;
    for (const b of block(n, o, depth + 1)) out.push(b);
  }
  flush();
  return out;
}

const hasBlock = (n: El, depth: number): boolean =>
  depth <= MAX_DEPTH && children(n).some((c) => isElement(c) && (BLOCKS.has(c.name) || hasBlock(c, depth + 1)));

function block(n: El, o: HtmlOptions, depth: number): string[] {
  const inner = children(n);
  if (/^h[1-6]$/.test(n.name)) {
    const text = inline(inner, o, depth).replace(/\\\n/g, " ").replace(/\s+/g, " ").trim();
    // The widget shows h3 to h5; keep the levels, starting there.
    return text ? [`${"#".repeat(Math.min(5, Math.max(3, Number(n.name[1]))))} ${text}`] : [];
  }
  switch (n.name) {
    case "hr": return ["---"];
    case "pre": {
      const code = rawText(inner, depth).replace(/\r\n/g, "\n").replace(/^\n+|\s+$/g, "");
      const fence = "`".repeat(Math.max(2, longestTicks(code)) + 1);
      return code ? [`${fence}\n${code}\n${fence}`] : [];
    }
    case "blockquote": {
      const quoted = blocks(inner, o, depth).join("\n\n");
      return quoted ? [quoted.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n")] : [];
    }
    case "ul": case "ol": {
      const items = inner.filter((c) => isElement(c) || rawText([c]).trim());
      const start = Number(n.attribs.start);
      let at = n.name === "ol" && Number.isInteger(start) && start >= 0 && start < 1e8 ? start : 1;
      const lines: string[] = [];
      for (const item of items) {
        const text = blocks(isElement(item) && item.name === "li" ? children(item) : [item], o, depth);
        if (!text.length) continue;
        const mark = n.name === "ol" ? `${at++}. ` : "- ";
        // A list right under its item's text needs no empty line; other blocks do.
        const body = text.reduce((a, b) => a + (/^(- |\d+\. )/.test(b) ? "\n" : "\n\n") + b);
        lines.push(mark + indent(body, " ".repeat(mark.length)));
      }
      return lines.length ? [lines.join("\n")] : [];
    }
    case "table": return table(n, o, depth);
    default: return blocks(inner, o, depth);
  }
}

function table(n: El, o: HtmlOptions, depth: number): string[] {
  const rows: string[][] = [];
  const visit = (nodes: Node[], d: number): void => {
    if (d > MAX_DEPTH) return;
    for (const c of nodes) {
      if (!isElement(c)) continue;
      if (c.name === "tr") {
        rows.push(children(c).filter((x): x is El => isElement(x) && (x.name === "td" || x.name === "th"))
          .map((cell) => inline(children(cell), o, depth).replace(/\\\n/g, " ").replace(/\s+/g, " ").trim()));
      } else if (c.name !== "table") visit(children(c), d + 1);
    }
  };
  visit(children(n), depth);
  const width = Math.min(50, rows.reduce((a, r) => Math.max(a, r.length), 0));
  if (!width) return [];
  // One column is layout, not data.
  if (width === 1) return rows.flatMap((r) => (r[0] ? [paragraph(r[0])] : []));
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
  return [[line(rows[0]!), line(Array(width).fill("---")), ...rows.slice(1).map(line)].join("\n")];
}
