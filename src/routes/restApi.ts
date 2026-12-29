import express, { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { ExportFile } from "../content/exchange.js";
import { buildOperations, ToolError } from "../mcp/server.js";
import type { TenantRepos } from "../repo/index.js";
import type { Tenant } from "../repo/tenants.js";
import { McpAuthError, type McpAuth } from "../security/mcpAuth.js";
import { clientIp } from "../security/clientIp.js";
import { RateLimiter } from "../security/rateLimit.js";

interface Deps {
  auth: McpAuth;
  publicUrl: string;
  /** A tenant's path: "/acme", or "" in single-tenant mode. */
  prefix: (tenant: Tenant) => string;
}

/**
 * A small REST API for scripts and CI, at /:tenant/api/v1, authenticated with
 * the dashboard's API tokens. Each route runs the MCP tool of the same job,
 * so both check input and access (read, draft, write) in the same way.
 */
export function restApiRoutes(d: Deps): Router {
  const r = Router();
  const failedAuth = new RateLimiter(30, 15 * 60_000);
  const calls = new RateLimiter(240, 60_000);

  const fail = (res: Response, status: number, message: string, details?: unknown) =>
    void res.status(status).json({ error: message, ...(details ? { details } : {}) });

  r.use("/api/v1", (req: Request, res: Response, next: NextFunction) => {
    // Served at the root in single-tenant mode, where /api/v1/widget is the widget's.
    if (req.path === "/widget" || req.path.startsWith("/widget/")) return next("router");
    res.set("Cache-Control", "no-store");
    res.set("X-Content-Type-Options", "nosniff");
    // Not for browsers: no CORS, and a page of another site can't send the token anyway.
    if (req.get("origin")) return fail(res, 403, "Cross-origin requests are not allowed.");
    const ip = clientIp(req);
    if (failedAuth.isBlocked(ip)) {
      res.set("Retry-After", String(failedAuth.retryAfterSeconds(ip)));
      return fail(res, 429, "Too many failed attempts. Wait a few minutes.");
    }
    const repos = res.locals.repos as TenantRepos;
    try {
      res.locals.principal = d.auth.apiToken(req.get("authorization"), { repos, resource: "" });
    } catch (err) {
      if (!(err instanceof McpAuthError)) return next(err);
      if (err.status === 401) failedAuth.hit(ip);
      res.set("WWW-Authenticate", `Bearer realm="changelog-alert"${err.code ? `, error="${err.code}"` : ""}`);
      return fail(res, err.status, err.message);
    }
    const who = `admin:${res.locals.principal.admin.id}`;
    if (!calls.hit(who)) {
      res.set("Retry-After", String(calls.retryAfterSeconds(who)));
      return fail(res, 429, "Too many requests. Slow down.");
    }
    express.json({ limit: "256kb" })(req, res, (err?: unknown) => (err ? fail(res, 400, "The request body is not valid JSON.") : next()));
  });

  /**
   * Runs an operation with the URL's parameters, the query string and the
   * JSON body as its arguments (the URL wins). `created` turns 200 into 201.
   */
  const op = (name: string, args: (req: Request) => Record<string, unknown>, created?: (out: Record<string, unknown>) => boolean,
    audit?: (out: Record<string, unknown>, repos: TenantRepos) => [action: string, detail: Record<string, unknown>]) =>
    (req: Request, res: Response) => {
      const repos = res.locals.repos as TenantRepos;
      const principal = res.locals.principal;
      const ops = buildOperations({
        admin: principal.admin, access: principal.access, projectIds: principal.projectIds, projects: repos.projects, collections: repos.collections,
        entries: repos.entries, limits: repos.limits, publicUrl: d.publicUrl, dashboardUrl: `${d.publicUrl}${d.prefix(repos.tenant)}`,
      });
      const o = ops.get(name);
      if (!o) return fail(res, 403, principal.access === "read" ? "This token is read only." : "This token can only create and edit drafts.");
      const parsed = z.object(o.shape).strict().safeParse(args(req));
      if (!parsed.success) {
        return fail(res, 422, "Some fields are invalid.", parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })));
      }
      try {
        const out = o.run(parsed.data) as Record<string, unknown>;
        console.info(`[api] ${repos.tenant.slug}: ${principal.admin.email} (${principal.via}) ${name}`);
        if (audit) repos.audit.record({ id: principal.admin.id, email: principal.admin.email }, ...audit(out, repos), clientIp(req));
        res.status(created?.(out) ? 201 : 200).json(out);
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
        console.info(`[api] ${repos.tenant.slug}: ${principal.admin.email} (${principal.via}) ${name} failed`);
        fail(res, err.status, err.message);
      }
    };

  const body = (req: Request): Record<string, unknown> => (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {});
  const id = (v: unknown) => (/^\d{1,12}$/.test(String(v)) ? Number(v) : String(v));
  /** Query values are text: numbers are turned back into numbers. */
  const query = (req: Request, numbers: string[] = []) => Object.fromEntries(Object.entries(req.query)
    .filter(([, v]) => typeof v === "string")
    .map(([k, v]) => [k, numbers.includes(k) && /^\d+$/.test(v as string) ? Number(v) : v]));

  r.get("/api/v1/projects", op("list_projects", () => ({})));
  r.get("/api/v1/projects/:project", op("get_project", (req) => ({ project: req.params.project })));
  r.get("/api/v1/projects/:project/export", op("export_changes", (req) => ({ project: req.params.project }), undefined, (out, repos) => {
    const file = out as unknown as ExportFile;
    return ["entries.exported", { project: repos.projects.bySlug(file.project.slug)?.id, count: file.updates.length, via: "API" }];
  }));
  r.get("/api/v1/projects/:project/changes", op("list_changes", (req) => ({ ...query(req, ["limit"]), project: req.params.project })));
  r.post("/api/v1/projects/:project/changes", op("create_change", (req) => ({ ...body(req), project: req.params.project }), (out) => !out.already_existed));
  r.get("/api/v1/projects/:project/changes/:id", op("get_change", (req) => ({ project: req.params.project, change_id: id(req.params.id) })));
  r.patch("/api/v1/projects/:project/changes/:id", op("update_change", (req) => ({ ...body(req), project: req.params.project, change_id: id(req.params.id) })));
  r.post("/api/v1/projects/:project/changes/:id/publish", op("publish_change", (req) => ({ ...body(req), project: req.params.project, change_id: id(req.params.id) })));
  r.post("/api/v1/projects/:project/changes/:id/unpublish", op("unpublish_change", (req) => ({ project: req.params.project, change_id: id(req.params.id) })));
  r.delete("/api/v1/projects/:project/changes/:id", op("delete_change", (req) => ({ project: req.params.project, change_id: id(req.params.id) })));
  r.post("/api/v1/projects/:project/releases/:release/publish", op("publish_release", (req) => ({ project: req.params.project, release: req.params.release })));
  r.use("/api/v1", (_req, res) => fail(res, 404, "No such API route. See docs/api.md."));

  return r;
}
