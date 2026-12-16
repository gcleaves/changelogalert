import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The current request's tenant path prefix ("/acme"), so every dashboard link,
 * form action and redirect stays inside its tenant without threading the
 * prefix through every view. Set once per request by the tenant router, after
 * body parsing (stream callbacks don't carry the async context).
 */
const base = new AsyncLocalStorage<string>();

export function runWithTenantBase<T>(prefix: string, fn: () => T): T {
  return base.run(prefix, fn);
}

/**
 * A path inside the current tenant: tp("/projects") → "/acme/projects".
 * Throws outside a tenant request, so a missing prefix fails loudly in tests
 * instead of producing a link into no tenant.
 */
export function tp(path: string): string {
  const prefix = base.getStore();
  if (prefix === undefined) throw new Error(`tp("${path}") called outside a tenant request`);
  if (!path.startsWith("/")) throw new Error(`tp() needs an absolute path, got "${path}"`);
  return prefix + path;
}

/** The current tenant's prefix, e.g. "/acme". */
export function tenantBase(): string {
  return tp("/").slice(0, -1);
}
