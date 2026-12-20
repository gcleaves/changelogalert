import type { DB } from "../db.js";

/** An organization with its own projects and admins, addressed as /<slug>/ on this server. */
export interface Tenant {
  id: number;
  slug: string;
  name: string;
  disabled_at: number | null;
  created_at: number;
  updated_at: number;
  /** How admins sign in; NULL: the server's default (see security/signIn.ts). */
  auth_mode: "password" | "oidc" | null;
  /** The tenant's own OIDC provider (JSON), and its client secret, encrypted. */
  oidc: string | null;
  oidc_secret: string | null;
  /** Provider settings saved but not yet in use (JSON), and their secret. */
  oidc_pending: string | null;
  oidc_pending_secret: string | null;
  /** JSON array of client ids at the tenant's provider accepted on its /mcp. */
  mcp_clients: string;
}

export const TENANT_SLUG = /^[a-z0-9][a-z0-9-]{1,47}$/;

/**
 * Slugs that would clash with paths outside any tenant, or that could be
 * mistaken for them. Refused when a tenant is created.
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "api", "assets", "static", "widget", "widget-js", "healthz", "health", "platform", "admin", "admins",
  "login", "logout", "setup", "account", "projects", "mcp", "well-known", "www", "app", "auth", "oauth",
  "callback", "docs", "status", "favicon", "robots",
]);

/** Why a slug can't be used for a tenant, or null if it can. */
export function tenantSlugProblem(slug: string): string | null {
  if (!TENANT_SLUG.test(slug)) return "A tenant slug must be 2–48 lowercase letters, digits or hyphens, starting with a letter or digit.";
  if (RESERVED_SLUGS.has(slug)) return `"${slug}" is reserved. Choose another tenant slug.`;
  return null;
}

/** Platform-wide tenant lookups: not scoped, so only for routing and operator tasks. */
export class TenantRepo {
  constructor(private db: DB) {}

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM tenants").get() as { n: number }).n;
  }
  list(): Tenant[] {
    return this.db.prepare("SELECT * FROM tenants ORDER BY slug").all() as unknown as Tenant[];
  }
  byId(id: number): Tenant | undefined {
    return this.db.prepare("SELECT * FROM tenants WHERE id = ?").get(id) as Tenant | undefined;
  }
  bySlug(slug: string): Tenant | undefined {
    return this.db.prepare("SELECT * FROM tenants WHERE slug = ?").get(slug) as Tenant | undefined;
  }
  /** The tenant a request path's first segment names, if it exists and is enabled. */
  active(slug: string): Tenant | undefined {
    if (!TENANT_SLUG.test(slug)) return undefined;
    const t = this.bySlug(slug);
    return t && t.disabled_at === null ? t : undefined;
  }
  create(slug: string, name: string): number {
    const problem = tenantSlugProblem(slug);
    if (problem) throw new Error(problem);
    const now = Date.now();
    this.db.prepare("DELETE FROM tenant_slug_redirects WHERE old_slug = ? AND expires_at <= ?").run(slug, now);
    const r = this.db.prepare("INSERT INTO tenants (slug, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(slug, name, now, now);
    return Number(r.lastInsertRowid);
  }

  /** Every tenant with a few numbers, for the operator console. */
  listWithCounts(): (Tenant & { admins: number; projects: number })[] {
    return this.db.prepare(`
      SELECT t.*, (SELECT COUNT(*) FROM admins a WHERE a.tenant_id = t.id) AS admins,
             (SELECT COUNT(*) FROM projects p WHERE p.tenant_id = t.id) AS projects
      FROM tenants t ORDER BY t.slug`).all() as unknown as (Tenant & { admins: number; projects: number })[];
  }

  /**
   * Why a slug can't be given to `tenantId` (or a new tenant): reserved, taken,
   * or still redirecting to another tenant after a rename.
   */
  slugProblem(slug: string, tenantId?: number): string | null {
    const problem = tenantSlugProblem(slug);
    if (problem) return problem;
    const owner = this.bySlug(slug);
    if (owner && owner.id !== tenantId) return `Another tenant already uses "${slug}".`;
    // Even when that tenant is disabled: re-enabling it would bring the redirect back.
    const moved = this.db.prepare(`SELECT t.id, t.slug FROM tenant_slug_redirects r JOIN tenants t ON t.id = r.tenant_id
      WHERE r.old_slug = ? AND r.expires_at > ?`).get(slug, Date.now()) as { id: number; slug: string } | undefined;
    if (moved && moved.id !== tenantId) return `"${slug}" still redirects to the tenant it was renamed to (${moved.slug}). Choose another slug.`;
    return null;
  }

  /**
   * Gives a tenant a new slug. Its old URLs redirect to the new ones for
   * REDIRECT_DAYS; its cookie names use the numeric id, so nobody is signed out.
   */
  rename(id: number, slug: string, name: string): void {
    const t = this.byId(id);
    if (!t) throw new Error("No such tenant.");
    const problem = this.slugProblem(slug, id);
    if (problem) throw new Error(problem);
    const now = Date.now();
    this.db.prepare("UPDATE tenants SET slug = ?, name = ?, updated_at = ? WHERE id = ?").run(slug, name, now, id);
    if (slug !== t.slug) {
      this.db.prepare("DELETE FROM tenant_slug_redirects WHERE old_slug = ?").run(slug); // taking a slug of its own back
      this.db.prepare("INSERT OR REPLACE INTO tenant_slug_redirects (old_slug, tenant_id, expires_at) VALUES (?, ?, ?)")
        .run(t.slug, id, now + REDIRECT_DAYS * 86_400_000);
    }
  }

  /** The enabled tenant an old slug now belongs to, while its redirect lasts. */
  redirect(oldSlug: string): Tenant | undefined {
    if (!TENANT_SLUG.test(oldSlug)) return undefined;
    const r = this.db.prepare("SELECT tenant_id FROM tenant_slug_redirects WHERE old_slug = ? AND expires_at > ?").get(oldSlug, Date.now()) as { tenant_id: number } | undefined;
    const t = r && this.byId(r.tenant_id);
    return t && t.disabled_at === null ? t : undefined;
  }

  setDisabled(id: number, disabled: boolean): void {
    this.db.prepare("UPDATE tenants SET disabled_at = ?, updated_at = ? WHERE id = ?").run(disabled ? Date.now() : null, Date.now(), id);
  }

  /**
   * Deletes a tenant and everything in it (projects, changes, admins, tokens,
   * its audit log), except what operators did there, in the console or on
   * the command line: those events stay, as platform events, so deleting a
   * tenant can't hide them.
   */
  delete(id: number): void {
    this.db.prepare("UPDATE audit_log SET tenant_id = NULL WHERE tenant_id = ? AND (actor LIKE 'operator:%' OR actor = 'cli')").run(id);
    this.db.prepare("DELETE FROM tenants WHERE id = ?").run(id);
  }

  purgeRedirects(now = Date.now()): void {
    this.db.prepare("DELETE FROM tenant_slug_redirects WHERE expires_at <= ?").run(now);
  }
}

/** How long a renamed tenant's old slug keeps redirecting. */
export const REDIRECT_DAYS = 30;
