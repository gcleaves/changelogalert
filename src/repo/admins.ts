import type { DB } from "../db.js";
import { randomToken, sha256 } from "../security/tokens.js";

export interface Admin {
  id: number;
  tenant_id: number;
  email: string;
  /** NULL for admins who only sign in through Keycloak. */
  password_hash: string | null;
  /** "<issuer> <sub>" once the admin has signed in through Keycloak. */
  oidc_subject: string | null;
  name: string;
  created_at: number;
  last_login_at: number | null;
  /** Set while the admin is disabled: no sign-in, sessions or API tokens. */
  disabled_at: number | null;
  /**
   * How they joined: "invited" by another admin, or let in by the tenant's
   * sign-in provider through an allowed email "domain" or a "claim" rule.
   * NULL for admins from before this was recorded, setup and the CLI.
   */
  source: AdminSource | null;
}
export type AdminSource = "invited" | "domain" | "claim";
export interface Session {
  id_hash: string; tenant_id: number; admin_id: number; csrf_token: string; created_at: number; last_seen_at: number; id_token: string | null;
  method: "password" | "oidc";
}

/** Sessions from a single sign-on provider last at most this long, so losing access there locks someone out within a day. */
export const OIDC_SESSION_MAX_MS = 24 * 60 * 60_000;

/** One tenant's admins. Every query is limited to that tenant. */
export class AdminRepo {
  constructor(private db: DB, private tenantId: number) {}

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM admins WHERE tenant_id = ?").get(this.tenantId) as { n: number }).n;
  }
  list(): Admin[] {
    return this.db.prepare("SELECT * FROM admins WHERE tenant_id = ? ORDER BY email").all(this.tenantId) as unknown as Admin[];
  }
  byEmail(email: string): Admin | undefined {
    return this.db.prepare("SELECT * FROM admins WHERE tenant_id = ? AND email = ?").get(this.tenantId, email) as Admin | undefined;
  }
  byId(id: number): Admin | undefined {
    return this.db.prepare("SELECT * FROM admins WHERE tenant_id = ? AND id = ?").get(this.tenantId, id) as Admin | undefined;
  }
  byOidcSubject(subject: string): Admin | undefined {
    return this.db.prepare("SELECT * FROM admins WHERE tenant_id = ? AND oidc_subject = ?").get(this.tenantId, subject) as Admin | undefined;
  }
  createOidc(email: string, name: string, subject: string, source: AdminSource | null = null): number {
    const r = this.db
      .prepare("INSERT INTO admins (tenant_id, email, name, oidc_subject, source, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(this.tenantId, email, name, subject, source, Date.now());
    return Number(r.lastInsertRowid);
  }
  linkOidc(id: number, subject: string): void {
    this.db.prepare("UPDATE admins SET oidc_subject = ? WHERE tenant_id = ? AND id = ?").run(subject, this.tenantId, id);
  }
  /** Keeps email and name in step with Keycloak. Returns false if the email belongs to another admin. */
  updateProfile(id: number, email: string, name: string): boolean {
    const clash = this.db.prepare("SELECT id FROM admins WHERE tenant_id = ? AND email = ? AND id != ?").get(this.tenantId, email, id);
    this.db.prepare("UPDATE admins SET email = ?, name = ? WHERE tenant_id = ? AND id = ?")
      .run(clash ? (this.byId(id)?.email ?? email) : email, name, this.tenantId, id);
    return !clash;
  }
  /** Admins who can sign in (not disabled). */
  activeCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM admins WHERE tenant_id = ? AND disabled_at IS NULL").get(this.tenantId) as { n: number }).n;
  }
  /** An admin added by another: they set a password through an invite link, or sign in with the tenant's provider. */
  createInvited(email: string, name: string): number {
    const r = this.db
      .prepare("INSERT INTO admins (tenant_id, email, name, source, created_at) VALUES (?, ?, ?, 'invited', ?)")
      .run(this.tenantId, email, name, Date.now());
    return Number(r.lastInsertRowid);
  }
  setDisabled(id: number, disabled: boolean): void {
    this.db.prepare("UPDATE admins SET disabled_at = ? WHERE tenant_id = ? AND id = ?").run(disabled ? Date.now() : null, this.tenantId, id);
  }
  create(email: string, passwordHash: string): number {
    const r = this.db
      .prepare("INSERT INTO admins (tenant_id, email, password_hash, created_at) VALUES (?, ?, ?, ?)")
      .run(this.tenantId, email, passwordHash, Date.now());
    return Number(r.lastInsertRowid);
  }
  setPassword(id: number, passwordHash: string): void {
    this.db.prepare("UPDATE admins SET password_hash = ? WHERE tenant_id = ? AND id = ?").run(passwordHash, this.tenantId, id);
  }
  touchLogin(id: number): void {
    this.db.prepare("UPDATE admins SET last_login_at = ? WHERE tenant_id = ? AND id = ?").run(Date.now(), this.tenantId, id);
  }
  delete(id: number): void {
    this.db.prepare("DELETE FROM admins WHERE tenant_id = ? AND id = ?").run(this.tenantId, id);
  }
}

export class SessionRepo {
  constructor(private db: DB, private idleMs: number, private maxMs: number) {}

  /** Creates a session and returns the raw cookie value (only its hash is stored). */
  create(tenantId: number, adminId: number, idToken?: string): { id: string; csrf: string } {
    const id = randomToken(32);
    const csrf = randomToken(32);
    const now = Date.now();
    this.db
      .prepare("INSERT INTO sessions (id_hash, tenant_id, admin_id, csrf_token, created_at, last_seen_at, id_token, method) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(sha256(id), tenantId, adminId, csrf, now, now, idToken ?? null, idToken === undefined ? "password" : "oidc");
    return { id, csrf };
  }

  /**
   * Looks a session up by raw cookie value, enforcing idle and absolute expiry.
   * A session only exists for the tenant it was created in: all tenants share
   * one origin, so the browser sends every tenant's cookie everywhere.
   */
  resolve(rawId: string, tenantId: number): Session | undefined {
    const now = Date.now();
    const s = this.db.prepare("SELECT * FROM sessions WHERE id_hash = ? AND tenant_id = ?").get(sha256(rawId), tenantId) as Session | undefined;
    if (!s) return undefined;
    const maxMs = s.method === "oidc" ? Math.min(this.maxMs, OIDC_SESSION_MAX_MS) : this.maxMs;
    if (now - s.last_seen_at > this.idleMs || now - s.created_at > maxMs) {
      this.destroyHash(s.id_hash);
      return undefined;
    }
    if (now - s.last_seen_at > 60_000) {
      this.db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?").run(now, s.id_hash);
    }
    return s;
  }

  destroy(rawId: string): void {
    this.destroyHash(sha256(rawId));
  }
  destroyHash(idHash: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(idHash);
  }
  /** Signs everyone in a tenant out (its sign-in method changed). */
  destroyAllInTenant(tenantId: number): void {
    this.db.prepare("DELETE FROM sessions WHERE tenant_id = ?").run(tenantId);
  }
  destroyAllFor(adminId: number, exceptHash?: string): void {
    this.db.prepare("DELETE FROM sessions WHERE admin_id = ? AND id_hash != ?").run(adminId, exceptHash ?? "");
  }
  purgeExpired(): void {
    const now = Date.now();
    this.db
      .prepare("DELETE FROM sessions WHERE last_seen_at < ? OR created_at < ?")
      .run(now - this.idleMs, now - this.maxMs);
  }
}
