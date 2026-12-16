/**
 * Client-side allowlist sanitizer: the last of three layers (see server
 * content/markdown.ts). Entry HTML is parsed in an inert DOMParser document,
 * where scripts never run and resources never load, and then *rebuilt* node by
 * node with createElement/createTextNode. Nothing is ever assigned to
 * innerHTML on the live page, so markup the server let through by mistake
 * still can't run script or add handlers.
 */
const ALLOWED: Record<string, readonly string[]> = {
  P: [], BR: [], STRONG: [], EM: [], DEL: [], S: [], CODE: [], PRE: [], BLOCKQUOTE: [],
  UL: [], OL: ["start"], LI: [], H3: [], H4: [], H5: [], A: ["href", "title"],
  IMG: ["src", "alt", "title"], HR: [], TABLE: [], THEAD: [], TBODY: [], TR: [], TH: [], TD: [],
};

/** Dropped together with their contents; anything else unknown is unwrapped. */
const DROP = new Set(["SCRIPT", "STYLE", "TEMPLATE", "IFRAME", "FRAME", "OBJECT", "EMBED", "SVG", "MATH",
  "NOSCRIPT", "TEXTAREA", "TITLE", "SELECT", "OPTION", "BUTTON", "INPUT", "FORM", "LINK", "META", "BASE"]);

export function safeUrl(value: string, tag: "A" | "IMG"): string | null {
  const v = value.trim();
  const ok = tag === "IMG" ? /^https:\/\//i : /^(https?:\/\/|mailto:)/i;
  if (!ok.test(v)) return null;
  try {
    const u = new URL(v);
    if (tag === "IMG" ? u.protocol !== "https:" : !["http:", "https:", "mailto:"].includes(u.protocol)) return null;
    return u.href;
  } catch {
    return null;
  }
}

function copy(src: Node, dst: Node, depth: number): void {
  if (depth > 32) return;
  src.childNodes.forEach((child) => {
    if (child.nodeType === Node.TEXT_NODE) {
      dst.appendChild(document.createTextNode(child.textContent ?? ""));
      return;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) return;
    const el = child as Element;
    const tag = el.tagName.toUpperCase();
    const allowed = ALLOWED[tag];
    if (!allowed) {
      if (!DROP.has(tag)) copy(el, dst, depth + 1);
      return;
    }
    const out = document.createElement(tag.toLowerCase());
    for (const name of allowed) {
      const value = el.getAttribute(name);
      if (value === null) continue;
      if (name === "href" || name === "src") {
        const url = safeUrl(value, tag as "A" | "IMG");
        if (url) out.setAttribute(name, url);
      } else if (name === "start") {
        if (/^\d{1,6}$/.test(value)) out.setAttribute(name, value);
      } else {
        out.setAttribute(name, value.slice(0, 500));
      }
    }
    if (tag === "IMG") {
      if (!out.hasAttribute("src")) return;
      out.setAttribute("loading", "lazy");
      out.setAttribute("referrerpolicy", "no-referrer");
    }
    if (tag === "A") {
      out.setAttribute("target", "_blank");
      out.setAttribute("rel", "noopener noreferrer nofollow");
    }
    copy(el, out, depth + 1);
    dst.appendChild(out);
  });
}

export function sanitizeToFragment(html: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const doc = new DOMParser().parseFromString(`<!DOCTYPE html><body>${html}`, "text/html");
  copy(doc.body, frag, 0);
  return frag;
}
