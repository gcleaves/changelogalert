import { transaction, type DB } from "../db.js";
import { randomToken, sha256 } from "../security/tokens.js";

/** read: look only. draft: also create and edit drafts, never publish. write: everything an admin can do there. */
export type TokenScope = "read" | "draft" | "write";
export const TOKEN_SCOPES: readonly TokenScope[] = ["read", "draft", "write"];

export interface ApiToken {
  id: number; admin_id: number; name: string; prefix: string; scope: TokenScope;
  created_at: number; expires_at: number; last_used_at: number | null;
  /** The only projects it reaches; null: all of the tenant's, later ones too. Empty once they're all deleted: it reaches none. */
  projectIds: number[] | null;
}
type ApiTokenRow = Omit<ApiToken, "projectIds"> & { limited: number };

/** Recognisable prefix, so a leaked token is easy to spot in logs and secret scanners. */
export const TOKEN_PREFIX = "cla_";
export const TOKEN_LIFETIMES_DAYS = [30, 90, 365] as const;
export const MAX_TOKENS_PER_ADMIN = 20;

export class ApiTokenRepo {
  constructor(private db: DB) {}

  /**
   * Creates a token and returns its value. Only the hash is stored, so this is the one chance to show it.
   * With `projectIds` it reaches only those projects; ids outside the admin's tenant are ignored.
   */
  create(adminId: number, name: string, scope: TokenScope, lifetimeDays: number,
    { projectIds = null, now = Date.now() }: { projectIds?: readonly number[] | null; now?: number } = {}): { id: number; token: string } {
    const token = TOKEN_PREFIX + randomToken(32);
    return transaction(this.db, () => {
      const r = this.db.prepare(`
        INSERT INTO api_tokens (admin_id, name, token_hash, prefix, scope, created_at, expires_at, limited)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(adminId, name, sha256(token), token.slice(0, TOKEN_PREFIX.length + 6), scope, now, now + lifetimeDays * 86_400_000, projectIds ? 1 : 0);
      const id = Number(r.lastInsertRowid);
      const add = this.db.prepare(`
        INSERT OR IGNORE INTO api_token_projects (token_id, project_id)
        SELECT ?, id FROM projects WHERE id = ? AND tenant_id = (SELECT tenant_id FROM admins WHERE id = ?)`);
      for (const p of projectIds ?? []) add.run(id, p, adminId);
      return { id, token };
    });
  }

  private withProjects({ limited, ...t }: ApiTokenRow): ApiToken {
    const ids = () => (this.db.prepare("SELECT project_id FROM api_token_projects WHERE token_id = ? ORDER BY project_id").all(t.id) as { project_id: number }[]).map((r) => r.project_id);
    return { ...t, projectIds: limited ? ids() : null };
  }

  listFor(adminId: number): ApiToken[] {
    return (this.db.prepare(`
      SELECT id, admin_id, name, prefix, scope, created_at, expires_at, last_used_at, limited
      FROM api_tokens WHERE admin_id = ? ORDER BY created_at DESC, id DESC`).all(adminId) as unknown as ApiTokenRow[]).map((t) => this.withProjects(t));
  }

  countFor(adminId: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM api_tokens WHERE admin_id = ?").get(adminId) as { n: number }).n;
  }

  /**
   * The live token with this value, if it belongs to an admin of this tenant.
   * Expired tokens are deleted on sight.
   */
  resolve(token: string, tenantId: number, now = Date.now()): ApiToken | undefined {
    if (!token.startsWith(TOKEN_PREFIX) || token.length > 100) return undefined;
    const t = this.db.prepare(`
      SELECT t.id, t.admin_id, t.name, t.prefix, t.scope, t.created_at, t.expires_at, t.last_used_at, t.limited
      FROM api_tokens t JOIN admins a ON a.id = t.admin_id
      WHERE t.token_hash = ? AND a.tenant_id = ?`).get(sha256(token), tenantId) as ApiTokenRow | undefined;
    if (!t) return undefined;
    if (t.expires_at <= now) {
      this.db.prepare("DELETE FROM api_tokens WHERE id = ?").run(t.id);
      return undefined;
    }
    if (!t.last_used_at || now - t.last_used_at > 60_000) {
      this.db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").run(now, t.id);
    }
    return this.withProjects(t);
  }

  /** Revokes every token of an admin; returns how many there were. */
  revokeAllFor(adminId: number): number {
    return Number(this.db.prepare("DELETE FROM api_tokens WHERE admin_id = ?").run(adminId).changes);
  }

  /** Revokes one of this admin's tokens. */
  revoke(adminId: number, id: number): boolean {
    return Number(this.db.prepare("DELETE FROM api_tokens WHERE admin_id = ? AND id = ?").run(adminId, id).changes) > 0;
  }

  purgeExpired(now = Date.now()): void {
    this.db.prepare("DELETE FROM api_tokens WHERE expires_at <= ?").run(now);
  }
}
