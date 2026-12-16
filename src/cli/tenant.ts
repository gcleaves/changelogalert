import { loadConfig } from "../config.js";
import { openDatabase, type DB } from "../db.js";
import { tenantRepos, type TenantRepos } from "../repo/index.js";
import { TenantRepo } from "../repo/tenants.js";

/**
 * Opens the database and picks the tenant a command works on: --tenant <slug>
 * (or TENANT=<slug>), else DEFAULT_TENANT_SLUG, else the only tenant.
 * Returns the remaining arguments too.
 */
export function openTenant(argv = process.argv.slice(2)): { db: DB; repos: TenantRepos; args: string[] } {
  const config = loadConfig();
  const db = openDatabase(config.databasePath, { defaultTenant: config.defaultTenant ?? undefined });
  const args = [...argv];
  let slug = process.env.TENANT?.trim() || undefined;
  const i = args.indexOf("--tenant");
  if (i >= 0) { slug = args[i + 1]; args.splice(i, 2); }
  slug ??= config.defaultTenant?.slug;
  const tenants = new TenantRepo(db);
  const all = tenants.list();
  const tenant = slug ? tenants.bySlug(slug) : all.length === 1 ? all[0] : undefined;
  if (!tenant) {
    const known = all.map((t) => t.slug).join(", ") || "none";
    throw new Error(slug ? `No tenant "${slug}" (tenants: ${known}).` : `Say which tenant with --tenant <slug> (tenants: ${known}).`);
  }
  return { db, repos: tenantRepos(db, tenant), args };
}
