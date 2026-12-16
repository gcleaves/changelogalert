import type { DB } from "../db.js";

/** Who did something: a signed-in admin, a platform operator, or the server's own tools. */
export type Actor = { id: number; email: string } | { operator: number; email: string } | "cli" | "system";

function actorColumns(actor: Actor): [string, string] {
  if (typeof actor === "string") return [actor, ""];
  return "operator" in actor ? [`operator:${actor.operator}`, actor.email] : [`user:${actor.id}`, actor.email];
}

export interface AuditEvent {
  id: number;
  actor: string;
  actor_label: string;
  action: string;
  detail: Record<string, unknown>;
  ip: string | null;
  at: number;
}

/** How long audit events are kept. */
export const AUDIT_RETENTION_MS = 400 * 86_400_000;

/**
 * Security-relevant events of one tenant: sign-ins, admins added, disabled or
 * removed, password links, API tokens, project keys. Append-only from the app.
 */
export class AuditRepo {
  constructor(private db: DB, private tenantId: number) {}

  record(actor: Actor, action: string, detail: Record<string, unknown> = {}, ip: string | null = null, now = Date.now()): void {
    const [who, label] = actorColumns(actor);
    this.db.prepare("INSERT INTO audit_log (tenant_id, actor, actor_label, action, detail, ip, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(this.tenantId, who, label, action, JSON.stringify(detail), ip, now);
  }

  /** The newest events first. */
  list(limit = 200): AuditEvent[] {
    const rows = this.db.prepare("SELECT id, actor, actor_label, action, detail, ip, at FROM audit_log WHERE tenant_id = ? ORDER BY at DESC, id DESC LIMIT ?")
      .all(this.tenantId, limit) as unknown as (Omit<AuditEvent, "detail"> & { detail: string })[];
    return rows.map((r) => ({ ...r, detail: safeJson(r.detail) }));
  }
}

/** An event anywhere on the server, for the operator console. */
export interface PlatformAuditEvent extends AuditEvent { tenant_id: number | null; tenant_slug: string | null }

/**
 * The audit log across tenants, plus platform events (tenant_id NULL): tenants
 * created, renamed, disabled or deleted, operator sign-ins, break-glass.
 */
export class PlatformAuditRepo {
  constructor(private db: DB) {}

  record(actor: Actor, action: string, detail: Record<string, unknown> = {}, ip: string | null = null, tenantId: number | null = null): void {
    const [who, label] = actorColumns(actor);
    this.db.prepare("INSERT INTO audit_log (tenant_id, actor, actor_label, action, detail, ip, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(tenantId, who, label, action, JSON.stringify(detail), ip, Date.now());
  }

  list(o: { limit?: number; tenantId?: number; platformOnly?: boolean } = {}): PlatformAuditEvent[] {
    // platformOnly: what operators did, in any tenant, plus platform events.
    const where = o.platformOnly ? "WHERE a.tenant_id IS NULL OR a.actor LIKE 'operator:%'" : o.tenantId !== undefined ? "WHERE a.tenant_id = ?" : "";
    const args = o.tenantId !== undefined && !o.platformOnly ? [o.tenantId, o.limit ?? 300] : [o.limit ?? 300];
    const rows = this.db.prepare(`
      SELECT a.id, a.tenant_id, t.slug AS tenant_slug, a.actor, a.actor_label, a.action, a.detail, a.ip, a.at
      FROM audit_log a LEFT JOIN tenants t ON t.id = a.tenant_id ${where}
      ORDER BY a.at DESC, a.id DESC LIMIT ?`).all(...args) as unknown as (Omit<PlatformAuditEvent, "detail"> & { detail: string })[];
    return rows.map((r) => ({ ...r, detail: safeJson(r.detail) }));
  }
}

function safeJson(s: string): Record<string, unknown> {
  try { const v = JSON.parse(s); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

export function purgeOldAudit(db: DB, now = Date.now()): void {
  db.prepare("DELETE FROM audit_log WHERE at < ?").run(now - AUDIT_RETENTION_MS);
}
