import type { DB } from "../db.js";
import { parseLabels, parseTheme, type Labels, type Theme } from "../content/style.js";
import { randomToken } from "../security/tokens.js";
import { normalizeLocale } from "../content/i18n.js";

interface ProjectRow {
  id: number; tenant_id: number; slug: string; name: string; public_key: string; identity_secret: string;
  require_identity: number; allowed_origins: string; theme: string; labels: string;
  custom_css: string; created_at: number; updated_at: number;
  public_page: number; webhooks: string; webhook_secret: string | null; webhook_status: string | null;
  language: string; languages: string; label_translations: string;
}

/** The outcome of the last publish notification, per webhook. */
export interface WebhookStatus { at: number; entryId: number; results: { host: string; ok: boolean; detail: string }[] }

export interface Project {
  id: number; tenantId: number; slug: string; name: string; publicKey: string; identitySecret: string;
  requireIdentity: boolean; allowedOrigins: string[]; theme: Theme; labels: Labels;
  customCss: string; createdAt: number; updatedAt: number;
  /** A public changelog page and RSS feed. */
  publicPage: boolean;
  /** Where publish notifications go (Slack, Teams, Discord or any https endpoint). */
  webhooks: string[];
  /** Signs notifications to generic webhooks; made when the first webhook is saved. */
  webhookSecret: string | null;
  webhookStatus: WebhookStatus | null;
  /** The language its updates are written in, and its labels' language. */
  language: string;
  /** Other languages, each with translations of updates and its own widget texts. */
  languages: string[];
  /** Widget texts changed per other language (the rest are built in). */
  labelTranslations: Record<string, Partial<Labels>>;
}

function hydrate(r: ProjectRow): Project {
  return {
    id: r.id, tenantId: r.tenant_id, slug: r.slug, name: r.name, publicKey: r.public_key, identitySecret: r.identity_secret,
    requireIdentity: r.require_identity === 1,
    allowedOrigins: safeJson<string[]>(r.allowed_origins, []),
    theme: parseTheme(safeJson(r.theme, {})),
    labels: parseLabels(safeJson(r.labels, {})),
    customCss: r.custom_css, createdAt: r.created_at, updatedAt: r.updated_at,
    publicPage: r.public_page === 1,
    webhooks: safeJson<string[]>(r.webhooks, []).filter((u) => typeof u === "string"),
    webhookSecret: r.webhook_secret,
    webhookStatus: r.webhook_status ? safeJson<WebhookStatus | null>(r.webhook_status, null) : null,
    language: normalizeLocale(r.language) ?? "en",
    languages: safeJson<unknown[]>(r.languages, []).map(normalizeLocale).filter((l): l is string => !!l),
    labelTranslations: safeJson<Record<string, Partial<Labels>>>(r.label_translations, {}),
  };
}

function safeJson<T>(s: string, fallback: T): T {
  try { return JSON.parse(s) as T; } catch { return fallback; }
}

export const newPublicKey = () => `pk_${randomToken(16)}`;
export const newIdentitySecret = () => `sk_${randomToken(32)}`;
export const newWebhookSecret = () => `whsec_${randomToken(32)}`;

export interface ProjectSettings {
  name: string; slug: string; requireIdentity: boolean; allowedOrigins: string[];
  theme: Theme; labels: Labels; customCss: string;
  /** Left out: kept as they are. */
  publicPage?: boolean; webhooks?: string[];
  language?: string; languages?: string[]; labelTranslations?: Record<string, Partial<Labels>>;
}

/** One tenant's projects. Every query is limited to that tenant. */
export class ProjectRepo {
  constructor(private db: DB, private tenantId: number) {}

  list(): (Project & { entryCount: number; publishedCount: number })[] {
    const rows = this.db.prepare(`
      SELECT p.*,
        (SELECT COUNT(*) FROM entries e WHERE e.project_id = p.id) AS entry_count,
        (SELECT COUNT(*) FROM entries e WHERE e.project_id = p.id AND e.status = 'published') AS published_count
      FROM projects p WHERE p.tenant_id = ? ORDER BY p.name COLLATE NOCASE`).all(this.tenantId) as unknown as (ProjectRow & { entry_count: number; published_count: number })[];
    return rows.map((r) => ({ ...hydrate(r), entryCount: r.entry_count, publishedCount: r.published_count }));
  }
  byId(id: number): Project | undefined {
    const r = this.db.prepare("SELECT * FROM projects WHERE tenant_id = ? AND id = ?").get(this.tenantId, id) as ProjectRow | undefined;
    return r && hydrate(r);
  }
  bySlug(slug: string): Project | undefined {
    const r = this.db.prepare("SELECT * FROM projects WHERE tenant_id = ? AND slug = ?").get(this.tenantId, slug) as ProjectRow | undefined;
    return r && hydrate(r);
  }
  /** Projects and collections share slugs: both name a public page. */
  slugTaken(slug: string, exceptId = 0): boolean {
    return !!this.db.prepare(`
      SELECT 1 FROM projects WHERE tenant_id = ? AND slug = ? AND id != ?
      UNION ALL SELECT 1 FROM collections WHERE tenant_id = ? AND slug = ?`).get(this.tenantId, slug, exceptId, this.tenantId, slug);
  }
  create(name: string, slug: string): number {
    const now = Date.now();
    const r = this.db.prepare(`
      INSERT INTO projects (tenant_id, slug, name, public_key, identity_secret, theme, labels, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(this.tenantId, slug, name, newPublicKey(), newIdentitySecret(),
        JSON.stringify(parseTheme({})), JSON.stringify(parseLabels({})), now, now);
    return Number(r.lastInsertRowid);
  }
  update(id: number, s: ProjectSettings): void {
    this.db.prepare(`
      UPDATE projects SET name = ?, slug = ?, require_identity = ?, allowed_origins = ?,
        theme = ?, labels = ?, custom_css = ?, public_page = COALESCE(?, public_page), webhooks = COALESCE(?, webhooks),
        webhook_secret = CASE WHEN ? = 1 AND webhook_secret IS NULL THEN ? ELSE webhook_secret END,
        language = COALESCE(?, language), languages = COALESCE(?, languages), label_translations = COALESCE(?, label_translations),
        updated_at = ? WHERE tenant_id = ? AND id = ?`)
      .run(s.name, s.slug, s.requireIdentity ? 1 : 0, JSON.stringify(s.allowedOrigins),
        JSON.stringify(s.theme), JSON.stringify(s.labels), s.customCss,
        s.publicPage === undefined ? null : s.publicPage ? 1 : 0, s.webhooks === undefined ? null : JSON.stringify(s.webhooks),
        s.webhooks?.length ? 1 : 0, newWebhookSecret(),
        s.language ?? null, s.languages === undefined ? null : JSON.stringify(s.languages),
        s.labelTranslations === undefined ? null : JSON.stringify(s.labelTranslations),
        Date.now(), this.tenantId, id);
  }
  rotateWebhookSecret(id: number): void {
    this.db.prepare("UPDATE projects SET webhook_secret = ?, updated_at = ? WHERE tenant_id = ? AND id = ?").run(newWebhookSecret(), Date.now(), this.tenantId, id);
  }
  setWebhookStatus(id: number, status: WebhookStatus): void {
    this.db.prepare("UPDATE projects SET webhook_status = ? WHERE tenant_id = ? AND id = ?").run(JSON.stringify(status), this.tenantId, id);
  }
  rotateIdentitySecret(id: number): void {
    this.db.prepare("UPDATE projects SET identity_secret = ?, updated_at = ? WHERE tenant_id = ? AND id = ?").run(newIdentitySecret(), Date.now(), this.tenantId, id);
  }
  rotatePublicKey(id: number): void {
    this.db.prepare("UPDATE projects SET public_key = ?, updated_at = ? WHERE tenant_id = ? AND id = ?").run(newPublicKey(), Date.now(), this.tenantId, id);
  }
  delete(id: number): void {
    this.db.prepare("DELETE FROM projects WHERE tenant_id = ? AND id = ?").run(this.tenantId, id);
  }
}

/**
 * Lookups by public key for the widget API, across all tenants: the key alone
 * identifies a project. Projects of disabled tenants are not found.
 */
export class PublicProjectRepo {
  constructor(private db: DB) {}

  byPublicKey(key: string): Project | undefined {
    const r = this.db.prepare(`
      SELECT p.* FROM projects p JOIN tenants t ON t.id = p.tenant_id
      WHERE p.public_key = ? AND t.disabled_at IS NULL`).get(key) as ProjectRow | undefined;
    return r && hydrate(r);
  }
}

/**
 * Normalises one allowed-origin line. Accepts `https://app.example.com`,
 * `http://localhost:3000`, or a subdomain wildcard `https://*.example.com`;
 * without a scheme, https is meant (http for localhost).
 */
export function normalizeOrigin(input: string): string | null {
  let s = input.trim().replace(/\/+$/, "");
  // An address typed without its scheme: https, or http on this computer.
  if (/^(localhost|127\.0\.0\.1)(:\d{1,5})?$/i.test(s)) s = `http://${s}`;
  else if (/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/i.test(s)) s = `https://${s}`;
  const wild = /^(https?):\/\/\*\.([a-z0-9-]+(\.[a-z0-9-]+)+)(:\d{1,5})?$/i.exec(s);
  if (wild) return `${wild[1]!.toLowerCase()}://*.${wild[2]!.toLowerCase()}${wild[4] ?? ""}`;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.hostname.includes("*")) return null; // only the wildcard above matches anything
    if (u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function originAllowed(origin: string, allowed: string[]): boolean {
  let u: URL;
  try { u = new URL(origin); } catch { return false; }
  if (u.origin !== origin) return false;
  for (const a of allowed) {
    if (a === origin) return true;
    const m = /^(https?):\/\/\*\.(.+?)(:\d+)?$/.exec(a);
    if (m && u.protocol === `${m[1]}:` && u.hostname.endsWith(`.${m[2]}`) && (u.port ? `:${u.port}` : "") === (m[3] ?? "")) return true;
  }
  return false;
}
