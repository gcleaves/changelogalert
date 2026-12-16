import type { DB } from "../db.js";
import { randomToken, sha256 } from "../security/tokens.js";

/**
 * Platform operators: people who run the operator console (/platform). They
 * sign in with the server's Keycloak and its operator role; a row is kept so
 * the audit log can name them.
 */
export interface Operator {
  id: number;
  email: string;
  name: string;
  oidc_subject: string;
  created_at: number;
  last_login_at: number | null;
}

export interface PlatformSession {
  id_hash: string; operator_id: number; csrf_token: string; id_token: string | null; created_at: number; last_seen_at: number;
}

export class OperatorRepo {
  constructor(private db: DB) {}

  byId(id: number): Operator | undefined {
    return this.db.prepare("SELECT * FROM operators WHERE id = ?").get(id) as Operator | undefined;
  }
  list(): Operator[] {
    return this.db.prepare("SELECT * FROM operators ORDER BY email").all() as unknown as Operator[];
  }
  /** Finds the operator for a Keycloak account, creating them on first sign-in, and keeps email and name current. */
  signedIn(subject: string, email: string, name: string): Operator {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO operators (email, name, oidc_subject, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (oidc_subject) DO UPDATE SET email = excluded.email, name = excluded.name, last_login_at = excluded.last_login_at`)
      .run(email, name, subject, now, now);
    return this.db.prepare("SELECT * FROM operators WHERE oidc_subject = ?").get(subject) as unknown as Operator;
  }
}

/** Operator sessions: short, and separate from every tenant's sessions. */
export class PlatformSessionRepo {
  constructor(private db: DB, private idleMs: number, private maxMs: number) {}

  create(operatorId: number, idToken?: string): { id: string } {
    const id = randomToken(32);
    const now = Date.now();
    this.db.prepare("INSERT INTO platform_sessions (id_hash, operator_id, csrf_token, id_token, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(sha256(id), operatorId, randomToken(32), idToken ?? null, now, now);
    return { id };
  }
  resolve(rawId: string): PlatformSession | undefined {
    const now = Date.now();
    const s = this.db.prepare("SELECT * FROM platform_sessions WHERE id_hash = ?").get(sha256(rawId)) as PlatformSession | undefined;
    if (!s) return undefined;
    if (now - s.last_seen_at > this.idleMs || now - s.created_at > this.maxMs) {
      this.db.prepare("DELETE FROM platform_sessions WHERE id_hash = ?").run(s.id_hash);
      return undefined;
    }
    if (now - s.last_seen_at > 60_000) this.db.prepare("UPDATE platform_sessions SET last_seen_at = ? WHERE id_hash = ?").run(now, s.id_hash);
    return s;
  }
  destroy(rawId: string): void {
    this.db.prepare("DELETE FROM platform_sessions WHERE id_hash = ?").run(sha256(rawId));
  }
  purgeExpired(now = Date.now()): void {
    this.db.prepare("DELETE FROM platform_sessions WHERE last_seen_at < ? OR created_at < ?").run(now - this.idleMs, now - this.maxMs);
  }
}
