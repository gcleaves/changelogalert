import { createHash } from "node:crypto";
import { transaction, type DB } from "../db.js";
import type { Admin } from "../repo/admins.js";
import type { Tenant } from "../repo/tenants.js";
import { createOidc, type Oidc } from "./oidc.js";
import { SecretBoxError, type SecretBox } from "./secretBox.js";
import { MCP_PRESETS, readMcpClients, readSettings, type TenantOidcSettings } from "./tenantOidc.js";

/**
 * How one tenant's admins sign in:
 *  - "password": email and password, with invite and reset links;
 *  - "server": the Keycloak from the server's environment (OIDC_*), with its
 *    admin role. Only the default tenant, and only while it hasn't chosen
 *    anything else (auth_mode NULL): anyone with that role would otherwise be
 *    an admin of every tenant;
 *  - "tenant": the tenant's own OpenID Connect provider and membership rules.
 *    `oidc` is null when the stored secret can't be decrypted (`problem`).
 */
export type SignInMethod =
  | { kind: "password" }
  | { kind: "server"; oidc: Oidc; passwordLogin: boolean }
  | { kind: "tenant"; oidc: Oidc | null; settings: TenantOidcSettings; problem?: string };

/** New provider settings, waiting to be tested and activated. */
export interface PendingSignIn {
  settings: TenantOidcSettings;
  hasSecret: boolean;
  savedBy: { id: number; email: string };
  savedAt: number;
  /** A successful test sign-in with exactly these settings. */
  tested: { admin: number; email: string; subject: string; at: number } | null;
  /** Identifies these settings and secret, so a test only counts for what was tested. */
  fingerprint: string;
}

/** A test is good for activating within this long. */
export const TEST_VALID_MS = 24 * 60 * 60_000;

interface Deps {
  db: DB;
  /** Encrypts client secrets; null when ENCRYPTION_KEY isn't set (no tenant providers then). */
  box: SecretBox | null;
  /** The environment's Keycloak, if configured. */
  serverOidc: Oidc | null;
  /** PASSWORD_LOGIN: password sign-in alongside the server's Keycloak. */
  serverPasswordLogin: boolean;
  /** The default tenant, the only one the server's Keycloak can serve. */
  primaryTenantId: () => number | undefined;
  /** fetch for tenants' providers: the guarded one. */
  fetch: typeof fetch;
}

const secretContext = (tenantId: number) => `tenant:${tenantId}:oidc-secret`;

function fingerprint(settingsJson: string, boxedSecret: string | null): string {
  return createHash("sha256").update(settingsJson).update("\n").update(boxedSecret ?? "").digest("base64url");
}

export function createSignIn(d: Deps) {
  /** Clients for tenants' providers, rebuilt when their settings change. */
  const providers = new Map<string, { fp: string; oidc: Oidc }>();
  /** Problems already logged, so a broken tenant doesn't log on every request. */
  const logged = new Set<string>();

  const row = (tenantId: number) => d.db.prepare("SELECT * FROM tenants WHERE id = ?").get(tenantId) as Tenant | undefined;

  function provider(key: string, settings: TenantOidcSettings, settingsJson: string, boxed: string | null, tenantId: number): Oidc {
    const fp = fingerprint(settingsJson, boxed);
    const cached = providers.get(key);
    if (cached && cached.fp === fp) return cached.oidc;
    if (boxed && !d.box) throw new SecretBoxError("ENCRYPTION_KEY isn't set on the server, so the client secret can't be read.");
    const secret = boxed ? d.box!.decrypt(boxed, secretContext(tenantId)) : "";
    const oidc = createOidc(
      { issuerUrl: settings.issuer, clientId: settings.clientId, clientSecret: secret, adminRole: "", rolesClaim: null, operatorRole: null, allowedEmailDomains: [], displayName: settings.label },
      { fetch: d.fetch, requireAuthTime: false, freshPrompt: settings.preset !== "google" },
    );
    providers.set(key, { fp, oidc });
    return oidc;
  }

  /** How a tenant's admins sign in right now. */
  function method(tenant: Tenant): SignInMethod {
    if (tenant.auth_mode === "oidc") {
      const settings = readSettings(tenant.oidc);
      if (!settings) return { kind: "password" }; // unreachable: activate() stores valid settings
      try {
        return { kind: "tenant", settings, oidc: provider(`${tenant.id}:active`, settings, tenant.oidc!, tenant.oidc_secret, tenant.id) };
      } catch (err) {
        if (!(err instanceof SecretBoxError)) throw err;
        const msg = `[sign-in] tenant ${tenant.slug}: ${err.message}`;
        if (!logged.has(msg)) { logged.add(msg); console.error(msg); }
        return { kind: "tenant", settings, oidc: null, problem: "Sign-in settings can't be read on this server. Ask the server operator." };
      }
    }
    if (tenant.auth_mode === null && d.serverOidc && tenant.id === d.primaryTenantId()) {
      return { kind: "server", oidc: d.serverOidc, passwordLogin: d.serverPasswordLogin };
    }
    return { kind: "password" };
  }

  function pending(tenant: Tenant): PendingSignIn | null {
    if (!tenant.oidc_pending) return null;
    try {
      const p = JSON.parse(tenant.oidc_pending) as { settings: unknown; savedBy: PendingSignIn["savedBy"]; savedAt: number; tested: PendingSignIn["tested"] };
      const settingsJson = JSON.stringify(p.settings);
      const settings = readSettings(settingsJson);
      if (!settings) return null;
      return {
        settings, hasSecret: !!tenant.oidc_pending_secret, savedBy: p.savedBy, savedAt: p.savedAt, tested: p.tested ?? null,
        fingerprint: fingerprint(settingsJson, tenant.oidc_pending_secret),
      };
    } catch {
      return null;
    }
  }

  /** A client for the pending settings, to test them. Throws SecretBoxError. */
  function pendingProvider(tenant: Tenant): { oidc: Oidc; pending: PendingSignIn } | null {
    const p = pending(tenant);
    if (!p) return null;
    const json = JSON.stringify(p.settings);
    return { pending: p, oidc: provider(`${tenant.id}:pending`, p.settings, json, tenant.oidc_pending_secret, tenant.id) };
  }

  function writePending(tenantId: number, settings: TenantOidcSettings, meta: Omit<PendingSignIn, "settings" | "hasSecret" | "fingerprint">, boxed: string | null) {
    d.db.prepare("UPDATE tenants SET oidc_pending = ?, oidc_pending_secret = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify({ settings, savedBy: meta.savedBy, savedAt: meta.savedAt, tested: meta.tested }), boxed, Date.now(), tenantId);
  }

  /**
   * Saves new provider settings as pending; sign-in is unchanged until they're
   * activated. A null secret keeps the one already saved for the same client
   * (pending, else active); a new client without one is a public client.
   */
  function savePending(tenant: Tenant, settings: TenantOidcSettings, secret: string | null, by: Admin): void {
    if (!d.box) throw new SecretBoxError("ENCRYPTION_KEY isn't set on the server.");
    const t = row(tenant.id)!;
    const sameClient = (s: TenantOidcSettings | null | undefined) => !!s && s.issuer === settings.issuer && s.clientId === settings.clientId;
    let boxed: string | null;
    if (secret !== null) boxed = d.box.encrypt(secret, secretContext(t.id));
    else if (t.oidc_pending_secret && sameClient(pending(t)?.settings)) boxed = t.oidc_pending_secret;
    else if (t.oidc_secret && t.auth_mode === "oidc" && sameClient(readSettings(t.oidc))) boxed = t.oidc_secret;
    else boxed = null;
    // Re-encrypt a secret carried over from an older key.
    if (boxed && d.box.isStale(boxed)) boxed = d.box.encrypt(d.box.decrypt(boxed, secretContext(t.id)), secretContext(t.id));
    writePending(t.id, settings, { savedBy: { id: by.id, email: by.email }, savedAt: Date.now(), tested: null }, boxed);
  }

  function discardPending(tenant: Tenant): void {
    d.db.prepare("UPDATE tenants SET oidc_pending = NULL, oidc_pending_secret = NULL, updated_at = ? WHERE id = ?").run(Date.now(), tenant.id);
  }

  /** Records a successful test sign-in, if the pending settings are still the ones that were tested. */
  function markTested(tenant: Tenant, fp: string, admin: Admin, subject: string): boolean {
    const t = row(tenant.id)!;
    const p = pending(t);
    if (!p || p.fingerprint !== fp) return false;
    writePending(t.id, p.settings, { savedBy: p.savedBy, savedAt: p.savedAt, tested: { admin: admin.id, email: admin.email, subject, at: Date.now() } }, t.oidc_pending_secret);
    return true;
  }

  /**
   * Switches the tenant to its tested pending provider. Everyone is signed out;
   * passwords and invite links stop working (and are deleted), and admins are
   * matched to their new accounts by verified email at their first sign-in.
   * The admin who tested is linked to the account they tested with.
   */
  function activate(tenant: Tenant): { ok: true; settings: TenantOidcSettings } | { ok: false; error: string } {
    return transaction(d.db, () => {
      const t = row(tenant.id)!;
      const p = pending(t);
      if (!p) return { ok: false as const, error: "There are no new settings to activate." };
      if (!p.tested || Date.now() - p.tested.at > TEST_VALID_MS) return { ok: false as const, error: "Test sign-in with these settings first." };
      const tester = d.db.prepare("SELECT * FROM admins WHERE tenant_id = ? AND id = ? AND disabled_at IS NULL").get(t.id, p.tested.admin) as Admin | undefined;
      if (!tester) return { ok: false as const, error: "The admin who tested these settings can no longer sign in. Test them again." };
      const clash = d.db.prepare("SELECT id FROM admins WHERE tenant_id = ? AND oidc_subject = ? AND id != ?").get(t.id, p.tested.subject, tester.id);
      if (clash) return { ok: false as const, error: "The account you tested with now belongs to another admin. Test again." };
      // Same provider and client as now: accounts stay linked. Otherwise they're
      // unlinked (Entra, for one, gives each app its own subject ids) and admins
      // are matched again by verified email.
      const prev = t.auth_mode === "oidc" ? readSettings(t.oidc) : null;
      const sameClient = !!prev && prev.issuer === p.settings.issuer && prev.clientId === p.settings.clientId;
      const now = Date.now();
      d.db.prepare(`UPDATE tenants SET auth_mode = 'oidc', oidc = ?, oidc_secret = ?, oidc_pending = NULL, oidc_pending_secret = NULL, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(p.settings), t.oidc_pending_secret, now, t.id);
      d.db.prepare("UPDATE admins SET password_hash = NULL WHERE tenant_id = ?").run(t.id);
      if (!sameClient) d.db.prepare("UPDATE admins SET oidc_subject = NULL WHERE tenant_id = ?").run(t.id);
      // MCP client ids belong to one provider.
      if (prev?.issuer !== p.settings.issuer) d.db.prepare("UPDATE tenants SET mcp_clients = '[]' WHERE id = ?").run(t.id);
      d.db.prepare("UPDATE admins SET oidc_subject = ? WHERE tenant_id = ? AND id = ?").run(p.tested.subject, t.id, tester.id);
      d.db.prepare("DELETE FROM user_links WHERE admin_id IN (SELECT id FROM admins WHERE tenant_id = ?)").run(t.id);
      d.db.prepare("DELETE FROM sessions WHERE tenant_id = ?").run(t.id);
      return { ok: true as const, settings: p.settings };
    });
  }

  /**
   * Switches the tenant to email and password. `admin` (who made the change)
   * gets `passwordHash`; everyone is signed out, and the others get invite
   * links from the Admins page.
   */
  function usePasswords(tenant: Tenant, admin: Admin | null, passwordHash: string | null): void {
    transaction(d.db, () => {
      d.db.prepare("UPDATE tenants SET auth_mode = 'password', oidc = NULL, oidc_secret = NULL, mcp_clients = '[]', updated_at = ? WHERE id = ?").run(Date.now(), tenant.id);
      if (admin && passwordHash) d.db.prepare("UPDATE admins SET password_hash = ? WHERE tenant_id = ? AND id = ?").run(passwordHash, tenant.id, admin.id);
      d.db.prepare("DELETE FROM sessions WHERE tenant_id = ?").run(tenant.id);
    });
  }

  /** Back to the server's default (break-glass, from the command line). */
  function useServerDefault(tenant: Tenant): void {
    transaction(d.db, () => {
      d.db.prepare("UPDATE tenants SET auth_mode = NULL, oidc = NULL, oidc_secret = NULL, mcp_clients = '[]', updated_at = ? WHERE id = ?").run(Date.now(), tenant.id);
      d.db.prepare("DELETE FROM sessions WHERE tenant_id = ?").run(tenant.id);
    });
  }

  /** The tenant the server's Keycloak signs in, if any (for MCP). */
  function serverTenantId(): number | undefined {
    const id = d.serverOidc ? d.primaryTenantId() : undefined;
    const t = id === undefined ? undefined : row(id);
    return t && t.auth_mode === null ? t.id : undefined;
  }

  /** Client ids at the tenant's own provider whose access tokens its /mcp accepts. */
  function mcpClients(tenant: Tenant): string[] {
    return readMcpClients(row(tenant.id)?.mcp_clients);
  }
  function setMcpClients(tenant: Tenant, clients: string[]): void {
    d.db.prepare("UPDATE tenants SET mcp_clients = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(clients), Date.now(), tenant.id);
  }

  /**
   * The tenant's own provider as /mcp sees it: only when the tenant uses one,
   * of a kind whose access tokens can be checked, with at least one MCP client.
   * `key` changes whenever the settings or secret do (for caches).
   */
  function mcpProvider(tenant: Tenant): { oidc: Oidc; settings: TenantOidcSettings; clients: string[]; key: string } | null {
    const m = method(tenant);
    if (m.kind !== "tenant" || !m.oidc || !MCP_PRESETS.has(m.settings.preset)) return null;
    const clients = readMcpClients(tenant.mcp_clients);
    if (!clients.length) return null;
    return { oidc: m.oidc, settings: m.settings, clients, key: `${tenant.id}:${fingerprint(tenant.oidc!, tenant.oidc_secret)}` };
  }

  return {
    mcpClients, setMcpClients, mcpProvider,
    method, pending, pendingProvider, savePending, discardPending, markTested, activate, usePasswords, useServerDefault, serverTenantId,
    /** Whether tenants can set up their own provider on this server. */
    tenantProvidersAvailable: !!d.box,
  };
}

export type SignIn = ReturnType<typeof createSignIn>;
