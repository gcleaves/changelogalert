import path from "node:path";
import express, { type NextFunction, type Request, type Response, Router } from "express";
import { PUBLIC_DIR } from "./assets.js";
import type { AppConfig } from "./config.js";
import type { DB } from "./db.js";
import { SessionRepo } from "./repo/admins.js";
import { ApiTokenRepo } from "./repo/apiTokens.js";
import { FeedRepo } from "./repo/entries.js";
import { purgeOldAudit } from "./repo/audit.js";
import { tenantRepos, type TenantRepos } from "./repo/index.js";
import { purgeExpiredLinks } from "./repo/userLinks.js";
import { ProjectRepo, PublicProjectRepo, type Project } from "./repo/projects.js";
import { PublicCollectionRepo } from "./repo/collections.js";
import { TenantRepo, type Tenant } from "./repo/tenants.js";
import { adminRoutes } from "./routes/admin.js";
import { mcpGlobalRoutes, tenantMcpRoutes } from "./routes/mcp.js";
import { restApiRoutes } from "./routes/restApi.js";
import { platformRoutes, PLATFORM_SESSION_IDLE_MS, PLATFORM_SESSION_MAX_MS } from "./routes/platform.js";
import { PlatformSessionRepo } from "./repo/platform.js";
import { widgetApi } from "./routes/widgetApi.js";
import { publicPageRoutes } from "./routes/publicPage.js";
import { finderRoutes } from "./routes/finder.js";
import { publicChangelogPages, seoRoutes } from "./routes/seo.js";
import { landingCsp, landingPage } from "./views/landing.js";
import { createNotifier } from "./notify/webhooks.js";
import { createAuth } from "./security/auth.js";
import { TRUSTED_PROXIES } from "./security/clientIp.js";
import { createMcpAuth } from "./security/mcpAuth.js";
import { FEED_MAX_BYTES, FEED_TIMEOUT_MS } from "./content/feedImport.js";
import { createGuardedFetch } from "./security/guardedFetch.js";
import { createOidc } from "./security/oidc.js";
import { createSecretBox } from "./security/secretBox.js";
import { createSignIn } from "./security/signIn.js";
import { adminHeaders, baseHeaders } from "./security/headers.js";
import { randomToken } from "./security/tokens.js";
import { createOutbox, createSmtpMailer, type Mailer } from "./email/mailer.js";
import { limitsFor, type Extensions } from "./extensions.js";
import type { WidgetPlan } from "./routes/widgetApi.js";


/**
 * Dashboard paths from before tenants existed; GETs are redirected into the primary
 * tenant. Not /login itself: with several tenants that's the workspace finder.
 */
const LEGACY_PATH = /^\/(?:login\/.|setup$|projects(?:\/|$)|admins(?:\/|$)|account(?:\/|$))/;

/** The dashboard's own first path segments: in single-tenant mode a tenant slug equal to one isn't redirected. */
const ROOT_SEGMENTS: ReadonlySet<string> = new Set(["account", "admins", "api", "audit", "changelog", "collections", "login", "logout", "mcp", "projects", "settings", "setup", "welcome"]);

/** MCP clients don't follow redirects on POST, so an old MCP address says where to go. */
const rpcMoved = (res: Response, url: string) =>
  void res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: `The MCP endpoint has moved. Use ${url}.` }, id: null });

/**
 * `mailer` replaces the SMTP mailer built from the config (tests pass a fake, or null for none).
 * `webhookFetch` and `feedFetch` replace the guarded fetch for publish notifications and feed imports (tests).
 * `notifyEveryMs: 0` turns the periodic sweep off (tests run it by hand).
 * `extensions` adds plan limits, pages and routes on top (extensions.ts); none by default.
 */
export function createApp(config: AppConfig, db: DB, opts: { mailer?: Mailer | null; webhookFetch?: typeof fetch; feedFetch?: typeof fetch; notifyEveryMs?: number; extensions?: Extensions } = {}) {
  const ext = opts.extensions ?? {};
  const tenants = new TenantRepo(db);
  if (tenants.count() === 0) {
    throw new Error("No tenant exists yet. Set DEFAULT_TENANT_SLUG (e.g. DEFAULT_TENANT_SLUG=acme) to create the first one.");
  }
  /**
   * The tenant that old single-tenant URLs and settings mean: DEFAULT_TENANT_SLUG,
   * or the only tenant there is.
   */
  const primaryTenant = (): Tenant | undefined => {
    const t = config.defaultTenant ? tenants.bySlug(config.defaultTenant.slug) : undefined;
    if (t) return t.disabled_at === null ? t : undefined;
    const active = tenants.list().filter((x) => x.disabled_at === null);
    return active.length === 1 ? active[0] : undefined;
  };

  /**
   * SINGLE_TENANT: the primary tenant is served at the root, with the URLs from
   * before tenants existed, and there's no operator console.
   */
  const single = config.singleTenant;
  if (single && !primaryTenant()) {
    throw new Error(config.defaultTenant && tenants.bySlug(config.defaultTenant.slug)
      ? `SINGLE_TENANT is on, but tenant "${config.defaultTenant.slug}" (DEFAULT_TENANT_SLUG) is disabled. Enable it in the operator console (with SINGLE_TENANT off), or set DEFAULT_TENANT_SLUG to another tenant.`
      : "SINGLE_TENANT is on, but there is more than one tenant. Set DEFAULT_TENANT_SLUG to the one to serve.");
  }
  /** A tenant's path: "/acme", or "" for the tenant served at the root. */
  const prefixOf = (t: Tenant) => single ? "" : `/${t.slug}`;

  const mailer = opts.mailer !== undefined ? opts.mailer : config.smtp ? createSmtpMailer(config.smtp) : null;
  const outbox = createOutbox(mailer);

  const sessions = new SessionRepo(db, config.sessionIdleMs, config.sessionMaxMs);
  const apiTokens = new ApiTokenRepo(db);
  const feed = new FeedRepo(db);
  const publicProjects = new PublicProjectRepo(db);
  const publicCollections = new PublicCollectionRepo(db);
  const selfOrigin = new URL(config.publicUrl).origin;
  const auth = createAuth({ sessions, secure: config.secureCookies, selfOrigin, rememberWorkspace: !single });

  // Keycloak always sends auth_time, so a re-authentication is checked against it. Other
  // providers (OIDC_ROLES_CLAIM) may not: they're also asked for prompt=login, and auth_time
  // is checked when they send it, as for tenants' own providers.
  const oidc = config.oidc ? createOidc(config.oidc, config.oidc.rolesClaim ? { requireAuthTime: false, freshPrompt: true } : {}) : null;
  const keys = config.encryptionKeys;
  /**
   * How each tenant signs in (security/signIn.ts). Keycloak from the
   * environment serves the default tenant only, unless it chooses otherwise:
   * anyone holding the role could otherwise become an admin of every tenant.
   * Tenants can use their own provider when ENCRYPTION_KEY is set.
   */
  const guardedFetch = createGuardedFetch({ allowPrivate: config.tenantOidcAllowPrivate });
  const notifier = createNotifier(db, {
    fetch: opts.webhookFetch ?? guardedFetch, publicUrl: config.publicUrl, prefix: prefixOf, tenantById: (id) => tenants.byId(id),
  });
  const notifyEvery = opts.notifyEveryMs ?? 20_000;
  if (notifyEvery > 0) {
    const sweep = setInterval(() => { notifier.runOnce().catch((err) => console.error("Publish notifications failed:", err)); }, notifyEvery);
    sweep.unref();
  }
  const signIn = createSignIn({
    db, box: keys ? createSecretBox(keys.current, keys.previous) : null,
    serverOidc: oidc, serverPasswordLogin: config.passwordLogin, primaryTenantId: () => primaryTenant()?.id,
    fetch: guardedFetch,
  });

  // The setup token creates the first password admin of the primary tenant.
  // With Keycloak, the first admin is whoever signs in holding the role.
  const primary = primaryTenant();
  const setup = {
    token: primary && signIn.method(primary).kind === "password" && tenantRepos(db, primary).admins.count() === 0 ? randomToken(18) : null,
    tenantId: primary?.id ?? null,
  };
  // MCP sign-in with the server's Keycloak, for the tenant it serves (per-tenant MCP sign-in is phase 5).
  const mcpOauth = oidc && config.mcp.oauthClients.length ? oidc : null;
  // Or with the tenant's own provider, for the MCP clients it lists (signIn.mcpProvider).
  const authorizationServer = (tenantId: number) => {
    if (mcpOauth && tenantId === signIn.serverTenantId()) return mcpOauth.issuerUrl;
    const t = tenants.byId(tenantId);
    return (t && signIn.mcpProvider(t)?.settings.issuer) ?? null;
  };
  const mcpAuth = createMcpAuth({
    apiTokens, apiTokensEnabled: config.mcp.apiTokens,
    keycloak: mcpOauth && { oidc: mcpOauth, clients: config.mcp.oauthClients, tenantId: signIn.serverTenantId },
    tenantProvider: signIn.mcpProvider, fetch: guardedFetch,
  });

  /** This app's own changelog (DASHBOARD_CHANGELOG): the dashboard's "What's new" and the landing page's. */
  const ownChangelog = (): { tenant: Tenant; project: Project } | undefined => {
    const dc = config.dashboardChangelog;
    if (!dc) return undefined;
    const tenant = dc.tenant ? tenants.active(dc.tenant) : primaryTenant();
    const project = tenant ? new ProjectRepo(db, tenant.id).bySlug(dc.project) : undefined;
    return tenant && project ? { tenant, project } : undefined;
  };
  const whatsNewProject = () => ownChangelog()?.project;

  /** What a tenant's plan changes in its widgets: the "Powered by" link (https only) and custom CSS. */
  const widgetPlan = (tenantId: number): WidgetPlan => {
    const url = ext.widgetBranding?.(tenantId)?.url;
    return { poweredBy: url && /^https:\/\/[^\s"<>]+$/.test(url) ? url : undefined, customCss: !ext.limit?.(tenantId, "customCss") };
  };
  /** A tenant's repositories, with its plan's limits. */
  const reposOf = (t: Tenant) => tenantRepos(db, t, limitsFor(ext, t.id));

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy ? TRUSTED_PROXIES : false);
  app.locals.trustProxy = config.trustProxy;
  app.use(baseHeaders);
  if (config.noindex) app.use((_req, res, next) => { res.setHeader("X-Robots-Tag", "noindex"); next(); });

  /* ------------------------------------------- outside any tenant -- */

  app.get("/healthz", (_req, res) => void res.json({ ok: true }));

  // The embeddable script: public, cacheable, loadable cross-origin.
  app.get("/widget.js", (_req, res) => {
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=86400");
    res.type("application/javascript").sendFile(path.join(PUBLIC_DIR, "widget.js"));
  });

  // robots.txt, sitemap.xml, icons. The sitemap lists the landing page, the extensions'
  // pages and the primary tenant's public changelogs, looked up on each request.
  app.use(seoRoutes({
    publicUrl: config.publicUrl,
    noindex: config.noindex,
    pages: () => {
      const t = primaryTenant();
      return [
        ...(single ? [] : [{ path: "/" }]),
        ...(ext.sitemap?.() ?? []),
        ...(t ? publicChangelogPages(db, feed, t, prefixOf(t)) : []),
      ];
    },
  }));

  app.use("/api/v1/widget", widgetApi({ projects: publicProjects, collections: publicCollections, entries: feed, selfOrigin, plan: widgetPlan, onFeed: ext.onWidgetFeed }));

  app.use("/assets", adminHeaders(config.secureCookies), express.static(PUBLIC_DIR, {
    index: false, dotfiles: "deny", fallthrough: false,
    setHeaders: (res) => res.setHeader("Cache-Control", "no-cache"),
  }));

  app.use(mcpGlobalRoutes({ tenants, publicUrl: config.publicUrl, authorizationServer, rootTenant: single ? primaryTenant : null }));

  // The operator console: outside every tenant, with its own session. None with a single tenant.
  if (single) app.use("/platform", (_req, res) => void res.status(404).type("text/plain").send("Not found."));
  else app.use("/platform", adminHeaders(config.secureCookies, oidc ? [new URL(oidc.issuerUrl).origin] : []), platformRoutes({
    db, tenants, sessions, signIn, oidc, oidcConfig: config.oidc, publicUrl: config.publicUrl, secure: config.secureCookies,
    selfOrigin, defaultSlug: config.defaultTenant?.slug ?? null, outbox, extension: ext.platform,
  }));

  // What the service is, for anyone; workspaces are at /<tenant>/. With a single
  // tenant, / is that tenant's dashboard instead.
  if (!single) {
    // With our own changelog, visitors get its widget. Looked up on each request, so
    // rotating its key or turning its public page on or off needs no restart.
    const landingWidget = () => {
      const own = ownChangelog();
      if (!own) return undefined;
      const { tenant, project } = own;
      return { publicKey: project.publicKey, publicPage: project.publicPage ? `${config.publicUrl}/${tenant.slug}/changelog/${project.slug}` : undefined };
    };
    if (ext.landing) app.get("/", ext.landing);
    else app.get("/", (_req, res) => {
      const widget = landingWidget();
      res.setHeader("Content-Security-Policy", landingCsp(!!widget));
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Cache-Control", "public, max-age=300, no-transform");
      res.type("html").send(landingPage(config.publicUrl, widget, ext.landingExtras?.()));
    });
  }

  // An extension's own routes (sign-up, a payment provider's webhook...), before any tenant's.
  ext.routes?.(app);

  // Which workspace? Type its address, continue to the last one, or have the list emailed.
  if (!single) app.use(finderRoutes({
    db, tenants, outbox, publicUrl: config.publicUrl, selfOrigin, secure: config.secureCookies,
    viaProvider: (t) => signIn.method(t).kind !== "password",
  }));

  // Bookmarks from before tenants existed land in the primary tenant.
  if (!single) app.get(LEGACY_PATH, (req, res, next) => {
    const t = primaryTenant();
    if (!t) return next();
    res.redirect(302, `/${t.slug}${req.originalUrl}`);
  });

  /* ----------------------------------------------------- /:tenant -- */

  /** Extensions' form destinations, as https origins only. */
  const extraFormActions = (ext.dashboard?.formActionOrigins ?? []).flatMap((o) => {
    try {
      const u = new URL(o);
      return u.protocol === "https:" ? [u.origin] : [];
    } catch {
      return [];
    }
  });
  /** Signing out redirects to the tenant's provider, which the CSP's form-action must allow. */
  const formActionOrigins = (res: Response): string[] => {
    const m = signIn.method((res.locals.repos as TenantRepos).tenant);
    const issuer = m.kind === "server" ? m.oidc.issuerUrl : m.kind === "tenant" ? m.settings.issuer : null;
    return [...(issuer ? [new URL(issuer).origin] : []), ...extraFormActions];
  };
  const tenantRouter = Router();
  // Public changelog pages: no session, no dashboard headers.
  tenantRouter.use(publicPageRoutes({ feed, publicUrl: config.publicUrl, prefix: prefixOf, footerLinks: ext.publicPage?.footerLinks }));
  tenantRouter.use(tenantMcpRoutes({ auth: mcpAuth, publicUrl: config.publicUrl, selfOrigin, authorizationServer, prefix: prefixOf }));
  if (config.mcp.apiTokens) tenantRouter.use(restApiRoutes({ auth: mcpAuth, publicUrl: config.publicUrl, prefix: prefixOf }));
  tenantRouter.use(adminHeaders(config.secureCookies, formActionOrigins), adminRoutes({
    sessions, feed, apiTokens, auth, publicUrl: config.publicUrl, setup, signIn, allowPrivateIssuers: config.tenantOidcAllowPrivate,
    whatsNewProject, mcp: { apiTokens: config.mcp.apiTokens, oauth: !!mcpOauth }, outbox, prefix: prefixOf, notifier,
    widgetPlan, dashboard: ext.dashboard,
    feedFetch: opts.feedFetch ?? createGuardedFetch({ allowPrivate: config.tenantOidcAllowPrivate, maxBytes: FEED_MAX_BYTES, timeoutMs: FEED_TIMEOUT_MS }),
  }));

  if (single) {
    // URLs with the tenant's slug in front (from when it ran with several) go to the root.
    app.use("/:tenant", (req: Request, res: Response, next: NextFunction) => {
      const slug = String(req.params.tenant);
      const t = primaryTenant();
      if (!t || slug !== t.slug || ROOT_SEGMENTS.has(slug)) return next();
      if (req.path === "/mcp") return rpcMoved(res, `${config.publicUrl}/mcp`);
      // Leading slashes and backslashes go: "//evil.example" would leave the site.
      const rest = req.originalUrl.slice(slug.length + 1).replace(/^[/\\]+/, "");
      res.redirect(req.method === "GET" || req.method === "HEAD" ? 302 : 307, `/${rest}`);
    });
    app.use((req: Request, res: Response, next: NextFunction) => {
      const t = primaryTenant();
      if (!t) return void res.status(404).type("text/plain").send("Not found.");
      res.locals.repos = reposOf(t);
      next();
    }, tenantRouter);
  }

  if (!single) app.use("/:tenant", (req: Request, res: Response, next: NextFunction) => {
    const slug = String(req.params.tenant);
    const tenant = tenants.active(slug);
    if (!tenant) {
      // A renamed tenant's old URLs keep working for a while, unless a tenant (even a
      // disabled one) owns the slug now. Temporary redirects, so browsers don't keep
      // them after the slug is free again; 307 keeps POSTs (e.g. MCP) as they are.
      const moved = tenants.bySlug(slug) ? undefined : tenants.redirect(slug);
      if (moved) return void res.redirect(req.method === "GET" || req.method === "HEAD" ? 302 : 307, `/${moved.slug}${req.originalUrl.slice(slug.length + 1)}`);
      return void res.status(404).type("text/plain").send("Not found.");
    }
    res.locals.repos = reposOf(tenant);
    next();
  }, tenantRouter);

  app.use((_req, res) => void res.status(404).type("text/plain").send("Not found."));

  // Never leak stack traces; malformed JSON etc. become clean 4xx responses.
  app.use((err: Error & { status?: number; type?: string }, req: Request, res: Response, _next: NextFunction) => {
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error(err);
    if (res.headersSent) return;
    if (/^\/(?:[^/]+\/)?api\//.test(req.path)) return void res.status(status).json({ error: status === 500 ? "server_error" : "bad_request" });
    res.status(status).type("text/plain").send(status === 500 ? "Something went wrong." : "Bad request.");
  });

  const platformSessions = new PlatformSessionRepo(db, PLATFORM_SESSION_IDLE_MS, PLATFORM_SESSION_MAX_MS);
  const purge = setInterval(() => {
    sessions.purgeExpired(); apiTokens.purgeExpired(); purgeExpiredLinks(db); purgeOldAudit(db);
    platformSessions.purgeExpired(); tenants.purgeRedirects();
  }, 60 * 60_000);
  purge.unref();

  /** Repositories for one tenant, plus the platform-wide ones (used by tests and CLIs). */
  const reposFor = (t: Tenant) => ({ ...tenantRepos(db, t), sessions, apiTokens, feed, tenants });
  return { app, setup, oidc, signIn, tenants, primaryTenant, prefixOf, reposFor, mailer, notifier, repos: reposFor(primary ?? tenants.list()[0]!) };
}
