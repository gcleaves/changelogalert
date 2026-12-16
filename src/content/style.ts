import { z } from "zod";

export const POSITIONS = ["bottom-right", "bottom-left", "top-right", "top-left"] as const;
export const SCHEMES = ["light", "dark", "auto"] as const;
export const CATEGORIES = ["new", "improvement", "fix", "announcement"] as const;
export type Category = (typeof CATEGORIES)[number];
/** Category pills: soft (tinted), solid, outline, or coloured text alone. */
export const CATEGORY_STYLES = ["soft", "solid", "outline", "text"] as const;
export const CATEGORY_SHAPES = ["round", "rounded", "square"] as const;
export const CATEGORY_CASES = ["upper", "as-written"] as const;
/** How the launcher and badge show unread updates: their number, or a plain dot. */
export const UNREAD_STYLES = ["count", "dot"] as const;
export const UNREAD_SIZES = ["small", "medium", "large"] as const;
export const UNREAD_RINGS = ["show", "hide"] as const;
/** The corner of the host element the badge's indicator sits on. */
export const UNREAD_CORNERS = ["top-right", "top-left", "bottom-right", "bottom-left"] as const;
/**
 * Colours that may be left empty to follow another one: the field, and the
 * theme colour shown in its picker meanwhile.
 */
export const FOLLOWING_COLORS = { catNewColor: "accentColor", unreadColor: "accentColor", unreadRingColor: "backgroundColor" } as const;

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "must be a #rrggbb colour");

/** Structured theme values. Each is validated so it can be used as a CSS value safely. */
export const ThemeSchema = z.object({
  accentColor: hex.default("#4f46e5"),
  backgroundColor: hex.default("#ffffff"),
  textColor: hex.default("#111827"),
  darkBackgroundColor: hex.default("#111827"),
  darkTextColor: hex.default("#f3f4f6"),
  fontFamily: z
    .string()
    .max(200)
    .regex(/^[\w\s,'"-]*$/, "may only contain letters, digits, spaces, commas, quotes and hyphens")
    .default("system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"),
  borderRadius: z.coerce.number().int().min(0).max(24).default(12),
  position: z.enum(POSITIONS).default("bottom-right"),
  colorScheme: z.enum(SCHEMES).default("light"),
  zIndex: z.coerce.number().int().min(1).max(2147483647).default(2147483000),
  unreadStyle: z.enum(UNREAD_STYLES).default("count"),
  /** Empty: the accent colour on the badge, white on the launcher. */
  unreadColor: hex.or(z.literal("")).default(""),
  unreadSize: z.enum(UNREAD_SIZES).default("medium"),
  /** The outline around the badge's indicator; empty colour: the widget's background. */
  unreadRing: z.enum(UNREAD_RINGS).default("show"),
  unreadRingColor: hex.or(z.literal("")).default(""),
  unreadCorner: z.enum(UNREAD_CORNERS).default("top-right"),
  /** Moves the badge's indicator, in pixels: right and down. */
  unreadOffsetX: z.coerce.number().int().min(-24).max(24).default(0),
  unreadOffsetY: z.coerce.number().int().min(-24).max(24).default(0),
  /** Empty: the accent colour. */
  catNewColor: hex.or(z.literal("")).default(""),
  catImprovementColor: hex.default("#0284c7"),
  catFixColor: hex.default("#059669"),
  catAnnouncementColor: hex.default("#d97706"),
  categoryStyle: z.enum(CATEGORY_STYLES).default("soft"),
  categoryShape: z.enum(CATEGORY_SHAPES).default("round"),
  categoryCase: z.enum(CATEGORY_CASES).default("upper"),
});
export type Theme = z.infer<typeof ThemeSchema>;

const label = (fallback: string) => z.string().trim().max(60).default(fallback);

export const LabelsSchema = z.object({
  title: label("What's new"),
  markAllRead: label("Mark all as read"),
  readMore: label("Read more"),
  showLess: label("Show less"),
  empty: label("No updates yet."),
  newBadge: label("New"),
  launcher: label("What's new"),
  dismiss: label("Dismiss"),
  view: label("View"),
  previous: label("Previous"),
  next: label("Next"),
  allUpdates: label("All updates"),
  cat_new: label("New"),
  cat_improvement: label("Improved"),
  cat_fix: label("Fixed"),
  cat_announcement: label("Announcement"),
  learnMore: label("Learn more"),
  pinned: label("Pinned"),
});
export type Labels = z.infer<typeof LabelsSchema>;

export function parseTheme(raw: unknown): Theme {
  const r = ThemeSchema.safeParse(raw ?? {});
  return r.success ? r.data : ThemeSchema.parse({});
}

export function parseLabels(raw: unknown): Labels {
  const r = LabelsSchema.safeParse(raw ?? {});
  return r.success ? r.data : LabelsSchema.parse({});
}

export const MAX_CSS_LENGTH = 20_000;

/** Undo CSS escapes (`\75 rl(` → `url(`) and comments so checks see what the browser sees. */
function normalizeCss(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?(\*\/|$)/g, "")
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, h: string) => {
      const cp = parseInt(h, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "�";
    })
    .replace(/\\(.)/g, "$1")
    .toLowerCase();
}

/**
 * Validates admin-supplied custom CSS. The CSS is applied inside the widget's
 * shadow root via the CSSOM (never parsed as HTML), so it cannot affect the
 * host page or break out into markup. We still refuse constructs that load
 * remote resources or execute code in old engines, so a compromised admin
 * account can't turn the stylesheet into a tracking or exfiltration channel.
 */
export function validateCustomCss(css: string): { ok: true; css: string } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (css.length > MAX_CSS_LENGTH) errors.push(`CSS is longer than ${MAX_CSS_LENGTH} characters.`);
  const n = normalizeCss(css);
  if (n.includes("<")) errors.push("CSS may not contain '<'.");
  if (/@import\b/.test(n)) errors.push("@import is not allowed.");
  if (/@namespace\b/.test(n)) errors.push("@namespace is not allowed.");
  if (/expression\s*\(/.test(n)) errors.push("expression() is not allowed.");
  if (/(javascript|vbscript)\s*:/.test(n)) errors.push("Script URLs are not allowed.");
  if (/-moz-binding|behavior\s*:/.test(n)) errors.push("-moz-binding and behavior are not allowed.");
  if (/\b(url|image-set|image|src)\s*\(/.test(n) || /@font-face\b/.test(n)) {
    errors.push("url(), image-set() and @font-face are not allowed: external resources would let the stylesheet track your users. Use the theme's font family setting with fonts already on the host page.");
  }
  return errors.length ? { ok: false, errors } : { ok: true, css: css.replace(/\r\n/g, "\n") };
}
