import type { Attributes, Entry, Feed, UserIdentity } from "./types";

const ANON_KEY = "cla_anon_id";
let memoryAnon: string | null = null;

/** Random, per-browser id for visitors your app hasn't identified. Not linked to anything else. */
export function anonymousId(): string {
  try {
    const existing = localStorage.getItem(ANON_KEY);
    if (existing && /^[A-Za-z0-9_-]{16,64}$/.test(existing)) return existing;
  } catch { /* storage blocked */ }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  try { localStorage.setItem(ANON_KEY, id); } catch { memoryAnon ??= id; return memoryAnon; }
  return id;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) { super(`${status} ${code}`); }
}

/** The page's language and the browser's, best first, for the server to pick from. */
export function pageLocales(): string[] {
  const out: string[] = [];
  const add = (l: string | undefined | null) => { const t = (l ?? "").trim(); if (t && t.length <= 35 && !out.includes(t)) out.push(t); };
  add(document.documentElement.lang);
  try { for (const l of navigator.languages ?? []) add(l); } catch { /* none */ }
  add(navigator.language);
  return out.slice(0, 10);
}

export class Api {
  constructor(private base: string, private key: string, private user: UserIdentity | undefined, private preview?: { feedUrl: string },
    private anonymousAttributes?: Attributes | string, private locale?: string) {}

  setUser(user: UserIdentity | undefined) { this.user = user; }
  setLocale(locale: string | undefined) { this.locale = locale; }

  private identity() {
    const u = this.user;
    const who = u ? { user: { id: String(u.id), ...(u.hash ? { hash: u.hash } : {}) } } : { anonymousId: anonymousId() };
    const attributes = u ? u.attributes : this.anonymousAttributes;
    return {
      ...who,
      ...(attributes !== undefined && attributes !== null ? { attributes } : {}),
      ...(u?.attributesHash ? { attributesHash: u.attributesHash } : {}),
    };
  }

  private async post<T>(action: string, body: object, keepalive = false): Promise<T> {
    const res = await fetch(`${this.base}/api/v1/widget/${encodeURIComponent(this.key)}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...this.identity(), ...body }),
      credentials: "omit",
      mode: "cors",
      keepalive,
    });
    if (!res.ok) {
      let code = "error";
      try { code = ((await res.json()) as { error?: string }).error ?? code; } catch { /* ignore */ }
      throw new ApiError(res.status, code);
    }
    return (await res.json()) as T;
  }

  async feed(limit: number): Promise<Feed> {
    if (this.preview) {
      const url = this.locale ? `${this.preview.feedUrl}${this.preview.feedUrl.includes("?") ? "&" : "?"}locale=${encodeURIComponent(this.locale)}` : this.preview.feedUrl;
      const res = await fetch(url, { credentials: "same-origin" });
      if (!res.ok) throw new ApiError(res.status, "preview_failed");
      return (await res.json()) as Feed;
    }
    return this.post<Feed>("feed", { limit, ...(this.locale ? { locale: this.locale.slice(0, 35) } : {}), locales: pageLocales() });
  }

  async views(ids: number[] | "all", kind: "seen" | "opened" | "clicked"): Promise<void> {
    if (this.preview) return;
    await this.post("views", { ids, kind }, true);
  }
}

export function isEntry(e: unknown): e is Entry {
  const x = e as Entry;
  return !!x && typeof x.id === "number" && typeof x.title === "string" && typeof x.body_html === "string";
}
