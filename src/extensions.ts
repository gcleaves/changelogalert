import { existsSync } from "node:fs";
import type { Express, Request, RequestHandler, Response, Router } from "express";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import type { Admin } from "./repo/admins.js";
import type { TenantRepos } from "./repo/index.js";
import type { Tenant } from "./repo/tenants.js";
import type { GuideLink } from "./views/assistantPrompt.js";
import type { SafeHtml } from "./views/html.js";
import type { SitemapPage } from "./routes/seo.js";

/**
 * Extension points, for code that runs this server with more on top (such as a
 * hosted service with plans and billing) without changing these files. A server
 * started without extensions (`npm start`, the Docker image) has no limits and
 * none of the extra pages.
 *
 * To add extensions, put an `extensions/index.ts` at the repository's root
 * (this repository has none) whose default export is an ExtensionsFactory.
 * It's compiled with the server and loaded at start. Being a folder of its own,
 * a fork that adds one can keep merging this repository without conflicts.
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
  /** Adding a language to a project. Languages already added stay. */
  | "languages"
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
  /** The signed-in admin's CSRF token, for forms (field `_csrf`). */
  csrf(req: Request, res: Response): string;
  /** Records an event in the tenant's audit log, as the signed-in admin. */
  audit(req: Request, res: Response, action: string, detail?: Record<string, unknown>): void;
  /** Sends the admin to sign in again unless they did in the last 15 minutes; `key` is one of `dashboard.reauth`. */
  requireRecentSignIn(key: string): RequestHandler;
}

/** What operator console pages added by an extension can use. They run after the operator's sign-in and CSRF checks. */
export interface PlatformHelpers {
  render(req: Request, res: Response, title: string, body: SafeHtml, status?: number): void;
  /** The operator's CSRF token, for forms (field `_csrf`). */
  csrf(res: Response): string;
  /** Records an event in the tenant's audit log, as the signed-in operator. */
  audit(req: Request, res: Response, tenant: Tenant, action: string, detail?: Record<string, unknown>): void;
  /** Asks the operator to sign in again unless they did in the last 15 minutes, like the console's own changes. */
  recent: RequestHandler;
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
  /**
   * Additions to the built-in landing page at / (multitenant mode), such as a
   * hosted service's pricing and sign-up. Called on each request; not used
   * when `landing` replaces the page.
   */
  landingExtras?(): LandingExtras;
  /** Pages the extensions add, for /sitemap.xml (paths on this site). Called on each request for it. */
  sitemap?(): SitemapPage[];
  /** Extra routes outside every tenant, such as sign-up or a payment provider's webhook. Mounted before the tenant routes. */
  routes?(app: Express): void;
  dashboard?: {
    /** Extra links in the dashboard's top bar; `path` is inside the tenant, such as "/billing". */
    nav?(tenant: Tenant): { label: string; path: string }[];
    /** Extra pages in the tenant's dashboard, only for signed-in admins. */
    routes?(r: Router, h: DashboardHelpers): void;
    /** Keys for requireRecentSignIn, and the dashboard path to return to after signing in again. */
    reauth?: Record<string, string>;
    /**
     * Sites the dashboard's forms may lead to, such as a payment provider's
     * checkout (https origins). Browsers apply the CSP's form-action to the
     * redirect after a form is posted, so a form that redirects there needs it.
     */
    formActionOrigins?: string[];
    /** A notice at the top of every dashboard page, such as a usage warning. Plain text. */
    notice?(tenant: Tenant): string | undefined;
    /** Guides (Markdown, at public addresses) that the Embed tab's assistant prompt says to read, instead of this repository's. */
    widgetGuides?: GuideLink[];
  };
  /** Public changelog pages (/<tenant>/changelog/<slug>). */
  publicPage?: {
    /**
     * Links in a small footer, such as "Report abuse". `href` must be https: or
     * mailto:; others are dropped. `pageUrl` is the page's own address.
     */
    footerLinks?(tenant: Tenant, pageUrl: string): FooterLink[];
  };
  /** The operator console (/platform). */
  platform?: {
    /** Extra links in the console's top bar; `path` is under /platform, such as "/signups". */
    nav?: { label: string; path: string }[];
    /** An extra column in the tenants list. */
    column?: { label: string; cell(tenant: Tenant): SafeHtml | string };
    /** An extra section on a tenant's page, after its details. */
    tenantSection?(tenant: Tenant, csrf: string): SafeHtml;
    /** Extra console pages under /platform, only for signed-in operators. */
    routes?(r: Router, h: PlatformHelpers): void;
  };
}

export interface FooterLink {
  label: string;
  href: string;
}

/** Additions to the built-in landing page. Links may be paths on this site, https: or mailto:. */
export interface LandingExtras {
  /** Links in the top bar, before "Sign in". */
  nav?: FooterLink[];
  /** Buttons under the hero's text; the first is the main one. */
  actions?: FooterLink[];
  /**
   * Sections after the built-in ones. They can use the page's classes:
   * section, h2, .sub, .grid (.grid.four for four columns), .card, .price (inside a .card), .actions, .btn (.btn.primary).
   */
  sections?: SafeHtml;
  /** Links in the footer. */
  footer?: FooterLink[];
}

/** Only links that are safe to show on a public page. */
export const safeFooterLinks = (links: FooterLink[] | undefined): FooterLink[] =>
  (links ?? []).filter((l) => /^(https:\/\/|mailto:)/i.test(l.href) && l.label.trim() !== "").slice(0, 5);

/** A tenant's limits from the extensions, or none. */
export function limitsFor(ext: Extensions, tenantId: number): TenantLimits {
  const limit = ext.limit;
  return limit ? { refuse: (what) => limit(tenantId, what) } : NO_LIMITS;
}

/** What an `extensions/index.ts` exports by default. Called once at start, before the server listens. */
export type ExtensionsFactory = (ctx: { db: DB; config: AppConfig }) => Extensions | Promise<Extensions>;

/**
 * Loads `index.js` (or, under tsx, `index.ts`) from `dir` and calls its default
 * export. Undefined when the folder has neither, as in this repository. A folder
 * whose default export isn't a function is refused: better not to start than to
 * run without the limits someone meant to apply.
 */
export async function loadExtensions(ctx: { db: DB; config: AppConfig }, dir: URL = new URL("../extensions/", import.meta.url)): Promise<Extensions | undefined> {
  const js = new URL("index.js", dir);
  if (!existsSync(js) && !existsSync(new URL("index.ts", dir))) return undefined;
  const mod = (await import(js.href)) as { default?: unknown };
  if (typeof mod.default !== "function") throw new Error(`${js.pathname} must export a default function (an ExtensionsFactory).`);
  return await (mod.default as ExtensionsFactory)(ctx);
}
