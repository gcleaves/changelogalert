import type { DB } from "../db.js";
import { randomToken, sha256 } from "../security/tokens.js";
import type { Admin } from "./admins.js";

export type LinkPurpose = "invite" | "reset";

/** How long an invite or reset link works. */
export const LINK_TTL_MS = 72 * 3_600_000;
/** The token in /<tenant>/welcome/<token>: 32 random bytes, base64url. */
export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export interface UserLink { token_hash: string; admin_id: number; purpose: LinkPurpose; created_at: number; expires_at: number }

/**
 * One-time links that let an admin of this tenant set a password. Only the
 * SHA-256 of the token is stored; the link is shown once, to whoever made it
 * (or emailed). An admin has at most one live link from others, and one they
 * asked for themselves; setting a password uses them all up.
 */
export class UserLinkRepo {
  constructor(private db: DB, private tenantId: number) {}

  /**
   * A new link for an admin, replacing their other links. A link they asked
   * for themselves (forgot password: `self`) replaces only their earlier ones,
   * so a stranger asking in their name can't break a link another admin or
   * the operator gave them.
   */
  create(adminId: number, purpose: LinkPurpose, createdBy: number | null, now = Date.now(), opts: { self?: boolean } = {}): string {
    const owner = this.db.prepare("SELECT 1 FROM admins WHERE id = ? AND tenant_id = ?").get(adminId, this.tenantId);
    if (!owner) throw new Error(`Admin ${adminId} is not one of this tenant's admins`);
    const token = randomToken(32);
    if (opts.self) {
      createdBy = adminId;
      this.db.prepare("DELETE FROM user_links WHERE admin_id = ? AND created_by = ?").run(adminId, adminId);
    } else {
      this.revokeFor(adminId);
    }
    this.db.prepare("INSERT INTO user_links (token_hash, admin_id, purpose, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(sha256(token), adminId, purpose, createdBy, now, now + LINK_TTL_MS);
    return token;
  }

  /** The live link with this token and its admin, if both belong to this tenant. Expired links are deleted on sight. */
  resolve(token: string, now = Date.now()): { link: UserLink; admin: Admin } | undefined {
    if (!LINK_TOKEN.test(token)) return undefined;
    const link = this.db.prepare(`
      SELECT l.token_hash, l.admin_id, l.purpose, l.created_at, l.expires_at FROM user_links l
      JOIN admins a ON a.id = l.admin_id WHERE l.token_hash = ? AND a.tenant_id = ?`).get(sha256(token), this.tenantId) as UserLink | undefined;
    if (!link) return undefined;
    if (link.expires_at <= now) {
      this.db.prepare("DELETE FROM user_links WHERE token_hash = ?").run(link.token_hash);
      return undefined;
    }
    const admin = this.db.prepare("SELECT * FROM admins WHERE id = ? AND tenant_id = ?").get(link.admin_id, this.tenantId) as Admin | undefined;
    return admin && admin.disabled_at === null ? { link, admin } : undefined;
  }

  /** Uses a link up. Returns false if it was already used (so two tabs can't both use it). */
  consume(tokenHash: string): boolean {
    return Number(this.db.prepare("DELETE FROM user_links WHERE token_hash = ?").run(tokenHash).changes) === 1;
  }

  revokeFor(adminId: number): void {
    this.db.prepare("DELETE FROM user_links WHERE admin_id = ? AND admin_id IN (SELECT id FROM admins WHERE tenant_id = ?)").run(adminId, this.tenantId);
  }

  /** Live links by admin id, for the admins page (never the token: it isn't stored). */
  live(now = Date.now()): Map<number, { purpose: LinkPurpose; expires_at: number }> {
    const rows = this.db.prepare(`
      SELECT l.admin_id, l.purpose, l.expires_at FROM user_links l JOIN admins a ON a.id = l.admin_id
      WHERE a.tenant_id = ? AND l.expires_at > ?`).all(this.tenantId, now) as { admin_id: number; purpose: LinkPurpose; expires_at: number }[];
    return new Map(rows.map((r) => [r.admin_id, { purpose: r.purpose, expires_at: r.expires_at }]));
  }
}

export function purgeExpiredLinks(db: DB, now = Date.now()): void {
  db.prepare("DELETE FROM user_links WHERE expires_at <= ?").run(now);
}
