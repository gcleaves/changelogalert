import type { DB } from "../db.js";
import type { Tenant } from "../repo/tenants.js";
import { readSettings } from "./tenantOidc.js";

/** At most this many workspaces go in one email. */
const MAX_WORKSPACES = 20;

export interface FoundTenant { tenant: Tenant; byDomain?: string }

/**
 * The enabled workspaces an email address can sign in to, for the workspace
 * finder's email (never shown on a page, so only the mailbox's owner learns them):
 *  - where it's an enabled admin who can sign in now: with a password, or
 *    through the tenant's provider (a pending invite isn't: its email is the way in);
 *  - where the tenant's own provider lets anyone in its email domain join.
 * `viaProvider` says whether a tenant's admins sign in through a provider.
 */
export function findWorkspaces(db: DB, email: string, viaProvider: (t: Tenant) => boolean): FoundTenant[] {
  const found = new Map<number, FoundTenant>();
  const admins = db.prepare(`
    SELECT t.*, a.password_hash AS admin_password FROM admins a JOIN tenants t ON t.id = a.tenant_id
    WHERE a.email = ? AND a.disabled_at IS NULL AND t.disabled_at IS NULL`).all(email) as unknown as (Tenant & { admin_password: string | null })[];
  for (const { admin_password, ...t } of admins) {
    if (admin_password || viaProvider(t)) found.set(t.id, { tenant: t });
  }
  const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
  const withProvider = db.prepare("SELECT * FROM tenants WHERE disabled_at IS NULL AND auth_mode = 'oidc'").all() as unknown as Tenant[];
  for (const t of withProvider) {
    if (!found.has(t.id) && readSettings(t.oidc)?.domains.includes(domain)) found.set(t.id, { tenant: t, byDomain: domain });
  }
  return [...found.values()].sort((a, b) => a.tenant.name.localeCompare(b.tenant.name)).slice(0, MAX_WORKSPACES);
}
