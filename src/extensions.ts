import type { Express, Request, RequestHandler, Response, Router } from "express";
import type { Admin } from "./repo/admins.js";
import type { TenantRepos } from "./repo/index.js";
import type { Tenant } from "./repo/tenants.js";
import type { SafeHtml } from "./views/html.js";

/**
 * Extension points, for code that runs this server with more on top (such as a
 * hosted service with plans and billing) without changing these files. A server
 * started without extensions (`npm start`, the Docker image) has no limits and
 * none of the extra pages.
 */

/** What a tenant's plan may refuse. Checked for the tenant's own admins, never for operators or the CLIs. */
export type Limited =
  /** Creating a project. */
  | "project.create"
  /** Creating a collection. */
  | "collection.create"
  /** Adding an admin: an invite, or someone joining by the sign-in rules. */
  | "admin.add"
  /** Saving custom CSS, and applying it in the widget. */
  | "customCss"
  /** Giving an update an audience. Audiences already saved keep filtering. */
  | "audiences"
  /** Setting up the tenant's own sign-in provider. */
  | "signIn.provider"
  /** Reading the audit log. Events are recorded either way. */
  | "audit.view";

/** Refuses an action with a message for the admin, or allows it (undefined). */
export interface TenantLimits {
  refuse(what: Limited): string | undefined;
}

export const NO_LIMITS: TenantLimits = { refuse: () => undefined };

/** What dashboard pages added by an extension can use. They run after sign-in and CSRF checks. */
export interface DashboardHelpers {
  repos(res: Response): TenantRepos;
  admin(res: Response): Admin;
  render(req: Request, res: Response, title: string, body: SafeHtml, opts?: { status?: number }): void;
  /** Records an event in the tenant's audit log, as the signed-in admin. */
  audit(req: Request, res: Response, action: string, detail?: Record<string, unknown>): void;
  /** Sends the admin to sign in again unless they did in the last 15 minutes; `key` is one of `dashboard.reauth`. */
  requireRecentSignIn(key: string): RequestHandler;
}

export interface Extensions {
  /** Plan limits for a tenant, by id. Called on each check, so a plan change applies at once. */
  limit?(tenantId: number, what: Limited): string | undefined;
  /** Shows "Powered by Changelog Alert" in the tenant's widgets, linking to `url` (https). */
  widgetBranding?(tenantId: number): { url: string } | undefined;
  /**
   * Called on every widget feed request, after its checks pass: for counting
   * active users. `userKey` is null for visitors without an id. Must be quick
   * and must not throw.
   */
  onWidgetFeed?(tenantId: number, userKey: string | null): void;
  /** Replaces the landing page at / (multitenant mode only). */
  landing?: RequestHandler;
  /** Extra routes outside every tenant, such as sign-up or a payment provider's webhook. Mounted before the tenant routes. */
  routes?(app: Express): void;
  dashboard?: {
    /** Extra links in the dashboard's top bar; `path` is inside the tenant, such as "/billing". */
    nav?(tenant: Tenant): { label: string; path: string }[];
    /** Extra pages in the tenant's dashboard, only for signed-in admins. */
    routes?(r: Router, h: DashboardHelpers): void;
    /** Keys for requireRecentSignIn, and the dashboard path to return to after signing in again. */
    reauth?: Record<string, string>;
  };
}

/** A tenant's limits from the extensions, or none. */
export function limitsFor(ext: Extensions, tenantId: number): TenantLimits {
  const limit = ext.limit;
  return limit ? { refuse: (what) => limit(tenantId, what) } : NO_LIMITS;
}
