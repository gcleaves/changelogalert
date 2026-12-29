import express, { type Request, type Response, Router } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildMcpServer } from "../mcp/server.js";
import type { TenantRepos } from "../repo/index.js";
import type { Tenant, TenantRepo } from "../repo/tenants.js";
import { clientIp } from "../security/clientIp.js";
import { apiHeaders } from "../security/headers.js";
import { McpAuthError, type McpAuth } from "../security/mcpAuth.js";
import { RateLimiter } from "../security/rateLimit.js";

const METADATA_PATH = "/.well-known/oauth-protected-resource";

/** A tenant's MCP endpoint. `prefix` is the tenant's path ("/acme", or "" in single-tenant mode). */
export const mcpUrl = (publicUrl: string, prefix: string) => `${publicUrl}${prefix}/mcp`;
/** RFC 9728: the metadata for a resource with a path lives at the well-known path plus that path. */
const metadataUrl = (publicUrl: string, prefix: string) => `${publicUrl}${METADATA_PATH}${prefix}/mcp`;

const rpcError = (res: Response, status: number, message: string, headers: Record<string, string> = {}) => {
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.status(status).json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null });
};

interface GlobalDeps {
  tenants: TenantRepo;
  publicUrl: string;
  /** Issuer that signs tokens for a tenant's /mcp; null when only API tokens work there. */
  authorizationServer: (tenantId: number) => string | null;
  /** Single-tenant mode: the tenant served at the root (its /mcp is at /mcp), else null. */
  rootTenant: (() => Tenant | undefined) | null;
}

/**
 * Routes outside any tenant: each tenant's OAuth protected-resource metadata,
 * and answers at the old single-tenant addresses pointing to the new ones.
 */
export function mcpGlobalRoutes(d: GlobalDeps): Router {
  const r = Router();

  const metadata = (res: Response, tenant: Tenant | undefined, prefix: string) => {
    const issuer = tenant && d.authorizationServer(tenant.id);
    if (!tenant || !issuer) return void res.status(404).json({ error: "not_found" });
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.json({
      resource: mcpUrl(d.publicUrl, prefix),
      authorization_servers: [issuer],
      scopes_supported: ["openid", "profile", "email"],
      bearer_methods_supported: ["header"],
      resource_name: d.rootTenant ? "Changelog Alert" : `Changelog Alert (${tenant.name})`,
      resource_documentation: `${d.publicUrl}${prefix}/account`,
    });
  };

  if (d.rootTenant) {
    const root = d.rootTenant;
    r.get(`${METADATA_PATH}/mcp`, apiHeaders, (_req, res) => metadata(res, root(), ""));
    r.use(METADATA_PATH, apiHeaders, (_req, res) => void res.status(404).json({ error: "not_found" }));
    return r;
  }

  r.get(`${METADATA_PATH}/:tenant/mcp`, apiHeaders, (req, res) => {
    const tenant = d.tenants.active(String(req.params.tenant));
    metadata(res, tenant, tenant ? `/${tenant.slug}` : "");
  });

  // MCP clients don't follow redirects on POST, so the old address says where to go.
  const moved = (_req: Request, res: Response) => {
    const tenants = d.tenants.list().filter((t) => t.disabled_at === null);
    const where = tenants.length === 1 ? ` Use ${mcpUrl(d.publicUrl, `/${tenants[0]!.slug}`)}.` : " Each organization has its own: <server>/<organization>/mcp.";
    rpcError(res, 404, `The MCP endpoint has moved.${where}`);
  };
  r.all("/mcp", apiHeaders, moved);
  r.get([METADATA_PATH, `${METADATA_PATH}/mcp`], apiHeaders, (_req, res) => void res.status(404).json({ error: "not_found" }));
  return r;
}

interface TenantDeps {
  auth: McpAuth;
  publicUrl: string;
  selfOrigin: string;
  authorizationServer: (tenantId: number) => string | null;
  /** A tenant's path: "/acme", or "" in single-tenant mode. */
  prefix: (tenant: Tenant) => string;
}

/**
 * The MCP endpoint of one tenant (Streamable HTTP, stateless), mounted at
 * /:tenant/mcp. Each POST is authenticated on its own with a bearer token: an
 * API token from the dashboard or a Keycloak access token, which must belong
 * to this tenant. No cookies are read, so the dashboard's CSRF rules don't
 * apply and a browser session can't be borrowed by another site.
 */
export function tenantMcpRoutes(d: TenantDeps): Router {
  const r = Router();
  const failedAuth = new RateLimiter(30, 15 * 60_000);
  const calls = new RateLimiter(240, 60_000);

  r.all("/mcp", apiHeaders, async (req: Request, res: Response, next) => {
    const repos = res.locals.repos as TenantRepos;
    const slug = repos.tenant.slug;
    const prefix = d.prefix(repos.tenant);
    const challenge = (err?: McpAuthError) => {
      const parts = [d.authorizationServer(repos.tenant.id) ? `resource_metadata="${metadataUrl(d.publicUrl, prefix)}"` : `realm="changelog-alert"`];
      // Header values must be plain ASCII; messages can hold a tenant's label or an email.
      if (err?.code) parts.push(`error="${err.code}"`, `error_description="${err.message.replace(/["\\]/g, "'").replace(/[^\x20-\x7e]/g, "?")}"`);
      return `Bearer ${parts.join(", ")}`;
    };

    // DNS-rebinding and cross-site defence: browsers send Origin, and only our
    // own pages may call us from one. MCP clients outside a browser send none.
    const origin = req.get("origin");
    if (origin && origin !== d.selfOrigin) return rpcError(res, 403, "Cross-origin requests are not allowed.");
    if (req.method !== "POST") return rpcError(res, 405, "Use POST: this server is stateless and has no event stream.", { Allow: "POST" });

    const ip = clientIp(req);
    if (failedAuth.isBlocked(ip)) {
      return rpcError(res, 429, "Too many failed sign-ins. Wait a few minutes.", { "Retry-After": String(failedAuth.retryAfterSeconds(ip)) });
    }
    let principal;
    try {
      principal = await d.auth.authenticate(req.get("authorization"), { repos, resource: mcpUrl(d.publicUrl, prefix) });
    } catch (err) {
      if (!(err instanceof McpAuthError)) return next(err);
      if (err.status === 401 && err.code) failedAuth.hit(ip);
      if (err.status === 503) return rpcError(res, 503, err.message, { "Retry-After": "30" });
      return rpcError(res, err.status, err.message, { "WWW-Authenticate": challenge(err) });
    }
    const who = `admin:${principal.admin.id}`;
    if (!calls.hit(who)) return rpcError(res, 429, "Too many requests. Slow down.", { "Retry-After": String(calls.retryAfterSeconds(who)) });

    express.json({ limit: "256kb" })(req, res, async (parseErr?: unknown) => {
      if (parseErr) return rpcError(res, 400, "The request body is not valid JSON.");
      const server = buildMcpServer({
        admin: principal.admin, access: principal.access, projectIds: principal.projectIds, projects: repos.projects, collections: repos.collections, entries: repos.entries, limits: repos.limits,
        publicUrl: d.publicUrl, dashboardUrl: `${d.publicUrl}${prefix}`,
        onToolCall: (tool, ok) => console.info(`[mcp] ${slug}: ${principal.admin.email} (${principal.via}) ${tool}${ok ? "" : " failed"}`),
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => { void transport.close(); void server.close(); });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        next(err);
      }
    });
  });

  return r;
}
