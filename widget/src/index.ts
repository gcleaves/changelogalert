import type { Options, PublicWidget, Variant } from "./types";
import { Widget } from "./widget";

/**
 * Entry point. Supports three ways of embedding:
 *  1. <script src=".../widget.js" data-project="pk_…" data-variant="…">
 *  2. A command queue set up before the script loads: ChangelogAlert("init", {...})
 *  3. ChangelogAlert.init({...}) once loaded; returns the widget instance.
 */

type Command = [string, ...unknown[]];
interface Stub { (...args: unknown[]): unknown; q?: ArrayLike<unknown>[] }
interface Api {
  (cmd: string, ...args: unknown[]): unknown;
  init(opts: Options): PublicWidget | null;
  instances: PublicWidget[];
  version: string;
  __real: true;
}

declare global {
  interface Window { ChangelogAlert?: Stub | Api }
}

const VERSION = "1.0.0";

const current = document.currentScript as HTMLScriptElement | null;
const scriptOrigin = current?.src ? new URL(current.src, location.href).origin : location.origin;

function init(opts: Options): PublicWidget | null {
  if (!opts || typeof opts.project !== "string" || !/^(pk|ck)_[A-Za-z0-9_-]{10,64}$/.test(opts.project)) {
    console.warn("[ChangelogAlert] init() needs { project: 'pk_…' } (a project's key) or 'ck_…' (a collection's)");
    return null;
  }
  const start = (): PublicWidget | null => {
    try {
      const base = (opts.apiBase ?? scriptOrigin).replace(/\/+$/, "");
      const w = new Widget(opts, base);
      api.instances.push(w);
      return w;
    } catch (err) {
      console.warn(err instanceof Error ? err.message : err);
      return null;
    }
  };
  if (document.body) return start();
  // Called from <head> before <body> exists: defer, but still hand back a usable proxy.
  let real: PublicWidget | null = null;
  const pending: ((w: PublicWidget) => void)[] = [];
  document.addEventListener("DOMContentLoaded", () => { real = start(); if (real) pending.forEach((fn) => fn(real!)); }, { once: true });
  const later = (fn: (w: PublicWidget) => void): void => { if (real) fn(real); else pending.push(fn); };
  return {
    get unreadCount() { return real?.unreadCount ?? 0; },
    open: () => later((w) => w.open()),
    close: () => later((w) => w.close()),
    toggle: () => later((w) => w.toggle()),
    refresh: async () => later((w) => void w.refresh()),
    markAllRead: () => later((w) => w.markAllRead()),
    identify: async (u) => later((w) => void w.identify(u)),
    setLocale: async (l) => later((w) => void w.setLocale(l)),
    setColorScheme: (s) => later((w) => w.setColorScheme(s)),
    on: (ev, fn) => { let off = () => {}; later((w) => { off = w.on(ev, fn); }); return () => off(); },
    destroy: () => later((w) => w.destroy()),
    setTheme: (t) => later((w) => w.setTheme(t)),
    setLabels: (l) => later((w) => w.setLabels(l)),
    setCustomCss: (c) => later((w) => w.setCustomCss(c)),
  };
}

function run(cmd: Command): unknown {
  const [name, ...args] = cmd;
  if (name === "init") return init(args[0] as Options);
  console.warn(`[ChangelogAlert] unknown command "${String(name)}"`);
  return undefined;
}

const existing = window.ChangelogAlert;
const api: Api = Object.assign((cmd: string, ...args: unknown[]) => run([cmd, ...args]), {
  init,
  instances: existing && "__real" in existing ? existing.instances : [],
  version: VERSION,
  __real: true as const,
});

/** Initialise from data-* attributes on script tags (each tag once). */
function fromScriptTags(): void {
  document.querySelectorAll<HTMLScriptElement>("script[data-project]:not([data-cla-init])").forEach((s) => {
    if (!/\/widget\.js(\?|#|$)/.test(s.src)) return;
    s.setAttribute("data-cla-init", "");
    const d = s.dataset;
    const userId = d.userId;
    init({
      project: d.project ?? "",
      variant: d.variant as Variant | undefined,
      target: d.target,
      apiBase: d.api ?? new URL(s.src, location.href).origin,
      // Attributes stay as written: the exact JSON text the host's server signed.
      user: userId ? { id: userId, hash: d.userHash, attributes: d.userAttributes, attributesHash: d.userAttributesHash } : undefined,
      attributes: d.attributes,
      locale: d.locale,
      position: d.position as Options["position"],
      unreadStyle: d.unreadStyle === "dot" || d.unreadStyle === "count" ? d.unreadStyle : undefined,
      colorScheme: d.colorScheme === "light" || d.colorScheme === "dark" || d.colorScheme === "auto" ? d.colorScheme : undefined,
    });
  });
}

if (!existing || !("__real" in existing)) {
  const queued = (existing as Stub | undefined)?.q ?? [];
  window.ChangelogAlert = api;
  for (const args of Array.from(queued)) run(Array.from(args) as Command);
}
fromScriptTags();
