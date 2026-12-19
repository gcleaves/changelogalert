import type { Theme } from "./types.js";

export const BASE_CSS = /* css */ `
:host { all: initial; }
:host, * { box-sizing: border-box; }
.cla-root {
  --cla-muted: color-mix(in srgb, var(--cla-text) 62%, var(--cla-bg));
  --cla-border: color-mix(in srgb, var(--cla-text) 12%, var(--cla-bg));
  --cla-subtle: color-mix(in srgb, var(--cla-text) 4%, var(--cla-bg));
  --cla-accent-soft: color-mix(in srgb, var(--cla-accent) 12%, var(--cla-bg));
  --cla-shadow: 0 12px 40px rgb(0 0 0 / .18), 0 2px 8px rgb(0 0 0 / .08);
  font-family: var(--cla-font);
  font-size: 14px;
  line-height: 1.5;
  color: var(--cla-text);
  -webkit-font-smoothing: antialiased;
}
button { font: inherit; color: inherit; cursor: pointer; }
button:focus-visible, a:focus-visible { outline: 2px solid var(--cla-accent); outline-offset: 2px; }
[hidden] { display: none !important; }

/* ---------- floating placement ---------- */
.cla-float { position: fixed; z-index: var(--cla-z); }
.cla-pos-bottom-right { right: 20px; bottom: 20px; }
.cla-pos-bottom-left { left: 20px; bottom: 20px; }
.cla-pos-top-right { right: 20px; top: 20px; }
.cla-pos-top-left { left: 20px; top: 20px; }

/* ---------- launcher ---------- */
.cla-launcher {
  display: inline-flex; align-items: center; gap: 8px;
  border: 0; border-radius: 999px; padding: 10px 16px 10px 14px;
  background: var(--cla-accent); color: #fff; font-weight: 600;
  box-shadow: var(--cla-shadow); transition: transform .15s ease;
}
.cla-launcher:hover { transform: translateY(-1px); }
.cla-launcher svg { width: 18px; height: 18px; }
.cla-count {
  min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px;
  background: #fff; color: var(--cla-accent); font-size: 12px; font-weight: 700;
  display: inline-flex; align-items: center; justify-content: center;
}

/* ---------- badge dot (over host element) ---------- */
.cla-dot {
  position: fixed; z-index: var(--cla-z); pointer-events: none;
  min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
  background: var(--cla-accent); color: #fff; font-size: 11px; font-weight: 700;
  display: flex; align-items: center; justify-content: center;
  box-shadow: 0 0 0 2px var(--cla-bg);
  transform: translate(-50%, -50%);
}

/* Unread shown as a dot instead of a number. */
.cla-count.cla-only-dot { min-width: 10px; width: 10px; height: 10px; padding: 0; }
.cla-dot.cla-only-dot { min-width: 12px; width: 12px; height: 12px; padding: 0; }

/* ---------- panel (drawer / popover) ---------- */
.cla-panel {
  position: fixed; z-index: var(--cla-z);
  display: flex; flex-direction: column;
  background: var(--cla-bg); color: var(--cla-text);
  border: 1px solid var(--cla-border); border-radius: var(--cla-radius);
  box-shadow: var(--cla-shadow); overflow: hidden;
  animation: cla-in .18s ease-out;
}
.cla-drawer { top: 12px; bottom: 12px; width: min(400px, calc(100vw - 24px)); }
.cla-drawer.cla-side-right { right: 12px; }
.cla-drawer.cla-side-left { left: 12px; }
.cla-popover { width: min(380px, calc(100vw - 16px)); max-height: min(560px, calc(100vh - 32px)); }
.cla-head {
  display: flex; align-items: center; gap: 8px;
  padding: 14px 16px; border-bottom: 1px solid var(--cla-border);
}
.cla-title { margin: 0; font-size: 16px; font-weight: 700; flex: 1; }
.cla-text-btn {
  border: 0; background: none; padding: 4px 6px; border-radius: 6px;
  color: var(--cla-accent); font-size: 13px; font-weight: 600;
}
.cla-text-btn:hover { background: var(--cla-accent-soft); }
.cla-icon-btn {
  border: 0; background: none; width: 30px; height: 30px; border-radius: 8px;
  display: inline-flex; align-items: center; justify-content: center; color: var(--cla-muted);
}
.cla-icon-btn:hover { background: var(--cla-subtle); color: var(--cla-text); }
.cla-icon-btn svg { width: 16px; height: 16px; }
.cla-list { list-style: none; margin: 0; padding: 0; overflow-y: auto; flex: 1; overscroll-behavior: contain; }
.cla-empty { padding: 32px 16px; text-align: center; color: var(--cla-muted); }
.cla-powered { padding: 8px 16px; border-top: 1px solid var(--cla-border); text-align: center; font-size: 11px; }
.cla-powered a { color: var(--cla-muted); text-decoration: none; }
.cla-powered a:hover { color: var(--cla-text); text-decoration: underline; }

/* ---------- entry ---------- */
.cla-entry { position: relative; padding: 16px; border-bottom: 1px solid var(--cla-border); }
.cla-entry:last-child { border-bottom: 0; }
.cla-entry.cla-unread { background: linear-gradient(90deg, var(--cla-accent-soft), transparent 70%); }
.cla-entry.cla-unread::before {
  content: ""; position: absolute; left: 6px; top: 22px; width: 6px; height: 6px;
  border-radius: 50%; background: var(--cla-accent);
}
.cla-meta { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; font-size: 12px; color: var(--cla-muted); }
/* Category pills: --cla-cat is the category's colour, --cla-cat-on a text colour readable on it. */
.cla-cat {
  --cla-cat: var(--cla-cat-new, var(--cla-accent)); --cla-cat-on: var(--cla-cat-new-on, #fff);
  display: inline-block; padding: 1px 8px; border-radius: 999px;
  font-size: 11px; font-weight: 700; letter-spacing: .02em; text-transform: uppercase;
  background: color-mix(in srgb, var(--cla-cat) 14%, var(--cla-bg));
  color: color-mix(in srgb, var(--cla-cat) 78%, var(--cla-text));
}
.cla-cat-improvement { --cla-cat: var(--cla-cat-improvement, #0284c7); --cla-cat-on: var(--cla-cat-improvement-on, #fff); }
.cla-cat-fix { --cla-cat: var(--cla-cat-fix, #059669); --cla-cat-on: var(--cla-cat-fix-on, #fff); }
.cla-cat-announcement { --cla-cat: var(--cla-cat-announcement, #d97706); --cla-cat-on: var(--cla-cat-announcement-on, #fff); }
.cla-entry-title { margin: 0 0 4px; font-size: 15px; font-weight: 700; line-height: 1.35; }
.cla-summary { margin: 0; color: var(--cla-muted); }
.cla-pin { margin-left: auto; font-size: 11px; font-weight: 600; color: var(--cla-accent); }
.cla-project { font-weight: 600; color: var(--cla-text); }
.cla-filter { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 16px; list-style: none; border-bottom: 1px solid var(--cla-border); }
.cla-chip { font: inherit; font-size: 12px; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--cla-border); background: transparent; color: var(--cla-text); cursor: pointer; }
.cla-chip:hover { border-color: var(--cla-accent); }
.cla-chip-on { background: var(--cla-accent); border-color: var(--cla-accent); color: #fff; }
.cla-chip:focus-visible { outline: 2px solid var(--cla-accent); outline-offset: 2px; }
.cla-cta {
  display: inline-block; margin-top: 10px; padding: 6px 12px; border-radius: 8px;
  background: var(--cla-accent); color: #fff; font-size: 13px; font-weight: 600; text-decoration: none;
}
.cla-cta:hover { filter: brightness(1.08); }
.cla-cta:focus-visible { outline: 2px solid var(--cla-accent); outline-offset: 2px; }
.cla-cta + .cla-toggle { display: block; }
.cla-toggle { margin-top: 6px; padding-left: 0; }
.cla-body { margin-top: 10px; overflow-wrap: anywhere; }
.cla-body > :first-child { margin-top: 0; }
.cla-body > :last-child { margin-bottom: 0; }
.cla-body p, .cla-body ul, .cla-body ol, .cla-body pre, .cla-body blockquote, .cla-body table { margin: 0 0 10px; }
.cla-body ul, .cla-body ol { padding-left: 20px; }
.cla-body h3, .cla-body h4, .cla-body h5 { margin: 14px 0 6px; font-size: 14px; }
.cla-body a { color: var(--cla-accent); }
.cla-body img { max-width: 100%; height: auto; border-radius: calc(var(--cla-radius) * .6); }
.cla-body code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; background: var(--cla-subtle); padding: 1px 4px; border-radius: 4px; }
.cla-body pre { background: var(--cla-subtle); padding: 10px; border-radius: 8px; overflow-x: auto; }
.cla-body pre code { background: none; padding: 0; }
.cla-body blockquote { border-left: 3px solid var(--cla-border); padding-left: 10px; color: var(--cla-muted); }
.cla-body table { border-collapse: collapse; width: 100%; font-size: 13px; }
.cla-body th, .cla-body td { border: 1px solid var(--cla-border); padding: 4px 8px; text-align: left; }
.cla-body hr { border: 0; border-top: 1px solid var(--cla-border); }

/* ---------- toast ---------- */
.cla-toast {
  width: min(360px, calc(100vw - 40px));
  background: var(--cla-bg); color: var(--cla-text);
  border: 1px solid var(--cla-border); border-radius: var(--cla-radius);
  box-shadow: var(--cla-shadow); animation: cla-in .25s ease-out;
  max-height: calc(100vh - 40px); display: flex; flex-direction: column; overflow: hidden;
}
.cla-toast .cla-entry { border: 0; padding: 16px 16px 12px; overflow-y: auto; }
.cla-toast .cla-entry.cla-unread { background: none; }
.cla-toast .cla-entry.cla-unread::before { display: none; }
.cla-toast-close { position: absolute; top: 8px; right: 8px; }
/* Clear of the close button. */
.cla-toast .cla-pin { margin-right: 26px; }
.cla-actions { display: flex; gap: 8px; align-items: center; padding: 0 16px 14px; }
.cla-btn {
  border: 1px solid var(--cla-border); background: var(--cla-bg); border-radius: calc(var(--cla-radius) * .6);
  padding: 6px 12px; font-size: 13px; font-weight: 600;
}
.cla-btn:hover { background: var(--cla-subtle); }
.cla-btn-primary { background: var(--cla-accent); border-color: var(--cla-accent); color: #fff; }
.cla-btn-primary:hover { background: color-mix(in srgb, var(--cla-accent) 88%, #000); }
.cla-more { margin-left: auto; font-size: 12px; }

/* ---------- banner ---------- */
.cla-banner {
  position: fixed; left: 0; right: 0; top: 0; z-index: var(--cla-z);
  display: flex; align-items: center; justify-content: center; gap: 12px;
  padding: 8px 48px 8px 16px; min-height: 44px;
  background: var(--cla-accent); color: #fff; font-size: 14px;
  animation: cla-down .25s ease-out;
}
.cla-banner .cla-cat { background: rgb(255 255 255 / .2); color: #fff; box-shadow: none; }
.cla-banner-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.cla-banner-text strong { font-weight: 700; }
.cla-banner-text span { opacity: .85; }
.cla-banner-more { flex: none; padding: 1px 7px; border-radius: 999px; background: rgb(255 255 255 / .2); font-size: 12px; font-weight: 700; }
.cla-banner .cla-btn { background: #fff; color: var(--cla-accent); border-color: #fff; flex: none; padding: 4px 12px; }
.cla-banner .cla-icon-btn { position: absolute; right: 8px; color: #fff; }
.cla-banner .cla-icon-btn:hover { background: rgb(255 255 255 / .15); color: #fff; }

/* ---------- modal ---------- */
.cla-backdrop {
  position: fixed; inset: 0; z-index: var(--cla-z); background: rgb(0 0 0 / .45);
  display: flex; align-items: center; justify-content: center; padding: 16px;
  animation: cla-fade .15s ease-out;
}
.cla-modal {
  position: relative; width: min(560px, 100%); max-height: calc(100vh - 32px); overflow-y: auto;
  background: var(--cla-bg); color: var(--cla-text); border-radius: var(--cla-radius);
  box-shadow: var(--cla-shadow);
}
.cla-modal .cla-entry { padding: 24px; border: 0; background: none; }
.cla-modal .cla-entry::before { display: none; }
.cla-modal .cla-entry-title { font-size: 20px; padding-right: 32px; }
.cla-modal-paged { display: flex; flex-direction: column; height: min(560px, calc(100vh - 32px)); overflow: hidden; }
.cla-modal-close { position: absolute; top: 12px; right: 12px; }
.cla-modal-foot {
  position: sticky; bottom: 0; display: flex; align-items: center; gap: 8px;
  padding: 10px 16px; border-top: 1px solid var(--cla-border); background: var(--cla-bg);
}
.cla-pager { display: flex; align-items: center; gap: 4px; }
.cla-pager .cla-icon-btn:disabled { opacity: .35; cursor: default; background: none; }
.cla-pager-count { min-width: 44px; text-align: center; font-size: 13px; color: var(--cla-muted); font-variant-numeric: tabular-nums; }
.cla-all { margin-left: auto; }

/* ---------- inline ---------- */
.cla-inline { border: 1px solid var(--cla-border); border-radius: var(--cla-radius); background: var(--cla-bg); overflow: hidden; }
.cla-inline .cla-list { overflow: visible; }

@keyframes cla-in { from { opacity: 0; transform: translateY(6px) scale(.98); } to { opacity: 1; transform: none; } }
@keyframes cla-down { from { transform: translateY(-100%); } to { transform: none; } }
@keyframes cla-fade { from { opacity: 0; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
@media (max-width: 480px) {
  .cla-drawer { top: auto; left: 8px !important; right: 8px !important; bottom: 8px; width: auto; max-height: 80vh; }
  .cla-banner-text span { display: none; }
}
`;

const HEX = /^#[0-9a-f]{6}$/i;
const DARK_ON = "#111827";

/**
 * Text for a solid pill: white unless the colour is too light for it (under
 * 3:1 WCAG contrast, the minimum for bold labels like these), then near-black.
 */
export function onColor(hex: string): string {
  const lin = (i: number) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const l = 0.2126 * lin(1) + 0.7152 * lin(3) + 0.0722 * lin(5);
  return 1.05 / (l + 0.05) >= 3 ? "#ffffff" : DARK_ON;
}

const PILL_TEXT = "color-mix(in srgb,var(--cla-cat) 78%,var(--cla-text))";
const PILL_STYLES = {
  soft: "",
  solid: "background:var(--cla-cat);color:var(--cla-cat-on);",
  outline: `background:transparent;color:${PILL_TEXT};box-shadow:inset 0 0 0 1px var(--cla-cat);`,
  text: `background:none;padding:0;border-radius:0;color:${PILL_TEXT};`,
} as const;
const PILL_SHAPES = { round: "", rounded: "border-radius:4px;", square: "border-radius:0;" } as const;
const own = <T extends object>(o: T, k: unknown): k is keyof T => typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k);

/** Category pill colours and style, from the theme (each value checked again here). */
function pillCss(t: Theme, accent: string): string {
  const c = (v: unknown, d: string) => (typeof v === "string" && HEX.test(v) ? v : d);
  const colours = {
    new: c(t.catNewColor, accent),
    improvement: c(t.catImprovementColor, "#0284c7"),
    fix: c(t.catFixColor, "#059669"),
    announcement: c(t.catAnnouncementColor, "#d97706"),
  };
  const vars = Object.entries(colours).map(([k, v]) => `--cla-cat-${k}:${v};--cla-cat-${k}-on:${onColor(v)};`).join("");
  const style = own(PILL_STYLES, t.categoryStyle) ? PILL_STYLES[t.categoryStyle] : "";
  const shape = t.categoryStyle === "text" ? "" : own(PILL_SHAPES, t.categoryShape) ? PILL_SHAPES[t.categoryShape] : "";
  const textCase = t.categoryCase === "as-written" ? "text-transform:none;letter-spacing:0;" : "";
  const banner = t.categoryStyle === "text" ? ".cla-banner .cla-cat{background:none;}" : "";
  const rule = style + shape + textCase;
  return `.cla-root{${vars}}${rule ? `.cla-cat{${rule}}` : ""}${banner}`;
}
/** Unread indicator sizes: medium is the base stylesheet's. [badge number, badge dot, launcher number, launcher dot] */
const UNREAD_SIZES = {
  small: ["min-width:16px;height:16px;padding:0 4px;font-size:10px;", 8, "min-width:18px;height:18px;padding:0 5px;font-size:11px;", 8],
  medium: null,
  large: ["min-width:22px;height:22px;padding:0 7px;font-size:13px;", 16, "min-width:24px;height:24px;padding:0 7px;font-size:14px;", 12],
} as const;

/** The unread dot or number: colour, size and the badge's ring (each value checked again here). */
function unreadCss(t: Theme): string {
  const hex = (v: unknown) => (typeof v === "string" && HEX.test(v) ? v : "");
  const dot = (px: number) => `min-width:${px}px;width:${px}px;height:${px}px;padding:0;`;
  let css = "";
  const colour = hex(t.unreadColor);
  if (colour) css += `.cla-dot,.cla-count{background:${colour};color:${onColor(colour)};}`;
  const size = own(UNREAD_SIZES, t.unreadSize) ? UNREAD_SIZES[t.unreadSize] : null;
  if (size) css += `.cla-dot{${size[0]}}.cla-dot.cla-only-dot{${dot(size[1])}}.cla-count{${size[2]}}.cla-count.cla-only-dot{${dot(size[3])}}`;
  const ring = hex(t.unreadRingColor);
  if (t.unreadRing === "hide") css += ".cla-dot{box-shadow:none;}";
  else if (ring) css += `.cla-dot{box-shadow:0 0 0 2px ${ring};}`;
  return css;
}
const FONT = /^[\w\s,'"-]{0,200}$/;

/** Theme → CSS variables. Values are re-validated here (they were validated on save too). */
export function themeCss(t: Theme): string {
  const c = (v: string, d: string) => (HEX.test(v) ? v : d);
  const font = FONT.test(t.fontFamily) ? t.fontFamily : "system-ui, sans-serif";
  const radius = Number.isInteger(t.borderRadius) && t.borderRadius >= 0 && t.borderRadius <= 24 ? t.borderRadius : 12;
  const z = Number.isInteger(t.zIndex) && t.zIndex > 0 ? Math.min(t.zIndex, 2147483647) : 2147483000;
  const light = `--cla-bg:${c(t.backgroundColor, "#ffffff")};--cla-text:${c(t.textColor, "#111827")};`;
  const dark = `--cla-bg:${c(t.darkBackgroundColor, "#111827")};--cla-text:${c(t.darkTextColor, "#f3f4f6")};`;
  const common = `--cla-accent:${c(t.accentColor, "#4f46e5")};--cla-font:${font};--cla-radius:${radius}px;--cla-z:${z};`;
  const pills = pillCss(t, c(t.accentColor, "#4f46e5")) + unreadCss(t);
  if (t.colorScheme === "dark") return `.cla-root{${common}${dark}}${pills}`;
  if (t.colorScheme === "auto") return `.cla-root{${common}${light}}@media (prefers-color-scheme: dark){.cla-root{${dark}}}${pills}`;
  return `.cla-root{${common}${light}}${pills}`;
}
