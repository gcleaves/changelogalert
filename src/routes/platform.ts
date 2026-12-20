import express, { type NextFunction, type Request, type Response, Router } from "express";
import { z } from "zod";
import type { OidcConfig } from "../config.js";
import { transaction, type DB } from "../db.js";
import type { SessionRepo } from "../repo/admins.js";
import { PlatformAuditRepo, type Actor } from "../repo/audit.js";
import { tenantRepos } from "../repo/index.js";
import { OperatorRepo, PlatformSessionRepo, type Operator, type PlatformSession } from "../repo/platform.js";
import type { Tenant, TenantRepo } from "../repo/tenants.js";
import type { LinkPurpose } from "../repo/userLinks.js";
import { clientIp } from "../security/clientIp.js";
import { clearCookie, parseCookies, setCookie } from "../security/cookies.js";
import { decodePending, encodePending, OidcLoginError, type Oidc, type OidcIdentity } from "../security/oidc.js";
import { RateLimiter, rateLimit } from "../security/rateLimit.js";
import type { SignIn } from "../security/signIn.js";
import { safeEqual } from "../security/tokens.js";
import { continuePage } from "../views/pages.js";
import * as views from "../views/platform.js";
import type { SafeHtml } from "../views/html.js";
import type { Outbox } from "../email/mailer.js";
import type { Extensions } from "../extensions.js";
import { linkEmail } from "../email/messages.js";

/**
 * The operator console, /platform: create, rename, disable and delete tenants,
 * get a locked-out tenant back in, and read the audit log across tenants.
 *
 * Operators sign in with the server's own provider (OIDC_*, Keycloak by default) and its operator role.
 * The console has its own session cookie, which tenant URLs never read, and
 * it never reads tenants' cookies.
 */
interface Deps {
  db: DB;
  tenants: TenantRepo;
  sessions: SessionRepo;
  signIn: SignIn;
  /** The server's Keycloak; without it the console is off. */
  oidc: Oidc | null;
  oidcConfig: OidcConfig | null;
  publicUrl: string;
  secure: boolean;
  selfOrigin: string;
  /** DEFAULT_TENANT_SLUG: that tenant can't be deleted, and keeps its slug. */
  defaultSlug: string | null;
  /** Email for invite and reset links (disabled without SMTP settings). */
  outbox: Outbox;
  /** From the extensions: an extra column, tenant section and pages. */
  extension?: Extensions["platform"];
}

/** Operator sessions: an hour idle, eight hours at most. */
export const PLATFORM_SESSION_IDLE_MS = 60 * 60_000;
export const PLATFORM_SESSION_MAX_MS = 8 * 60 * 60_000;
/** Changing or deleting a tenant needs a sign-in within this window. */
const RECENT_MS = 15 * 60_000;
/** The console's pending sign-in carries this instead of a tenant id. */
const PLATFORM = 0;

const EmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());
const str = (v: unknown) => (typeof v === "string" ? v : "");
/** A tenant's display name: one line, at most 80 characters (escaped wherever it's shown). */
const tenantName = (v: unknown) => str(v).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
const intParam = (v: unknown) => (typeof v === "string" && /^\d{1,12}$/.test(v) ? Number(v) : null);

/** Why an account at the server's provider may not operate the platform, or null if it may. */
export function operatorProblem(cfg: OidcConfig, id: OidcIdentity): string | null {
  if (!/^[^\s@]+@[^\s@]+$/.test(id.email)) return "Your account has no email address.";
  if (cfg.allowedEmailDomains.length && (!id.emailVerified || !cfg.allowedEmailDomains.includes(id.email.split("@").pop()!))) {
    return `Sign-in is limited to verified ${cfg.allowedEmailDomains.join(", ")} email addresses.`;
  }
  if (!cfg.operatorRole || !id.roles.includes(cfg.operatorRole)) {
    return cfg.rolesClaim
      ? `Your account can't use the operator console. It needs the "${cfg.operatorRole}" role.`
      : `Your account can't use the operator console. It needs the "${cfg.operatorRole}" role on the "${cfg.clientId}" client in Keycloak.`;
  }
  return null;
}

export function platformRoutes(d: Deps): Router {
  const r = Router();
  const operators = new OperatorRepo(d.db);
  const psessions = new PlatformSessionRepo(d.db, PLATFORM_SESSION_IDLE_MS, PLATFORM_SESSION_MAX_MS);
  const audit = new PlatformAuditRepo(d.db);
  const prefix = d.secure ? "__Host-cla_" : "cla_";
  const COOKIE = `${prefix}platform`;
  const PENDING = `${prefix}platform_oidc`;
  const callbackUrl = `${d.publicUrl}/platform/login/callback`;
  const limiter = new RateLimiter(120, 60_000);
  /** On only with the server's Keycloak and an operator role of its own. */
  const available = !!d.oidc && !!d.oidcConfig?.operatorRole;

  r.use(express.urlencoded({ extended: false, limit: "20kb", parameterLimit: 50 }));
  r.use(rateLimit(limiter, (req) => `platform:${clientIp(req)}`));

  /* ------------------------------------------------ session and CSRF -- */

  r.use((req: Request, res: Response, next: NextFunction) => {
    const raw = parseCookies(req)[COOKIE];
    if (raw && /^[A-Za-z0-9_-]{20,100}$/.test(raw)) {
      const s = psessions.resolve(raw);
      const op = s && operators.byId(s.operator_id);
      if (s && op) { res.locals.psession = s; res.locals.operator = op; } else clearCookie(res, COOKIE, d.secure);
    }
    next();
  });

  // Every POST needs this site's Origin and the session's token.
  r.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method === "GET" || req.method === "HEAD") return next();
    const site = req.get("Sec-Fetch-Site");
    const origin = req.get("Origin");
    const s = res.locals.psession as PlatformSession | undefined;
    if ((site && site !== "same-origin") || (origin && origin !== d.selfOrigin) || !s || !safeEqual(str(req.body?._csrf), s.csrf_token)) {
      return void res.status(403).type("text/plain").send("Forbidden: invalid or missing CSRF token. Reload the page and try again.");
    }
    next();
  });

  const me = (res: Response) => res.locals.operator as Operator;
  const csrf = (res: Response) => (res.locals.psession as PlatformSession | undefined)?.csrf_token ?? "";
  const actor = (res: Response): Actor => ({ operator: me(res).id, email: me(res).email });
  const render = (req: Request, res: Response, title: string, body: SafeHtml, status = 200) =>
    void res.status(status).type("html").send(views.platformLayout({
      title, body, operator: res.locals.operator, csrf: csrf(res), flash: str(req.query.ok) || undefined,
      narrow: !res.locals.operator, nav: d.extension?.nav?.filter((l) => /^\/[a-z0-9/-]*$/.test(l.path)),
    }));
  const loginPage = (req: Request, res: Response, o: { error?: string; notice?: string; reauth?: boolean; back?: number; status?: number; providerSignOut?: { name: string; url: string } } = {}) =>
    render(req, res, "Sign in", views.platformLoginPage({ available, noRole: !!d.oidc && !available, providerName: d.oidcConfig?.displayName, ...o }), o.status ?? (available ? 200 : 404));
  /** In the tenant's own log, where its admins see it too; a deleted tenant's deletion is a platform event. */
  const record = (req: Request, res: Response, action: string, detail: Record<string, unknown>, tenant: Tenant | null) =>
    audit.record(actor(res), action, detail, clientIp(req), tenant?.id ?? null);

  /* ---------------------------------------------------------- sign-in -- */

  // Every console sign-in asks for credentials again (max_age=0, checked against
  // auth_time): a Keycloak SSO session alone never opens the console.
  r.get("/login", async (req, res, next) => {
    if (!available || !d.oidc) return loginPage(req, res);
    const back = intParam(req.query.back) ?? undefined;
    try {
      const { url, pending } = await d.oidc.start(PLATFORM, callbackUrl, { fresh: true, back });
      setCookie(res, PENDING, encodePending(pending), d.secure, 10 * 60, "Lax");
      res.redirect(303, url);
    } catch (err) {
      if (!(err instanceof OidcLoginError)) return next(err);
      loginPage(req, res, { error: err.message, status: err.status });
    }
  });

  r.get("/login/callback", async (req, res, next) => {
    if (!available || !d.oidc || !d.oidcConfig) return loginPage(req, res);
    const raw = parseCookies(req)[PENDING];
    clearCookie(res, PENDING, d.secure);
    const pending = decodePending(raw);
    if (!pending || pending.tenant !== PLATFORM || !pending.fresh) return loginPage(req, res, { error: "That sign-in link has expired. Please sign in again.", status: 400 });
    let identity: OidcIdentity | undefined;
    try {
      identity = await d.oidc.finish(new URL(req.originalUrl, d.publicUrl + "/"), pending);
      const problem = operatorProblem(d.oidcConfig, identity);
      if (problem) {
        audit.record("system", "operator.sign_in_failed", { email: identity.email, subject: identity.subject, reason: problem }, clientIp(req), null);
        throw new OidcLoginError(problem, 403);
      }
      const op = operators.signedIn(identity.subject, identity.email, identity.name);
      const old = parseCookies(req)[COOKIE];
      if (old) psessions.destroy(old);
      setCookie(res, COOKIE, psessions.create(op.id, identity.idToken).id, d.secure);
      audit.record({ operator: op.id, email: op.email }, "operator.signed_in", {}, clientIp(req), null);
      // Continue from our own page, so the SameSite=Strict cookie is sent (see continuePage).
      res.status(200).type("html").send(continuePage(pending.back ? `/platform/tenants/${pending.back}` : "/platform"));
    } catch (err) {
      if (!(err instanceof OidcLoginError)) return next(err);
      console.warn(`[platform] sign-in refused: ${err.message} ${err.detail ?? ""}`);
      // Signed in at Keycloak but refused here: let them sign out there to switch accounts.
      const signOutUrl = identity ? await d.oidc.logoutUrl(undefined, `${d.publicUrl}/platform?signed_out=1`) : null;
      loginPage(req, res, { error: err.message, status: err.status, providerSignOut: signOutUrl ? { name: d.oidc.displayName, url: signOutUrl } : undefined });
    }
  });

  r.post("/logout", async (req, res) => {
    const raw = parseCookies(req)[COOKIE];
    const idToken = (res.locals.psession as PlatformSession | undefined)?.id_token ?? undefined;
    if (raw) psessions.destroy(raw);
    clearCookie(res, COOKIE, d.secure);
    const kc = d.oidc ? await d.oidc.logoutUrl(idToken, `${d.publicUrl}/platform?signed_out=1`) : null;
    res.redirect(303, kc ?? "/platform?signed_out=1");
  });

  /* ------------------------------------------------- everything else -- */

  r.use((req: Request, res: Response, next: NextFunction) => {
    if (res.locals.operator) return next();
    if (req.method !== "GET") return void res.status(403).type("text/plain").send("Sign in to the operator console first.");
    loginPage(req, res, { notice: req.query.signed_out === "1" ? "You're signed out." : undefined });
  });

  /**
   * Changing tenants needs a sign-in within RECENT_MS (sessions only ever start
   * with credentials typed); otherwise sign in again and come back.
   */
  const recent = (req: Request, res: Response, next: NextFunction) => {
    const s = res.locals.psession as PlatformSession;
    if (Date.now() - s.created_at < RECENT_MS) return next();
    const id = intParam(req.params.id);
    render(req, res, "Sign in again", views.platformLoginPage({
      available, providerName: d.oidcConfig?.displayName, reauth: true, back: id ?? undefined,
      notice: "For your security, sign in again, then repeat what you were doing.",
    }), 401);
  };

  const isDefault = (t: Tenant) => t.slug === d.defaultSlug;
  /**
   * Disabling or deleting needs DEFAULT_TENANT_SLUG to name a tenant: otherwise
   * "the only tenant left" would become the default and could fall to the
   * server's Keycloak, whose role holders would all become its admins.
   */
  const defaultMissing = () => !d.defaultSlug || !d.tenants.bySlug(d.defaultSlug);
  const DEFAULT_MISSING = "Set DEFAULT_TENANT_SLUG on the server to an existing tenant first.";
  const serverKeycloak = !!d.oidc;
  const linkUrl = (t: Tenant, token: string) => `${d.publicUrl}/${t.slug}/welcome/${token}`;
  /** Emails a new link when the operator asked to; otherwise (or if that fails) it's shown once to copy. */
  const deliverLink = async (req: Request, t: Tenant, to: string, purpose: LinkPurpose, token: string): Promise<views.ShownLink> => {
    const url = linkUrl(t, token);
    if (req.body.send_email !== "1" || !d.outbox.enabled) return { email: to, purpose, url };
    const sent = await d.outbox.send(t.id, linkEmail({ to, tenant: t.name, purpose, url, sender: "operator" }));
    return sent.ok ? { email: to, purpose, emailed: true } : { email: to, purpose, url, emailError: sent.error };
  };

  r.get("/", (req, res) => {
    render(req, res, "Tenants", views.tenantsPage({ tenants: d.tenants.listWithCounts(), csrf: csrf(res), defaultSlug: d.defaultSlug, serverKeycloak, publicUrl: d.publicUrl, email: d.outbox.enabled, column: d.extension?.column }));
  });

  const loadTenant = (req: Request, res: Response): Tenant | undefined => {
    const id = intParam(req.params.id);
    const t = id === null ? undefined : d.tenants.byId(id);
    if (!t) render(req, res, "Not found", views.platformLoginPage({ available, error: "No such tenant." }), 404);
    return t;
  };

  const tenantPage = (req: Request, res: Response, t: Tenant, o: { link?: views.ShownLink; errors?: string[]; values?: { name?: string; slug?: string }; status?: number } = {}) => {
    const repos = tenantRepos(d.db, t);
    render(req, res, t.name, views.tenantPage({
      tenant: t, admins: repos.admins.list(), projects: repos.projects.list().length, csrf: csrf(res), isDefault: isDefault(t), serverKeycloak,
      publicUrl: d.publicUrl, events: audit.list({ tenantId: t.id, limit: 15 }), email: d.outbox.enabled,
      section: d.extension?.tenantSection?.(t, csrf(res)), ...o,
    }), o.status);
  };

  r.get("/tenants/:id", (req, res) => {
    const t = loadTenant(req, res);
    if (t) tenantPage(req, res, t);
  });

  // A new tenant and its first admin's invite link, shown once.
  r.post("/tenants", recent, async (req, res) => {
    const values = { name: str(req.body.name), slug: str(req.body.slug).trim().toLowerCase(), email: str(req.body.email) };
    const errors: string[] = [];
    if (!d.defaultSlug) errors.push("Set DEFAULT_TENANT_SLUG on the server first.");
    const name = tenantName(values.name);
    if (!name) errors.push("Give the tenant a name.");
    const slugProblem = d.tenants.slugProblem(values.slug);
    if (slugProblem) errors.push(slugProblem);
    const email = EmailSchema.safeParse(values.email);
    if (!email.success) errors.push("Enter the first admin's email.");
    if (errors.length || !email.success) {
      return render(req, res, "Tenants", views.tenantsPage({ tenants: d.tenants.listWithCounts(), csrf: csrf(res), defaultSlug: d.defaultSlug, serverKeycloak, publicUrl: d.publicUrl, email: d.outbox.enabled, column: d.extension?.column, errors, values }), 400);
    }
    const { tenant, token } = transaction(d.db, () => {
      const t = d.tenants.byId(d.tenants.create(values.slug, name))!;
      const repos = tenantRepos(d.db, t);
      const adminId = repos.admins.createInvited(email.data, "");
      return { tenant: t, token: repos.links.create(adminId, "invite", null) };
    });
    const link = await deliverLink(req, tenant, email.data, "invite", token);
    record(req, res, "tenant.created", { tenant: tenant.id, slug: tenant.slug, name, first_admin: email.data, ...(link.emailed ? { emailed: true } : {}) }, tenant);
    tenantPage(req, res, tenant, { link, status: 201 });
  });

  r.post("/tenants/:id/rename", recent, (req, res) => {
    const t = loadTenant(req, res);
    if (!t) return;
    const values = { name: str(req.body.name), slug: str(req.body.slug).trim().toLowerCase() };
    const name = tenantName(values.name);
    const errors: string[] = [];
    if (!name) errors.push("Give the tenant a name.");
    if (isDefault(t) && values.slug !== t.slug) errors.push("The default tenant's slug is set by DEFAULT_TENANT_SLUG. Change that setting instead.");
    const problem = d.tenants.slugProblem(values.slug, t.id);
    if (problem) errors.push(problem);
    if (errors.length) return tenantPage(req, res, t, { errors, values, status: 400 });
    d.tenants.rename(t.id, values.slug, name);
    record(req, res, "tenant.renamed", { tenant: t.id, from: t.slug, to: values.slug, ...(name !== t.name ? { name } : {}) }, t);
    res.redirect(303, `/platform/tenants/${t.id}?ok=renamed`);
  });

  r.post("/tenants/:id/disable", recent, (req, res) => {
    const t = loadTenant(req, res);
    if (!t) return;
    if (defaultMissing()) return tenantPage(req, res, t, { errors: [DEFAULT_MISSING], status: 400 });
    if (t.disabled_at === null) {
      d.tenants.setDisabled(t.id, true);
      d.sessions.destroyAllInTenant(t.id);
      record(req, res, "tenant.disabled", { tenant: t.id, slug: t.slug }, t);
    }
    res.redirect(303, `/platform/tenants/${t.id}?ok=disabled`);
  });

  r.post("/tenants/:id/enable", recent, (req, res) => {
    const t = loadTenant(req, res);
    if (!t) return;
    if (t.disabled_at !== null) {
      d.tenants.setDisabled(t.id, false);
      record(req, res, "tenant.enabled", { tenant: t.id, slug: t.slug }, t);
    }
    res.redirect(303, `/platform/tenants/${t.id}?ok=enabled`);
  });

  /**
   * Break-glass: the tenant switches to email and password (if it isn't
   * already), everyone is signed out, and the chosen admin (or a new one) gets
   * a one-time link, re-enabled if they were disabled.
   */
  r.post("/tenants/:id/break-glass", recent, async (req, res) => {
    const t = loadTenant(req, res);
    if (!t) return;
    const repos = tenantRepos(d.db, t);
    let admin = str(req.body.admin) === "new" ? undefined : repos.admins.byId(intParam(req.body.admin) ?? -1);
    let newEmail: string | undefined;
    if (str(req.body.admin) === "new") {
      const email = EmailSchema.safeParse(req.body.email);
      if (!email.success) return tenantPage(req, res, t, { errors: ["Enter the new admin's email."], status: 400 });
      admin = repos.admins.byEmail(email.data);
      newEmail = admin ? undefined : email.data;
    }
    if (!admin && !newEmail) return tenantPage(req, res, t, { errors: ["Choose an admin."], status: 400 });
    // Whatever the tenant was set to (even settings that no longer work), it ends up on passwords.
    const from = t.auth_mode ?? "default";
    const revokeTokens = req.body.revoke_tokens === "1";
    const { target, purpose, token, revoked } = transaction(d.db, () => {
      if (t.auth_mode !== "password") d.signIn.usePasswords(t, null, null);
      else d.sessions.destroyAllInTenant(t.id);
      const revoked = revokeTokens
        ? Number(d.db.prepare("DELETE FROM api_tokens WHERE admin_id IN (SELECT id FROM admins WHERE tenant_id = ?)").run(t.id).changes)
        : 0;
      const target = admin ?? repos.admins.byId(repos.admins.createInvited(newEmail!, ""))!;
      if (target.disabled_at !== null) repos.admins.setDisabled(target.id, false);
      const purpose: LinkPurpose = target.password_hash ? "reset" : "invite";
      return { target, purpose, revoked, token: repos.links.create(target.id, purpose, null) };
    });
    const link = await deliverLink(req, t, target.email, purpose, token);
    record(req, res, "tenant.break_glass", { tenant: t.id, slug: t.slug, user: target.id, email: target.email, purpose, sign_in_from: from, api_tokens_revoked: revoked, ...(link.emailed ? { emailed: true } : {}) }, t);
    tenantPage(req, res, d.tenants.byId(t.id)!, { link, status: 201 });
  });

  // The default tenant back on the server's Keycloak, after break-glass or its own provider.
  r.post("/tenants/:id/server-sign-in", recent, (req, res) => {
    const t = loadTenant(req, res);
    if (!t) return;
    if (!isDefault(t) || !d.oidc) return tenantPage(req, res, t, { errors: ["Only the default tenant can use the server's Keycloak."], status: 400 });
    d.signIn.useServerDefault(t);
    record(req, res, "signin.changed", { tenant: t.id, from: t.auth_mode, to: "server" }, t);
    res.redirect(303, `/platform/tenants/${t.id}?ok=server-sign-in`);
  });

  r.post("/tenants/:id/delete", recent, (req, res) => {
    const t = loadTenant(req, res);
    if (!t) return;
    if (defaultMissing()) return tenantPage(req, res, t, { errors: [DEFAULT_MISSING], status: 400 });
    if (isDefault(t)) return tenantPage(req, res, t, { errors: ["The default tenant (DEFAULT_TENANT_SLUG) can't be deleted."], status: 400 });
    if (str(req.body.confirm).trim() !== t.slug) return tenantPage(req, res, t, { errors: [`Type ${t.slug} to confirm.`], status: 400 });
    const repos = tenantRepos(d.db, t);
    const counts = { projects: repos.projects.list().length, admins: repos.admins.count() };
    transaction(d.db, () => d.tenants.delete(t.id));
    record(req, res, "tenant.deleted", { tenant: t.id, slug: t.slug, name: t.name, ...counts }, null);
    res.redirect(303, "/platform?ok=deleted");
  });

  r.get("/audit", (req, res) => {
    const tenantId = intParam(req.query.tenant) ?? undefined;
    const tenant = tenantId === undefined ? undefined : d.tenants.byId(tenantId);
    const platformOnly = req.query.platform === "1";
    render(req, res, "Audit log", views.platformAuditPage({ events: audit.list({ tenantId: tenant?.id, platformOnly, limit: 300 }), tenant, platformOnly }));
  });

  d.extension?.routes?.(r, {
    render, csrf,
    audit: (req, res, tenant, action, detail = {}) => record(req, res, action, detail, tenant),
    recent,
  });

  r.use((req, res) => render(req, res, "Not found", views.platformLoginPage({ available, error: "Not found." }), 404));
  return r;
}
