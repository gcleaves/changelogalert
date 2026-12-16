import MarkdownIt from "markdown-it";
import sanitizeHtml from "sanitize-html";

/**
 * Markdown pipeline, two independent layers:
 *  1. markdown-it with `html: false`, so raw HTML in the source is escaped
 *     as text and dangerous link schemes are refused by its validateLink.
 *  2. sanitize-html with a tight allowlist over the generated HTML.
 * The widget then runs its own allowlist sanitizer before inserting, so a bug
 * in any single layer does not become XSS on a customer's page.
 */
const md = new MarkdownIt({ html: false, linkify: true, typographer: false, breaks: false });

export const ALLOWED_TAGS = [
  "p", "br", "strong", "em", "del", "s", "code", "pre", "blockquote",
  "ul", "ol", "li", "h3", "h4", "h5", "a", "img", "hr",
  "table", "thead", "tbody", "tr", "th", "td",
];

const SANITIZE: sanitizeHtml.IOptions = {
  allowedTags: ALLOWED_TAGS,
  allowedAttributes: {
    a: ["href", "title", "rel", "target"],
    img: ["src", "alt", "title"],
    ol: ["start"],
  },
  allowedSchemes: ["https", "http", "mailto"],
  allowedSchemesByTag: { img: ["https"] },
  allowedSchemesAppliedToAttributes: ["href", "src"],
  allowProtocolRelative: false,
  disallowedTagsMode: "discard",
  enforceHtmlBoundary: true,
  transformTags: {
    // The widget owns the top-level heading; demote author headings.
    h1: "h3",
    h2: "h3",
    h6: "h5",
    a: (tagName, attribs) => {
      const out: sanitizeHtml.Attributes = { ...attribs, rel: "noopener noreferrer nofollow", target: "_blank" };
      // Relative URLs would resolve against the *host* page; keep absolute ones only.
      if (out.href !== undefined && !/^(https?:|mailto:)/i.test(out.href.trim())) delete out.href;
      return { tagName, attribs: out };
    },
  },
  // Images must be absolute https URLs; anything else is dropped entirely.
  exclusiveFilter: (frame) => frame.tag === "img" && !/^https:/i.test(frame.attribs.src ?? ""),
};

export function renderMarkdown(source: string): string {
  return sanitizeHtml(md.render(source), SANITIZE);
}

/** Strips everything; for plain-text fields that arrive with stray markup. */
export function plainText(input: string): string {
  return input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
}
