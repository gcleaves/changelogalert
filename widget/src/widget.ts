import { Api, ApiError, isEntry } from "./api";
import { sanitizeToFragment } from "./sanitize";
import { BASE_CSS, themeCss } from "./styles";
import type { Entry, Feed, Labels, Options, PublicWidget, Theme, UserIdentity, Variant, WidgetEvent } from "./types";

const VARIANTS: Variant[] = ["launcher", "badge", "toast", "banner", "inline"];
/** Call-to-action links the widget will follow: http(s), or a path on the host site (not "//host"). */
const CTA_URL = /^(https?:\/\/[^\s\\]+|\/(?![/\\])[^\s\\]*)$/i;
const POLL_MS = 5 * 60_000;

/* ------------------------------------------------------------ DOM utils -- */

type Child = Node | string | null | undefined | false;

/** Creates an element. Text is always set as text, never parsed as HTML. */
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { class?: string; attrs?: Record<string, string>; on?: Record<string, (e: Event) => void> } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props.class) el.className = props.class;
  for (const [k, v] of Object.entries(props.attrs ?? {})) el.setAttribute(k, v);
  for (const [k, fn] of Object.entries(props.on ?? {})) el.addEventListener(k, fn);
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return el;
}

const ICONS = {
  close: "M6 6l12 12M18 6L6 18",
  prev: "M15 18l-6-6 6-6",
  next: "M9 18l6-6-6-6",
  gift: "M20 12v9H4v-9M2 7h20v5H2zM12 22V7M12 7H7.5a2.5 2.5 0 010-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 000-5C13 2 12 7 12 7z",
};
function icon(name: keyof typeof ICONS): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", ICONS[name]);
  svg.appendChild(path);
  return svg;
}

function resolveTarget(t: string | Element | undefined): Element | null {
  if (!t) return null;
  if (typeof t !== "string") return t;
  try { return document.querySelector(t); } catch { return null; }
}

const supportsAdopted = typeof CSSStyleSheet !== "undefined" && "replaceSync" in CSSStyleSheet.prototype && "adoptedStyleSheets" in Document.prototype;

/* --------------------------------------------------------------- widget -- */

export class Widget implements PublicWidget {
  private api: Api;
  private variant: Variant;
  private host: HTMLElement;
  private shadow: ShadowRoot;
  private root: HTMLDivElement;
  private sheets: { base?: CSSStyleSheet; theme?: CSSStyleSheet; custom?: CSSStyleSheet } = {};
  private styleEls: { theme?: HTMLStyleElement; custom?: HTMLStyleElement } = {};

  private feed: Feed | null = null;
  private entries: Entry[] = [];
  private theme!: Theme;
  private labels!: Labels;
  private customCss = "";

  private isOpen = false;
  private expanded = new Set<number>();
  /** A collection's list, showing one project's updates (by slug); null: all. */
  private projectFilter: string | null = null;
  private dismissed = new Set<number>();
  private entryEls = new Map<number, HTMLLIElement>();
  private pendingSeen = new Set<number>();
  private pendingOpened = new Set<number>();
  private flushTimer: number | undefined;
  private observer: IntersectionObserver | undefined;
  private listeners = new Map<WidgetEvent, Set<(d?: unknown) => void>>();
  private cleanup: (() => void)[] = [];
  private lastFetch = 0;
  private destroyed = false;
  private returnFocus: HTMLElement | null = null;

  // variant-specific nodes
  private launcherCount?: HTMLSpanElement;
  private launcherBtn?: HTMLButtonElement;
  private dot?: HTMLDivElement;
  private anchor?: Element | null;
  private panel?: HTMLDivElement;
  private floatLayer?: HTMLDivElement;

  constructor(private opts: Options, private apiBase: string) {
    this.variant = VARIANTS.includes(opts.variant as Variant) ? (opts.variant as Variant) : "launcher";
    this.api = new Api(apiBase, opts.project, opts.user, opts.preview, opts.attributes, typeof opts.locale === "string" ? opts.locale : undefined);

    this.host = document.createElement("div");
    this.host.setAttribute("data-changelog-alert", this.variant);
    this.shadow = this.host.attachShadow({ mode: "open" });
    this.root = h("div", { class: "cla-root", attrs: { "data-variant": this.variant } });
    this.applyBaseStyles();
    this.shadow.appendChild(this.root);

    if (this.variant === "inline") {
      const target = resolveTarget(opts.target);
      if (!target) throw new Error(`[ChangelogAlert] inline variant needs a target element (got ${String(opts.target)})`);
      target.appendChild(this.host);
    } else {
      document.body.appendChild(this.host);
      // Banner and toast go away once everything is seen: an element of the host page can open the full list.
      if ((this.variant === "banner" || this.variant === "toast") && opts.target) this.bindListTrigger();
    }

    const onVisible = () => {
      if (document.visibilityState === "visible" && Date.now() - this.lastFetch > 60_000) void this.refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    const poll = window.setInterval(() => { if (document.visibilityState === "visible") void this.refresh(); }, POLL_MS);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && this.isOpen) this.close(); };
    document.addEventListener("keydown", onKey);
    const flushOnHide = () => { if (document.visibilityState === "hidden") this.flush(); };
    document.addEventListener("visibilitychange", flushOnHide);
    this.cleanup.push(
      () => document.removeEventListener("visibilitychange", onVisible),
      () => document.removeEventListener("visibilitychange", flushOnHide),
      () => document.removeEventListener("keydown", onKey),
      () => clearInterval(poll),
    );

    void this.refresh().then(() => {
      if (this.destroyed) return;
      this.emit("ready");
      opts.onReady?.(this);
    });
  }

  /* ------------------------------------------------------ public API -- */

  get unreadCount(): number {
    return this.entries.filter((e) => !e.seen).length;
  }

  on(event: WidgetEvent, fn: (d?: unknown) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  async refresh(): Promise<void> {
    this.lastFetch = Date.now();
    try {
      const feed = await this.api.feed(Math.min(Math.max(this.opts.limit ?? 20, 1), 50));
      if (this.destroyed) return;
      this.feed = feed;
      this.entries = Array.isArray(feed.entries) ? feed.entries.filter(isEntry) : [];
      // Keep optimistic local state for views not yet flushed.
      for (const e of this.entries) {
        if (this.pendingSeen.has(e.id) || this.pendingOpened.has(e.id)) e.seen = true;
      }
      this.theme = feed.theme;
      this.labels = feed.labels;
      // Screen readers and hyphenation follow the language shown, not the host page's.
      if (typeof feed.locale === "string") this.root.setAttribute("lang", feed.locale); else this.root.removeAttribute("lang");
      this.customCss = typeof feed.customCss === "string" ? feed.customCss : "";
      this.applyThemeStyles();
      this.render();
    } catch (err) {
      this.reportError(err);
    }
  }

  open(): void {
    if (this.variant === "inline") { this.host.scrollIntoView({ behavior: "smooth", block: "start" }); return; }
    if (this.isOpen || !this.feed) return;
    this.isOpen = true;
    this.returnFocus = this.focusedElement();
    this.openPanel();
    this.emit("open");
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.observer?.disconnect();
    this.panel?.remove();
    this.panel = undefined;
    this.flush();
    // Banner and toast show the newest unseen update: drop what the list just showed.
    if (this.variant === "banner" || this.variant === "toast") this.render();
    this.updateUnread();
    this.emit("close");
    const back = this.returnFocus?.isConnected ? this.returnFocus : this.fallbackFocus();
    back?.focus({ preventScroll: true });
  }

  toggle(): void {
    if (this.isOpen) this.close(); else this.open();
  }

  markAllRead(): void {
    for (const e of this.entries) e.seen = true;
    for (const li of this.entryEls.values()) li.classList.remove("cla-unread");
    this.updateUnread();
    void this.api.views("all", "seen").catch((e) => this.reportError(e));
  }

  async identify(user: UserIdentity | null): Promise<void> {
    this.flush();
    this.api.setUser(user ?? undefined);
    this.dismissed.clear();
    await this.refresh();
  }

  setColorScheme(scheme: Theme["colorScheme"] | null): void {
    this.opts.colorScheme = scheme === "light" || scheme === "dark" || scheme === "auto" ? scheme : undefined;
    this.applyThemeStyles();
  }

  async setLocale(locale: string | null): Promise<void> {
    this.api.setLocale(locale ?? undefined);
    await this.refresh();
  }

  destroy(): void {
    this.flush();
    this.destroyed = true;
    this.observer?.disconnect();
    clearTimeout(this.flushTimer);
    for (const fn of this.cleanup) fn();
    this.anchor?.removeAttribute("data-cla-unread");
    this.host.remove();
    this.listeners.clear();
  }

  setTheme(theme: Partial<Theme>): void {
    this.theme = { ...this.theme, ...theme };
    this.applyThemeStyles();
    if (theme.position) this.render();
    else { this.updateUnread(); this.placeDot(); }
  }

  setLabels(labels: Partial<Labels>): void {
    this.labels = { ...this.labels, ...labels };
    this.render();
  }

  setCustomCss(css: string): void {
    this.customCss = css;
    this.applyThemeStyles();
  }

  /* ---------------------------------------------------------- styles -- */

  private applyBaseStyles(): void {
    if (supportsAdopted) {
      this.sheets.base = new CSSStyleSheet();
      this.sheets.base.replaceSync(BASE_CSS);
      this.sheets.theme = new CSSStyleSheet();
      this.sheets.custom = new CSSStyleSheet();
      this.shadow.adoptedStyleSheets = [this.sheets.base, this.sheets.theme, this.sheets.custom];
    } else {
      const base = document.createElement("style");
      base.textContent = BASE_CSS;
      this.styleEls.theme = document.createElement("style");
      this.styleEls.custom = document.createElement("style");
      this.shadow.append(base, this.styleEls.theme, this.styleEls.custom);
    }
  }

  private applyThemeStyles(): void {
    if (!this.theme) return;
    const theme = themeCss(this.opts.colorScheme ? { ...this.theme, colorScheme: this.opts.colorScheme } : this.theme);
    // Custom CSS is only ever handed to the CSS parser, never to an HTML parser.
    if (this.sheets.theme && this.sheets.custom) {
      this.sheets.theme.replaceSync(theme);
      try { this.sheets.custom.replaceSync(this.customCss); } catch { this.sheets.custom.replaceSync(""); }
    } else {
      this.styleEls.theme!.textContent = theme;
      this.styleEls.custom!.textContent = this.customCss;
    }
  }

  /* --------------------------------------------------------- tracking -- */

  private queueView(id: number, kind: "seen" | "opened"): void {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return;
    if (kind === "opened") {
      if (entry.opened) return;
      entry.opened = true;
      this.pendingOpened.add(id);
    } else {
      if (entry.seen) return;
      this.pendingSeen.add(id);
    }
    entry.seen = true;
    this.updateUnread();
    clearTimeout(this.flushTimer);
    this.flushTimer = window.setTimeout(() => this.flush(), 800);
  }

  private flush(): void {
    clearTimeout(this.flushTimer);
    const opened = [...this.pendingOpened];
    const seen = [...this.pendingSeen].filter((id) => !this.pendingOpened.has(id));
    this.pendingOpened.clear();
    this.pendingSeen.clear();
    if (opened.length) void this.api.views(opened, "opened").catch((e) => this.reportError(e));
    if (seen.length) void this.api.views(seen, "seen").catch((e) => this.reportError(e));
  }

  private updateUnread(): void {
    const n = this.unreadCount;
    const dot = this.unreadStyle() === "dot";
    if (this.launcherCount) {
      this.launcherCount.textContent = dot ? "" : String(n);
      this.launcherCount.classList.toggle("cla-only-dot", dot);
      this.launcherCount.hidden = n === 0;
      this.launcherBtn?.setAttribute("aria-label", n ? `${this.labels.launcher} (${n} ${this.labels.newBadge.toLowerCase()})` : this.labels.launcher);
    }
    if (this.dot) {
      this.dot.textContent = dot ? "" : n > 9 ? "9+" : String(n);
      this.dot.classList.toggle("cla-only-dot", dot);
      this.dot.hidden = n === 0;
    }
    if (this.anchor) {
      if (n) this.anchor.setAttribute("data-cla-unread", String(n)); else this.anchor.removeAttribute("data-cla-unread");
    }
    this.emit("unread", n);
    this.opts.onUnreadChange?.(n);
  }

  /* -------------------------------------------------------- rendering -- */

  /** Feeds from servers without the setting have no unreadStyle: show the count, as before. */
  private unreadStyle(): Theme["unreadStyle"] {
    return (this.opts.unreadStyle ?? this.theme?.unreadStyle) === "dot" ? "dot" : "count";
  }

  private position(): Theme["position"] {
    return this.opts.position ?? this.theme.position;
  }

  private render(): void {
    const wasOpen = this.isOpen;
    this.observer?.disconnect();
    this.entryEls.clear();
    this.root.replaceChildren();
    this.panel = undefined;
    this.launcherBtn = this.launcherCount = undefined;
    this.dot?.remove();
    this.dot = undefined;
    this.floatLayer = undefined;

    switch (this.variant) {
      case "launcher": this.renderLauncher(); break;
      case "badge": this.renderBadge(); break;
      case "toast": this.renderToast(); break;
      case "banner": this.renderBanner(); break;
      case "inline": this.renderInline(); break;
    }
    if (wasOpen && this.variant !== "inline") this.openPanel();
    this.updateUnread();
  }

  private categoryLabel(e: Entry): string {
    const key = `cat_${e.category}` as keyof Labels;
    return this.labels[key] ?? e.category;
  }

  /**
   * Dates in the language shown; in the browser's own variant of it if it has
   * one (en-GB's day-month order for "en"), else the browser's language.
   */
  private formatDate(ms: number): string {
    const shown = this.feed?.locale;
    const browser = typeof navigator !== "undefined" ? navigator.language : undefined;
    const same = shown && browser && browser.split("-")[0]!.toLowerCase() === shown.split("-")[0]!.toLowerCase();
    const locale = shown ? (same && !shown.includes("-") ? browser : shown) : undefined;
    const opts = { year: "numeric", month: "short", day: "numeric" } as const;
    try { return new Date(ms).toLocaleDateString(locale, opts); } catch {
      try { return new Date(ms).toLocaleDateString(undefined, opts); } catch { return ""; }
    }
  }

  /** One entry: summary always visible, full description expands in place. */
  private entryEl(e: Entry, opts: { expandable?: boolean; startExpanded?: boolean } = {}): HTMLLIElement {
    const expandable = opts.expandable !== false && e.body_html.trim() !== "";
    const titleId = `cla-t-${e.id}-${Math.random().toString(36).slice(2, 8)}`;
    const li = h("li", { class: `cla-entry${e.seen ? "" : " cla-unread"}`, attrs: { "data-entry-id": String(e.id), "aria-labelledby": titleId } },
      h("div", { class: "cla-meta" },
        e.project ? h("span", { class: "cla-project" }, e.project.name) : null,
        h("span", { class: `cla-cat cla-cat-${e.category}` }, this.categoryLabel(e)),
        h("time", { attrs: { datetime: new Date(e.published_at).toISOString() } }, this.formatDate(e.published_at)),
        e.pinned ? h("span", { class: "cla-pin" }, this.labels.pinned || "Pinned") : null,
      ),
      h("h3", { class: "cla-entry-title", attrs: { id: titleId } }, e.title),
      e.summary ? h("p", { class: "cla-summary" }, e.summary) : null,
    );
    const cta = this.ctaEl(e);
    if (expandable) {
      const body = h("div", { class: "cla-body" });
      body.hidden = true;
      const btn = h("button", { class: "cla-text-btn cla-toggle", attrs: { type: "button", "aria-expanded": "false" } }, this.labels.readMore);
      const set = (open: boolean) => {
        if (open && !body.hasChildNodes()) body.appendChild(sanitizeToFragment(e.body_html));
        body.hidden = !open;
        btn.textContent = open ? this.labels.showLess : this.labels.readMore;
        btn.setAttribute("aria-expanded", String(open));
        if (open) { this.expanded.add(e.id); this.queueView(e.id, "opened"); this.emit("entry:open", { id: e.id }); }
        else this.expanded.delete(e.id);
      };
      btn.addEventListener("click", () => set(body.hidden !== false));
      li.append(body, ...(cta ? [cta] : []), btn);
      if (opts.startExpanded || this.expanded.has(e.id)) set(true);
    } else if (cta) li.append(cta);
    this.entryEls.set(e.id, li);
    return li;
  }

  /**
   * The update's button. Links to another site open in a new tab; a path
   * ("/settings") is a page of the host app, opened in place. The click is
   * recorded at once, with keepalive, so leaving the page doesn't lose it.
   */
  private ctaEl(e: Entry): HTMLAnchorElement | null {
    const url = e.cta?.url;
    if (typeof url !== "string" || !CTA_URL.test(url)) return null;
    let external = false;
    try { external = new URL(url, location.href).origin !== location.origin; } catch { return null; }
    const a = h("a", {
      class: "cla-cta",
      attrs: { href: url, ...(external ? { target: "_blank", rel: "noopener noreferrer" } : {}) },
      on: { click: () => { void this.api.views([e.id], "clicked").catch((err) => this.reportError(err)); this.emit("entry:click", { id: e.id, url }); } },
    }, e.cta!.label || this.labels.learnMore || "Learn more");
    return a as HTMLAnchorElement;
  }

  /** A collection's projects, in the order they first appear, when there are several. */
  private projects(): { slug: string; name: string }[] {
    const seen = new Map<string, string>();
    for (const e of this.entries) if (e.project && !seen.has(e.project.slug)) seen.set(e.project.slug, e.project.name);
    return seen.size > 1 ? [...seen].map(([slug, name]) => ({ slug, name })) : [];
  }

  /** Fills a list with the entries the project filter lets through, and the filter itself for a collection. */
  private fillList(list: HTMLUListElement): void {
    const projects = this.projects();
    if (!projects.some((p) => p.slug === this.projectFilter)) this.projectFilter = null;
    list.replaceChildren();
    if (projects.length) {
      const chip = (slug: string | null, name: string) => h("button", {
        class: `cla-chip${this.projectFilter === slug ? " cla-chip-on" : ""}`,
        attrs: { type: "button", "aria-pressed": String(this.projectFilter === slug) },
        on: {
          click: () => {
            this.projectFilter = slug;
            this.observer?.disconnect();
            this.fillList(list);
            for (const li of list.querySelectorAll<HTMLLIElement>(".cla-entry.cla-unread")) this.observer?.observe(li);
            (list.querySelector<HTMLElement>(".cla-chip-on"))?.focus();
          },
        },
      }, name);
      list.appendChild(h("li", { class: "cla-filter", attrs: { role: "group", "aria-label": this.labels.title } },
        chip(null, this.labels.allUpdates || "All updates"), ...projects.map((p) => chip(p.slug, p.name))));
    }
    const shown = this.projectFilter === null ? this.entries : this.entries.filter((e) => e.project?.slug === this.projectFilter);
    if (shown.length === 0) list.appendChild(h("li", { class: "cla-empty" }, this.labels.empty));
    for (const e of shown) list.appendChild(this.entryEl(e));
  }

  private listEl(observeRoot: Element | null): HTMLUListElement {
    const list = h("ul", { class: "cla-list" });
    this.fillList(list);
    if (this.entries.length === 0) return list;
    // An entry counts as seen once most of it has actually been on screen.
    this.observer = new IntersectionObserver((records) => {
      for (const r of records) {
        if (!r.isIntersecting) continue;
        const id = Number((r.target as HTMLElement).dataset.entryId);
        this.queueView(id, "seen");
        this.observer?.unobserve(r.target);
      }
    }, { root: observeRoot, threshold: 0.6 });
    for (const li of list.querySelectorAll<HTMLLIElement>(".cla-entry.cla-unread")) this.observer.observe(li);
    return list;
  }

  private panelHeader(onClose: () => void): HTMLDivElement {
    return h("div", { class: "cla-head" },
      h("h2", { class: "cla-title", attrs: { tabindex: "-1" } }, this.labels.title),
      h("button", { class: "cla-text-btn", attrs: { type: "button" }, on: { click: () => this.markAllRead() } }, this.labels.markAllRead),
      h("button", { class: "cla-icon-btn", attrs: { type: "button", "aria-label": this.labels.dismiss }, on: { click: onClose } }, icon("close")),
    );
  }

  /** Drawer for launcher/toast/banner, popover for badge. */
  private openPanel(): void {
    const isPopover = this.variant === "badge";
    const side = this.position().endsWith("left") ? "left" : "right";
    const panel = h("div", {
      class: `cla-panel ${isPopover ? "cla-popover" : `cla-drawer cla-side-${side}`}`,
      attrs: { role: "dialog", "aria-label": this.labels.title },
    });
    panel.appendChild(this.panelHeader(() => this.close()));
    const list = this.listEl(null);
    panel.appendChild(list);
    const powered = this.poweredBy();
    if (powered) panel.appendChild(powered);
    this.root.appendChild(panel);
    this.panel = panel;
    // Re-root the observer on the scroll container now it exists.
    this.observer?.disconnect();
    this.observer = new IntersectionObserver((records) => {
      for (const r of records) {
        if (!r.isIntersecting) continue;
        this.queueView(Number((r.target as HTMLElement).dataset.entryId), "seen");
        this.observer?.unobserve(r.target);
      }
    }, { root: list, threshold: 0.6 });
    for (const li of list.querySelectorAll<HTMLLIElement>(".cla-entry.cla-unread")) this.observer.observe(li);
    if (isPopover) this.positionPopover();
    (panel.querySelector(".cla-title") as HTMLElement | null)?.focus({ preventScroll: true });
  }

  private renderLauncher(): void {
    const count = h("span", { class: "cla-count" });
    const btn = h("button", { class: "cla-launcher", attrs: { type: "button", "aria-haspopup": "dialog" }, on: { click: () => this.toggle() } },
      icon("gift"), h("span", {}, this.labels.launcher), count);
    this.launcherBtn = btn;
    this.launcherCount = count;
    this.root.appendChild(h("div", { class: `cla-float cla-pos-${this.position()}` }, btn));
  }

  private renderBadge(): void {
    const attach = (anchor: Element) => {
      this.anchor = anchor;
      this.dot = h("div", { class: "cla-dot", attrs: { "aria-hidden": "true" } });
      this.root.appendChild(this.dot);
      if (!anchor.hasAttribute("aria-haspopup")) anchor.setAttribute("aria-haspopup", "dialog");
      this.placeDot();
      this.updateUnread();
    };
    if (this.anchor && document.contains(this.anchor)) return attach(this.anchor);
    this.whenTarget((el) => attach(this.bindAnchor(el)));
  }

  /** Calls `fn` with the target element; single-page apps often render it after us, so wait up to 30 s. */
  private whenTarget(fn: (el: Element) => void): void {
    const found = resolveTarget(this.opts.target);
    if (found) return fn(found);
    const mo = new MutationObserver(() => {
      const el = resolveTarget(this.opts.target);
      if (el) { mo.disconnect(); clearTimeout(stop); fn(el); }
    });
    mo.observe(document.body, { childList: true, subtree: true });
    const stop = window.setTimeout(() => mo.disconnect(), 30_000);
    this.cleanup.push(() => { mo.disconnect(); clearTimeout(stop); });
  }

  /** Banner and toast: the host page's own element (a "What's new" link) opens the full list in a drawer. */
  private bindListTrigger(): void {
    this.whenTarget((el) => {
      this.anchor = el;
      if (!el.hasAttribute("aria-haspopup")) el.setAttribute("aria-haspopup", "dialog");
      if (this.unreadCount) el.setAttribute("data-cla-unread", String(this.unreadCount));
      const onClick = (ev: Event) => { ev.preventDefault(); this.toggle(); };
      el.addEventListener("click", onClick);
      this.cleanup.push(() => el.removeEventListener("click", onClick));
    });
  }

  private bindAnchor(el: Element): Element {
    const onClick = (ev: Event) => { ev.preventDefault(); this.toggle(); };
    const onOutside = (ev: PointerEvent) => {
      if (!this.isOpen) return;
      const path = ev.composedPath();
      if (!path.includes(this.host) && !path.includes(el)) this.close();
    };
    let raf = 0;
    const reposition = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => { this.placeDot(); if (this.isOpen) this.positionPopover(); });
    };
    el.addEventListener("click", onClick);
    document.addEventListener("pointerdown", onOutside, true);
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    const ro = new ResizeObserver(reposition);
    ro.observe(el);
    this.cleanup.push(() => {
      el.removeEventListener("click", onClick);
      document.removeEventListener("pointerdown", onOutside, true);
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
      ro.disconnect();
      cancelAnimationFrame(raf);
    });
    return el;
  }

  private placeDot(): void {
    if (!this.dot || !this.anchor) return;
    const r = this.anchor.getBoundingClientRect();
    const corner = this.theme?.unreadCorner ?? "top-right";
    const nudge = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(-24, Math.min(24, Math.round(v))) : 0);
    // The indicator is centred on a point 4px inside the chosen corner, then nudged.
    const x = (corner.endsWith("left") ? r.left + 4 : r.right - 4) + nudge(this.theme?.unreadOffsetX);
    const y = (corner.startsWith("bottom") ? r.bottom - 4 : r.top + 4) + nudge(this.theme?.unreadOffsetY);
    this.dot.style.left = `${Math.round(x)}px`;
    this.dot.style.top = `${Math.round(y)}px`;
    this.dot.style.visibility = r.width || r.height ? "visible" : "hidden";
  }

  private positionPopover(): void {
    if (!this.panel || !this.anchor) return;
    const r = this.anchor.getBoundingClientRect();
    const w = this.panel.offsetWidth;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    let left = r.left + r.width / 2 > vw / 2 ? r.right - w : r.left;
    left = Math.max(8, Math.min(left, vw - w - 8));
    const below = r.bottom + 8;
    const spaceBelow = vh - below;
    if (spaceBelow < 240 && r.top > spaceBelow) {
      this.panel.style.top = "";
      this.panel.style.bottom = `${Math.round(vh - r.top + 8)}px`;
    } else {
      this.panel.style.bottom = "";
      this.panel.style.top = `${Math.round(below)}px`;
    }
    this.panel.style.left = `${Math.round(left)}px`;
  }

  private newestUnseen(): Entry | undefined {
    return this.entries.find((e) => !e.seen && !this.dismissed.has(e.id));
  }

  private renderToast(): void {
    const e = this.newestUnseen();
    if (!e) return;
    const more = this.entries.filter((x) => !x.seen && x.id !== e.id).length;
    const dismiss = () => { this.dismissed.add(e.id); this.queueView(e.id, "seen"); this.render(); };
    const li = this.entryEl(e);
    li.appendChild(h("button", { class: "cla-icon-btn cla-toast-close", attrs: { type: "button", "aria-label": this.labels.dismiss }, on: { click: dismiss } }, icon("close")));
    const toast = h("div", { class: "cla-toast", attrs: { role: "status", "aria-live": "polite" } },
      h("ul", { class: "cla-list" }, li),
      h("div", { class: "cla-actions" },
        h("button", { class: "cla-btn", attrs: { type: "button" }, on: { click: dismiss } }, this.labels.dismiss),
        more ? h("button", { class: "cla-text-btn cla-more", attrs: { type: "button" }, on: { click: () => this.open() } }, `+${more} · ${this.labels.title}`) : null,
      ),
    );
    this.floatLayer = h("div", { class: `cla-float cla-pos-${this.position()}` }, toast);
    this.root.appendChild(this.floatLayer);
  }

  /** Unseen updates the banner hasn't been dismissed for, newest first. */
  private bannerQueue(): Entry[] {
    return this.entries.filter((e) => !e.seen && !this.dismissed.has(e.id));
  }

  private renderBanner(): void {
    const queue = this.bannerQueue();
    const e = queue[0];
    if (!e) return;
    const more = queue.length - 1;
    const dismiss = () => { this.dismissed.add(e.id); this.queueView(e.id, "seen"); this.render(); };
    const view = h("button", { class: "cla-btn", attrs: { type: "button", "aria-haspopup": "dialog" }, on: { click: () => this.showModal() } }, this.labels.view);
    if (more) view.setAttribute("aria-label", `${this.labels.view} (${queue.length} ${this.labels.newBadge.toLowerCase()})`);
    const banner = h("div", { class: "cla-banner", attrs: { role: "region", "aria-label": this.labels.title } },
      h("span", { class: `cla-cat cla-cat-${e.category}` }, this.categoryLabel(e)),
      h("span", { class: "cla-banner-text" }, h("strong", {}, e.title), e.summary ? h("span", {}, ` — ${e.summary}`) : null),
      more ? h("span", { class: "cla-banner-more", attrs: { "aria-hidden": "true" } }, `+${more}`) : null,
      view,
      h("button", { class: "cla-icon-btn", attrs: { type: "button", "aria-label": this.labels.dismiss }, on: { click: dismiss } }, icon("close")),
    );
    this.root.appendChild(banner);
  }

  /**
   * The banner's modal: the unseen updates, newest first, one per page, with
   * previous/next (and the arrow keys). Each page shown counts as seen and
   * opened; closing dismisses those, so the banner moves on to any the person
   * didn't page to. "All updates" opens the full list, read ones included.
   */
  private showModal(): void {
    const queue = this.bannerQueue();
    if (queue.length === 0) return;
    let index = 0;
    const shown = new Set<number>();
    const prevFocus = this.focusedElement();

    const list = h("ul", { class: "cla-list" });
    const count = h("span", { class: "cla-pager-count", attrs: { "aria-live": "polite", "aria-atomic": "true" } });
    const prevBtn = h("button", { class: "cla-icon-btn", attrs: { type: "button", "aria-label": this.labels.previous }, on: { click: () => go(-1) } }, icon("prev"));
    const nextBtn = h("button", { class: "cla-icon-btn", attrs: { type: "button", "aria-label": this.labels.next }, on: { click: () => go(1) } }, icon("next"));
    const all = h("button", { class: "cla-text-btn cla-all", attrs: { type: "button", "aria-haspopup": "dialog" }, on: { click: () => { close(); this.open(); } } }, this.labels.allUpdates);
    const modal = h("div", { class: "cla-modal", attrs: { role: "dialog", "aria-modal": "true", tabindex: "-1" } },
      list,
      h("div", { class: "cla-modal-foot" }, queue.length > 1 ? h("div", { class: "cla-pager" }, prevBtn, count, nextBtn) : null, all),
      h("button", { class: "cla-icon-btn cla-modal-close", attrs: { type: "button", "aria-label": this.labels.dismiss }, on: { click: () => close() } }, icon("close")),
    );
    const backdrop = h("div", { class: "cla-backdrop", on: { click: (ev) => { if (ev.target === backdrop) close(); } } }, modal);
    // A fixed height while paging, so previous/next stay put under the pointer.
    if (queue.length > 1) modal.classList.add("cla-modal-paged");

    const show = () => {
      const e = queue[index]!;
      shown.add(e.id);
      this.queueView(e.id, "seen");
      list.replaceChildren(this.entryEl(e, { startExpanded: true }));
      modal.setAttribute("aria-label", e.title);
      modal.scrollTop = list.scrollTop = 0;
      count.textContent = `${index + 1} / ${queue.length}`;
      prevBtn.disabled = index === 0;
      nextBtn.disabled = index === queue.length - 1;
    };
    const go = (step: number) => {
      const to = index + step;
      if (to < 0 || to >= queue.length) return;
      const active = this.shadow.activeElement;
      index = to;
      show();
      // A focused button that just became disabled would drop focus out of the dialog.
      if (active instanceof HTMLButtonElement && active.disabled) (active === prevBtn ? nextBtn : prevBtn).focus();
    };
    const close = () => {
      backdrop.remove();
      document.removeEventListener("keydown", onKey, true);
      for (const id of shown) this.dismissed.add(id);
      this.render();
      // The View button is re-rendered, so fall back to the next banner's button.
      const target = prevFocus?.isConnected ? prevFocus : this.fallbackFocus();
      target?.focus({ preventScroll: true });
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") { ev.stopPropagation(); close(); return; }
      if ((ev.key === "ArrowLeft" || ev.key === "ArrowRight") && !ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && queue.length > 1) {
        ev.preventDefault();
        go(ev.key === "ArrowLeft" ? -1 : 1);
        return;
      }
      if (ev.key !== "Tab") return;
      // aria-modal: keep keyboard focus inside the dialog.
      const items = [...modal.querySelectorAll<HTMLElement>("button:not([disabled]), a[href]")];
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = this.shadow.activeElement;
      if (ev.shiftKey && (active === first || active === modal)) { ev.preventDefault(); last.focus(); }
      else if (!ev.shiftKey && (active === last || !modal.contains(active))) { ev.preventDefault(); first.focus(); }
    };

    show();
    document.addEventListener("keydown", onKey, true);
    this.root.appendChild(backdrop);
    modal.focus();
  }

  private renderInline(): void {
    const box = h("div", { class: "cla-inline" });
    box.appendChild(this.listEl(null));
    const powered = this.poweredBy();
    if (powered) box.appendChild(powered);
    this.root.appendChild(box);
  }

  /** "Powered by Changelog Alert", on plans that show it; https links only. */
  private poweredBy(): HTMLElement | null {
    const url = this.feed?.poweredBy;
    if (typeof url !== "string" || !/^https:\/\//.test(url)) return null;
    return h("div", { class: "cla-powered" },
      h("a", { attrs: { href: url, target: "_blank", rel: "noopener" } }, "Powered by Changelog Alert"));
  }

  /* ----------------------------------------------------------- misc -- */

  /** Where focus goes when the element it came from was re-rendered: the banner or toast button, else the page's own trigger. */
  private fallbackFocus(): HTMLElement | null {
    const own = this.root.querySelector<HTMLElement>(".cla-banner .cla-btn, .cla-toast .cla-btn");
    if (own) return own;
    return this.anchor instanceof HTMLElement && this.anchor.isConnected ? this.anchor : null;
  }

  /** document.activeElement stops at our shadow host; look inside it too. */
  private focusedElement(): HTMLElement | null {
    const active = document.activeElement === this.host ? this.shadow.activeElement : document.activeElement;
    return active instanceof HTMLElement ? active : null;
  }

  private emit(event: WidgetEvent, detail?: unknown): void {
    for (const fn of this.listeners.get(event) ?? []) {
      try { fn(detail); } catch (err) { console.error(err); }
    }
  }

  private warned = new Set<string>();
  private reportError(err: unknown): void {
    const code = err instanceof ApiError ? err.code : "network_error";
    this.emit("error", { code });
    if (this.warned.has(code)) return;
    this.warned.add(code);
    const hints: Record<string, string> = {
      origin_not_allowed: `${location.origin} is not in this project's allowed origins. Add it in the Changelog Alert dashboard (Settings → Security).`,
      unknown_project: `No project or collection has the key "${this.opts.project}". Copy the snippet from the dashboard's Embed tab.`,
      invalid_attributes: "User attributes must be an object (or its JSON text) of up to 20 names (letters, digits, _ . -) with text, number, true/false or list-of-text values.",
      attributes_hash_required: "This project requires identity verification, so attributes must be signed: pass user.attributes as the JSON text your server signed, with user.attributesHash.",
      invalid_attributes_hash: "The attributes hash doesn't match. On your server, compute HMAC-SHA256(identitySecret, userId + \"\\n\" + attributesJson) over the exact text you pass as user.attributes.",
      user_hash_required: "This project requires identity verification: pass user: { id, hash } with a hash computed on your server.",
      invalid_user_hash: "The user hash doesn't match the user id. Compute HMAC-SHA256(userId, identitySecret) on your server.",
      // Browsers hide why a cross-origin request failed, so a blocked origin shows up here.
      network_error: `Couldn't reach ${this.apiBase} from ${location.origin}. If the console shows a CORS error, add ${location.origin} to this project's allowed origins in the dashboard (Settings → Security). If it shows a Content-Security-Policy error, allow ${this.apiBase} in your connect-src.`,
    };
    console.warn(`[ChangelogAlert] ${hints[code] ?? `Request failed (${code}).`}`);
  }
}
