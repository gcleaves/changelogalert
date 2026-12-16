import type { DB } from "../db.js";
import { NO_LIMITS, type TenantLimits } from "../extensions.js";
import { AdminRepo } from "./admins.js";
import { AuditRepo } from "./audit.js";
import { CollectionRepo } from "./collections.js";
import { EntryRepo } from "./entries.js";
import { ProjectRepo } from "./projects.js";
import type { Tenant } from "./tenants.js";
import { UserLinkRepo } from "./userLinks.js";

/**
 * The repositories a request for one tenant may use. Route handlers, MCP tools
 * and views get only these, so they can't reach another tenant's data.
 */
export interface TenantRepos {
  tenant: Tenant;
  projects: ProjectRepo;
  collections: CollectionRepo;
  entries: EntryRepo;
  admins: AdminRepo;
  links: UserLinkRepo;
  audit: AuditRepo;
  /** What the tenant's plan refuses (extensions.ts); nothing for operators and CLIs. */
  limits: TenantLimits;
}

export function tenantRepos(db: DB, tenant: Tenant, limits: TenantLimits = NO_LIMITS): TenantRepos {
  const id = tenant.id;
  return {
    tenant, projects: new ProjectRepo(db, id), collections: new CollectionRepo(db, id), entries: new EntryRepo(db, id), admins: new AdminRepo(db, id),
    links: new UserLinkRepo(db, id), audit: new AuditRepo(db, id), limits,
  };
}
