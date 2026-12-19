export type Variant = "launcher" | "badge" | "toast" | "banner" | "inline";
export type Category = "new" | "improvement" | "fix" | "announcement";

export interface Theme {
  accentColor: string; backgroundColor: string; textColor: string;
  darkBackgroundColor: string; darkTextColor: string; fontFamily: string;
  borderRadius: number; position: "bottom-right" | "bottom-left" | "top-right" | "top-left";
  colorScheme: "light" | "dark" | "auto"; zIndex: number;
  /** Launcher and badge: the number of unread updates, or a dot. */
  unreadStyle: "count" | "dot";
  /** Empty: accent on the badge, white on the launcher. */
  unreadColor: string;
  unreadSize: "small" | "medium" | "large";
  /** Badge only: its outline, and the outline's colour (empty: the background). */
  unreadRing: "show" | "hide"; unreadRingColor: string;
  /** Badge only: which corner of the host element, and a nudge in pixels (right, down). */
  unreadCorner: "top-right" | "top-left" | "bottom-right" | "bottom-left";
  unreadOffsetX: number; unreadOffsetY: number;
  /** Category pill colours; an empty catNewColor follows the accent colour. */
  catNewColor: string; catImprovementColor: string; catFixColor: string; catAnnouncementColor: string;
  categoryStyle: "soft" | "solid" | "outline" | "text";
  categoryShape: "round" | "rounded" | "square";
  categoryCase: "upper" | "as-written";
}

export interface Labels {
  title: string; markAllRead: string; readMore: string; showLess: string; empty: string;
  newBadge: string; launcher: string; dismiss: string; view: string;
  previous: string; next: string; allUpdates: string;
  cat_new: string; cat_improvement: string; cat_fix: string; cat_announcement: string;
  /** Missing from older servers' feeds. */
  learnMore?: string; pinned?: string;
}

export interface Entry {
  id: number; title: string; summary: string; body_html: string; category: Category;
  published_at: number; seen: boolean; opened: boolean;
  /** Missing from older servers' feeds. */
  pinned?: boolean;
  /** A button with the update: https://, http:// or a path on this page's site. */
  cta?: { label: string; url: string };
  /** In a collection's feed: the project it's from. */
  project?: { slug: string; name: string };
}

export interface Feed {
  project: { name: string };
  /** The language of the labels and of translated updates; missing from older servers' feeds. */
  locale?: string;
  theme: Theme; labels: Labels; customCss: string;
  entries: Entry[]; unreadCount: number;
  /** On plans that show it: where "Powered by Changelog Alert" links to. */
  poweredBy?: string;
}

/** Values the host app sends about its user, for updates meant for some users only. */
export type Attributes = Record<string, string | number | boolean | string[]>;

export interface UserIdentity {
  id: string;
  /** HMAC-SHA256(identity secret, id), from your server. */
  hash?: string;
  /** An object, or the exact JSON text your server signed. */
  attributes?: Attributes | string;
  /** HMAC-SHA256(identity secret, id + "\n" + attributes text), from your server. */
  attributesHash?: string;
}

export interface Options {
  /** A project's public key (pk_…), or a collection's (ck_…) to show several projects in one list. */
  project: string;
  variant?: Variant;
  /** Element or selector: anchor for "badge", container for "inline"; for "banner" and "toast", optional: an element that opens the full list. */
  target?: string | Element;
  user?: UserIdentity;
  /** For visitors your app hasn't identified: attributes (unsigned) such as { locale: "es" }. */
  attributes?: Attributes | string;
  /**
   * The language to show, such as "es" or "pt-BR", if the project has it.
   * Without it: the user's "locale" attribute, then the page's lang, then the browser's languages.
   */
  locale?: string;
  /** Base URL of the Changelog Alert server; defaults to where widget.js came from. */
  apiBase?: string;
  limit?: number;
  /** Overrides the project's position setting. */
  position?: Theme["position"];
  /** Overrides the project's unread indicator setting. */
  unreadStyle?: Theme["unreadStyle"];
  /** Overrides the project's light, dark or auto setting, e.g. to follow your app's own dark mode. */
  colorScheme?: Theme["colorScheme"];
  onReady?: (w: PublicWidget) => void;
  onUnreadChange?: (count: number) => void;
  /** Dashboard preview: fetch from a same-origin admin endpoint and never record views. */
  preview?: { feedUrl: string };
}

export type WidgetEvent = "ready" | "unread" | "open" | "close" | "entry:open" | "entry:click" | "error";

export interface PublicWidget {
  readonly unreadCount: number;
  open(): void;
  close(): void;
  toggle(): void;
  refresh(): Promise<void>;
  markAllRead(): void;
  identify(user: UserIdentity | null): Promise<void>;
  /** Shows another language (null: as without the locale option), e.g. when the app's language changes. */
  setLocale(locale: string | null): Promise<void>;
  /** Light, dark or auto, e.g. when your app's dark mode changes (null: the project's setting). */
  setColorScheme(scheme: Theme["colorScheme"] | null): void;
  on(event: WidgetEvent, fn: (detail?: unknown) => void): () => void;
  destroy(): void;
  /** Preview helpers used by the dashboard. */
  setTheme(theme: Partial<Theme>): void;
  setLabels(labels: Partial<Labels>): void;
  setCustomCss(css: string): void;
}
