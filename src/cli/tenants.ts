import { pathToFileURL } from "node:url";
import { z } from "zod";
import { loadConfig, type AppConfig } from "../config.js";
import { openDatabase, transaction, type DB } from "../db.js";
import { SessionRepo } from "../repo/admins.js";
import { PlatformAuditRepo } from "../repo/audit.js";
import { tenantRepos } from "../repo/index.js";
import { TenantRepo, type Tenant } from "../repo/tenants.js";

/*
 * Manage tenants from the command line, as the operator console does, for
 * servers without one (it needs the server's own sign-in provider):
 *   npm run tenant -- list
 *   npm run tenant -- create <slug> <first admin's email> [name]
 *   npm run tenant -- rename <slug> <new slug> [new name]
 *   npm run tenant -- disable <slug>
 *   npm run tenant -- enable <slug>
 *   npm run tenant -- delete <slug> --confirm <slug>
 * Changes go in the tenant's audit log, as done from the command line.
 */

export const TENANT_USAGE = `Usage:
  tenant list
  tenant create <slug> <first admin's email> [name]
  tenant rename <slug> <new slug> [new name]
  tenant disable <slug>
  tenant enable <slug>
  tenant delete <slug> --confirm <slug>`;

/** A mistake in the command: its message is for the person who typed it. */
export class TenantCommandError extends Error {}

const Email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const cleanName = (v: string) => v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

/** Runs one command and returns what to print. Throws TenantCommandError for a mistake. */
export function tenantCommand(db: DB, config: AppConfig, args: string[]): string[] {
  const tenants = new TenantRepo(db);
  const audit = new PlatformAuditRepo(db);
  const record = (action: string, detail: Record<string, unknown>, t: Tenant | null) => audit.record("cli", action, { ...detail, via: "cli" }, null, t?.id ?? null);
  const defaultSlug = config.defaultTenant?.slug ?? null;
  const [cmd, ...rest] = args;
  const find = (slug: string | undefined): Tenant => {
    const t = slug ? tenants.bySlug(slug) : undefined;
    if (!t) throw new TenantCommandError(slug ? `No tenant "${slug}". See: tenant list` : TENANT_USAGE);
    return t;
  };
  const isDefault = (t: Tenant) => t.slug === defaultSlug;
  const needsDefault = () => {
    if (!defaultSlug) throw new TenantCommandError("Set DEFAULT_TENANT_SLUG first, so the server knows which tenant its own sign-in and old URLs belong to.");
  };

  switch (cmd) {
    case "list": {
      const rows = tenants.listWithCounts();
      if (!rows.length) return ["No tenants."];
      return rows.map((t) => `${t.slug}\t${t.name}\t${t.admins} admin${t.admins === 1 ? "" : "s"}, ${t.projects} project${t.projects === 1 ? "" : "s"}${t.disabled_at !== null ? "\tdisabled" : ""}${isDefault(t) ? "\tdefault" : ""}`);
    }

    case "create": {
      if (config.singleTenant) throw new TenantCommandError("SINGLE_TENANT is on: this server serves one tenant. Turn it off to have several.");
      needsDefault();
      const [slugArg, emailArg, ...nameParts] = rest;
      const slug = (slugArg ?? "").trim().toLowerCase();
      const problem = slug ? tenants.slugProblem(slug) : TENANT_USAGE;
      if (problem) throw new TenantCommandError(problem);
      const email = Email.safeParse(emailArg ?? "");
      if (!email.success) throw new TenantCommandError(`Give the first admin's email. ${TENANT_USAGE}`);
      const name = cleanName(nameParts.join(" ")) || slug;
      const { tenant, token } = transaction(db, () => {
        const t = tenants.byId(tenants.create(slug, name))!;
        const repos = tenantRepos(db, t);
        const adminId = repos.admins.createInvited(email.data, "");
        return { tenant: t, token: repos.links.create(adminId, "invite", null) };
      });
      record("tenant.created", { tenant: tenant.id, slug, name, first_admin: email.data }, tenant);
      return [
        `Tenant ${slug} created: ${config.publicUrl}/${slug}/`,
        `Send ${email.data} this invite link (it works once, for 72 hours):`,
        `${config.publicUrl}/${slug}/welcome/${token}`,
      ];
    }

    case "rename": {
      const t = find(rest[0]);
      const slug = (rest[1] ?? "").trim().toLowerCase();
      if (!slug) throw new TenantCommandError(TENANT_USAGE);
      if (isDefault(t) && slug !== t.slug) throw new TenantCommandError("The default tenant's slug is set by DEFAULT_TENANT_SLUG. Change that setting instead.");
      const problem = tenants.slugProblem(slug, t.id);
      if (problem) throw new TenantCommandError(problem);
      const name = cleanName(rest.slice(2).join(" ")) || t.name;
      tenants.rename(t.id, slug, name);
      record("tenant.renamed", { tenant: t.id, from: t.slug, to: slug, ...(name !== t.name ? { name } : {}) }, t);
      return [`Tenant ${t.slug} is now ${slug}${name !== t.name ? ` (${name})` : ""}. Its old addresses redirect for a while.`];
    }

    case "disable":
    case "enable": {
      needsDefault();
      const t = find(rest[0]);
      const disable = cmd === "disable";
      if ((t.disabled_at !== null) === disable) return [`Tenant ${t.slug} is already ${disable ? "disabled" : "enabled"}.`];
      tenants.setDisabled(t.id, disable);
      if (disable) new SessionRepo(db, config.sessionIdleMs, config.sessionMaxMs).destroyAllInTenant(t.id);
      record(disable ? "tenant.disabled" : "tenant.enabled", { tenant: t.id, slug: t.slug }, t);
      return [disable
        ? `Tenant ${t.slug} is disabled: its dashboard, MCP endpoint and widgets stop, and its admins were signed out. Nothing was deleted.`
        : `Tenant ${t.slug} is enabled again.`];
    }

    case "delete": {
      needsDefault();
      const t = find(rest[0]);
      if (isDefault(t)) throw new TenantCommandError("The default tenant (DEFAULT_TENANT_SLUG) can't be deleted.");
      const i = rest.indexOf("--confirm");
      if (i < 0 || rest[i + 1] !== t.slug) throw new TenantCommandError(`This deletes ${t.slug} and everything in it for good. To go ahead: tenant delete ${t.slug} --confirm ${t.slug}`);
      const repos = tenantRepos(db, t);
      const counts = { projects: repos.projects.list().length, admins: repos.admins.count() };
      transaction(db, () => tenants.delete(t.id));
      record("tenant.deleted", { tenant: t.id, slug: t.slug, name: t.name, ...counts }, null);
      return [`Tenant ${t.slug} deleted, with its ${counts.projects} project${counts.projects === 1 ? "" : "s"} and ${counts.admins} admin${counts.admins === 1 ? "" : "s"}.`];
    }

    default:
      throw new TenantCommandError(TENANT_USAGE);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig();
  const db = openDatabase(config.databasePath, { defaultTenant: config.defaultTenant ?? undefined });
  try {
    for (const line of tenantCommand(db, config, process.argv.slice(2))) console.log(line);
  } catch (err) {
    if (!(err instanceof TenantCommandError)) throw err;
    console.error(err.message);
    process.exit(2);
  }
}
