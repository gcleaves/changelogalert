import type { Admin, AdminRepo } from "../repo/admins.js";
import { NO_LIMITS, type TenantLimits } from "../extensions.js";
import { OidcLoginError, type OidcIdentity } from "./oidc.js";

/**
 * Finds or creates the admin for a Keycloak account that holds the admin role.
 * Used by the dashboard sign-in and by Keycloak tokens on the MCP endpoint, so
 * both map a person to the same admin.
 */
export function provisionOidcAdmin(admins: AdminRepo, id: OidcIdentity, limits: TenantLimits = NO_LIMITS): Admin {
  let admin = admins.byOidcSubject(id.subject);
  if (!admin) {
    const existing = admins.byEmail(id.email);
    if (existing) {
      // Link an existing (password) admin only on a verified email, and never
      // take over an admin already tied to another Keycloak account.
      if (existing.oidc_subject || !id.emailVerified) {
        throw new OidcLoginError(`An admin with the email ${id.email} already exists and can't be linked to this Keycloak account. Verify the email in Keycloak, or ask another admin to remove the old account.`, 409);
      }
      admins.linkOidc(existing.id, id.subject);
      admin = existing;
    } else {
      const refused = limits.refuse("admin.add");
      if (refused) throw new OidcLoginError(refused, 403);
      admin = admins.byId(admins.createOidc(id.email, id.name, id.subject))!;
    }
  }
  if (admin.disabled_at !== null) {
    throw new OidcLoginError("Your Changelog Alert account is disabled. Ask another admin to enable it.", 403);
  }
  if (!admins.updateProfile(admin.id, id.email, id.name)) {
    console.warn(`[oidc] kept old email for admin ${admin.id}: ${id.email} belongs to another admin`);
  }
  return admins.byId(admin.id)!;
}
