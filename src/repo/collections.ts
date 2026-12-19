import { transaction, type DB } from "../db.js";
import { parseLabels, parseTheme, type Labels, type Theme } from "../content/style.js";
import { randomToken } from "../security/tokens.js";
import type { Localization } from "../content/i18n.js";
import { newIdentitySecret, ProjectRepo, type Project } from "./projects.js";

interface CollectionRow {
  id: number; tenant_id: number; slug: string; name: string; public_key: string; identity_secret: string;
  require_identity: number; allowed_origins: string; style_project_id: number | null; public_page: number;
  created_at: number; updated_at: number;
}

/**
 * One feed of several of a tenant's projects: one widget, one unread count,
 * each update tagged with its project. It has its own key, allowed origins and
 * identity secret; its theme and texts are those of one of the tenant's
 * projects (its "style project"), or the defaults.
 */
export interface Collection {
  id: number; tenantId: number; slug: string; name: string; publicKey: string; identitySecret: string;
  requireIdentity: boolean; allowedOrigins: string[]; styleProjectId: number | null; publicPage: boolean;
  createdAt: number; updatedAt: number;
  /** Its projects, by id; always projects of the same tenant. */
  projectIds: number[];
}

/** What a collection's widget and public page look like, and their languages. */
export interface CollectionStyle extends Localization { theme: Theme; labels: Labels; customCss: string }

export interface CollectionSettings {
  name: string; slug: string; requireIdentity: boolean; allowedOrigins: string[];
  styleProjectId: number | null; publicPage: boolean; projectIds: number[];
}

export const newCollectionKey = () => `ck_${randomToken(16)}`;
export const COLLECTION_KEY = /^ck_[A-Za-z0-9_-]{10,64}$/;

function safeJson<T>(s: string, fallback: T): T {
  try { return JSON.parse(s) as T; } catch { return fallback; }
}

function hydrate(db: DB, r: CollectionRow): Collection {
  const projectIds = (db.prepare(`
    SELECT cp.project_id AS id FROM collection_projects cp JOIN projects p ON p.id = cp.project_id
    WHERE cp.collection_id = ? AND p.tenant_id = ? ORDER BY p.name COLLATE NOCASE`).all(r.id, r.tenant_id) as { id: number }[]).map((x) => x.id);
  return {
    id: r.id, tenantId: r.tenant_id, slug: r.slug, name: r.name, publicKey: r.public_key, identitySecret: r.identity_secret,
    requireIdentity: r.require_identity === 1,
    allowedOrigins: safeJson<string[]>(r.allowed_origins, []).filter((o) => typeof o === "string"),
    styleProjectId: r.style_project_id, publicPage: r.public_page === 1,
    createdAt: r.created_at, updatedAt: r.updated_at, projectIds,
  };
}

/** A collection's look: its style project's, if that's still one of the tenant's projects. */
export function collectionStyle(db: DB, c: Collection): CollectionStyle {
  const p: Project | undefined = c.styleProjectId === null ? undefined : new ProjectRepo(db, c.tenantId).byId(c.styleProjectId);
  return p
    ? { theme: p.theme, labels: p.labels, customCss: p.customCss, language: p.language, languages: p.languages, labelTranslations: p.labelTranslations }
    : { theme: parseTheme({}), labels: parseLabels({}), customCss: "", language: "en", languages: [], labelTranslations: {} };
}

/** One tenant's collections. Every query is limited to that tenant. */
export class CollectionRepo {
  constructor(private db: DB, private tenantId: number) {}

  list(): Collection[] {
    const rows = this.db.prepare("SELECT * FROM collections WHERE tenant_id = ? ORDER BY name COLLATE NOCASE").all(this.tenantId) as unknown as CollectionRow[];
    return rows.map((r) => hydrate(this.db, r));
  }
  byId(id: number): Collection | undefined {
    const r = this.db.prepare("SELECT * FROM collections WHERE tenant_id = ? AND id = ?").get(this.tenantId, id) as CollectionRow | undefined;
    return r && hydrate(this.db, r);
  }
  bySlug(slug: string): Collection | undefined {
    const r = this.db.prepare("SELECT * FROM collections WHERE tenant_id = ? AND slug = ?").get(this.tenantId, slug) as CollectionRow | undefined;
    return r && hydrate(this.db, r);
  }
  /** Projects and collections share slugs: both name a public page. */
  slugTaken(slug: string, exceptId = 0): boolean {
    return !!this.db.prepare(`
      SELECT 1 FROM collections WHERE tenant_id = ? AND slug = ? AND id != ?
      UNION ALL SELECT 1 FROM projects WHERE tenant_id = ? AND slug = ?`).get(this.tenantId, slug, exceptId, this.tenantId, slug);
  }
  create(name: string, slug: string): number {
    const now = Date.now();
    const r = this.db.prepare(`
      INSERT INTO collections (tenant_id, slug, name, public_key, identity_secret, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(this.tenantId, slug, name, newCollectionKey(), newIdentitySecret(), now, now);
    return Number(r.lastInsertRowid);
  }
  /** Projects and the style project not of this tenant are left out. */
  update(id: number, s: CollectionSettings): void {
    transaction(this.db, () => {
      const r = this.db.prepare(`
        UPDATE collections SET name = ?, slug = ?, require_identity = ?, allowed_origins = ?,
          style_project_id = (SELECT id FROM projects WHERE id = ? AND tenant_id = ?), public_page = ?, updated_at = ?
        WHERE tenant_id = ? AND id = ?`)
        .run(s.name, s.slug, s.requireIdentity ? 1 : 0, JSON.stringify(s.allowedOrigins), s.styleProjectId, this.tenantId,
          s.publicPage ? 1 : 0, Date.now(), this.tenantId, id);
      if (Number(r.changes) !== 1) return;
      this.db.prepare("DELETE FROM collection_projects WHERE collection_id = ?").run(id);
      this.db.prepare(`
        INSERT INTO collection_projects (collection_id, project_id)
        SELECT ?, id FROM projects WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?))`)
        .run(id, this.tenantId, JSON.stringify(s.projectIds));
    });
  }
  rotateIdentitySecret(id: number): void {
    this.db.prepare("UPDATE collections SET identity_secret = ?, updated_at = ? WHERE tenant_id = ? AND id = ?").run(newIdentitySecret(), Date.now(), this.tenantId, id);
  }
  rotatePublicKey(id: number): void {
    this.db.prepare("UPDATE collections SET public_key = ?, updated_at = ? WHERE tenant_id = ? AND id = ?").run(newCollectionKey(), Date.now(), this.tenantId, id);
  }
  style(c: Collection): CollectionStyle {
    return collectionStyle(this.db, c);
  }
  delete(id: number): void {
    this.db.prepare("DELETE FROM collections WHERE tenant_id = ? AND id = ?").run(this.tenantId, id);
  }
}

/**
 * Lookups by public key for the widget API, across all tenants: the key alone
 * identifies a collection. Collections of disabled tenants are not found.
 */
export class PublicCollectionRepo {
  constructor(private db: DB) {}

  byPublicKey(key: string): (Collection & CollectionStyle) | undefined {
    const r = this.db.prepare(`
      SELECT c.* FROM collections c JOIN tenants t ON t.id = c.tenant_id
      WHERE c.public_key = ? AND t.disabled_at IS NULL`).get(key) as CollectionRow | undefined;
    if (!r) return undefined;
    const c = hydrate(this.db, r);
    return { ...c, ...collectionStyle(this.db, c) };
  }
}
