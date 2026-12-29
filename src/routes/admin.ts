import express, { type Request, type Response, Router } from "express";
import { z } from "zod";
import { renderMarkdown, plainText } from "../content/markdown.js";
import { builtinLabels, LabelOverridesSchema, parseLanguages, relabel } from "../content/i18n.js";
import { cleanTranslation, translationInput, translationProblems, type TranslationFields } from "../content/translations.js";
import { CATEGORIES, FOLLOWING_COLORS, LabelsSchema, ThemeSchema, validateCustomCss, type Category, type Labels } from "../content/style.js";
import type { Admin, Session, SessionRepo } from "../repo/admins.js";
import { MAX_BULK, type BulkChanged, type Entry, type FeedRepo } from "../repo/entries.js";
import type { TenantRepos } from "../repo/index.js";
import { MAX_TOKENS_PER_ADMIN, TOKEN_LIFETIMES_DAYS, type ApiTokenRepo, type TokenScope } from "../repo/apiTokens.js";
import type { Project } from "../repo/projects.js";
import type { Auth } from "../security/auth.js";
import { decodePending, encodePending, oidcRedirectUri, OidcLoginError, type Oidc, type OidcIdentity, type PendingLogin } from "../security/oidc.js";
import { provisionOidcAdmin } from "../security/provision.js";
import { SecretBoxError } from "../security/secretBox.js";
import type { SignIn, SignInMethod } from "../security/signIn.js";
import { admitMember, checkTestSignIn, claimMatches, emailVerified, MCP_PRESETS, parseMcpClients, parseSettingsForm, PRESET_LABELS, type TenantOidcSettings } from "../security/tenantOidc.js";
import { randomToken } from "../security/tokens.js";
import { assetUrl } from "../assets.js";
import { entryProblems, extraProblems, MAX_EXTERNAL_REF, NameSchema, parseOrigins, parseWebhooks, RELEASE_RE, RELEASE_RULE, SlugSchema } from "../content/validate.js";
import { audienceJson, audienceText, parseAudienceText, readAudience } from "../content/audience.js";
import type { Notifier } from "../notify/webhooks.js";
import { exportFile, exportFileName, MAX_IMPORT_BYTES, parseImport, type ImportedUpdate } from "../content/exchange.js";
import { FeedError, fetchFeed, feedUrl, parseFeed } from "../content/feedImport.js";
import { dummyPasswordHash, hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from "../security/passwords.js";
import { ipBucket, RateLimiter, rateLimit } from "../security/rateLimit.js";
import { safeEqual } from "../security/tokens.js";
import type { Actor } from "../repo/audit.js";
import type { LinkPurpose } from "../repo/userLinks.js";
import { layout, type FormError, type WhatsNew } from "../views/layout.js";
import { userHash } from "../security/identity.js";
import * as pages from "../views/pages.js";
import * as collectionViews from "../views/collections.js";
import type { Collection } from "../repo/collections.js";
import { runWithTenantBase, tp } from "../views/paths.js";
import type { Tenant } from "../repo/tenants.js";
import type { SafeHtml } from "../views/html.js";
import { feedLocales, feedPayload, withButton, type WidgetPlanFor } from "./widgetApi.js";
import type { DashboardHelpers, Extensions } from "../extensions.js";
import { clientIp } from "../security/clientIp.js";
import type { Outbox } from "../email/mailer.js";
import { addedEmail, linkEmail, type Sender } from "../email/messages.js";

/**
 * The dashboard of one tenant, mounted under /:tenant by the tenant router,
 * which puts that tenant's repositories in res.locals.repos. Handlers use only
 * those (via R(res)), so they can't reach another tenant's data.
 */
interface Deps {
  sessions: SessionRepo;
  /** The widget feed, for the settings preview; the project comes from R(res). */
  feed: FeedRepo;
  apiTokens: ApiTokenRepo;
  auth: Auth;
  publicUrl: string;
  /** How each tenant's admins sign in, and changing it (security/signIn.ts). */
  signIn: SignIn;
  /** Development only: tenants' providers may be on http (TENANT_OIDC_ALLOW_PRIVATE). */
  allowPrivateIssuers: boolean;
  /** The project whose changelog the dashboard shows as "What's new", if any. */
  whatsNewProject: () => Project | undefined;
  /** What the MCP endpoint accepts, for the account page. */
  mcp: { apiTokens: boolean; oauth: boolean };
  /** Mutable holder so setup can consume the token exactly once; only for that tenant. */
  setup: { token: string | null; tenantId: number | null };
  /** Email for invite and reset links (disabled without SMTP settings). */
  outbox: Outbox;
  /** A tenant's path: "/acme", or "" in single-tenant mode. */
  prefix: (tenant: Tenant) => string;
  /** Publish notifications, for the settings page's test button. */
  notifier: Notifier;
  /** What the tenant's plan changes in the widget, for the settings preview. */
  widgetPlan: WidgetPlanFor;
  /** For feeds at addresses admins give: the guarded fetch, with room for a whole changelog. */
  feedFetch: typeof fetch;
  /** Extra dashboard pages and links (extensions.ts). */
  dashboard?: Extensions["dashboard"];
}

const EmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function intParam(req: Request, name: string): number | null {
  const s = String(req.params[name] ?? "");
  return /^\d{1,12}$/.test(s) ? Number(s) : null;
}

/**
 * Texts per other language from `labelsFor.<lang>.<key>` fields: only those
 * of the project's languages, and only ones changed from the built-in text.
 */
function labelOverrides(fields: Record<string, unknown>, languages: string[], saved: Record<string, Partial<Labels>>):
  { ok: true; value: Record<string, Partial<Labels>> } | { ok: false; errors: string[] } {
  const nested: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(fields)) {
    const dot = k.lastIndexOf(".");
    if (dot < 1) continue;
    const lang = k.slice(0, dot);
    if (!languages.includes(lang)) continue;
    (nested[lang] ??= {})[k.slice(dot + 1)] = v;
  }
  // A language with no fields on the form (just added, or an older page) keeps what's saved.
  for (const l of languages) if (!nested[l] && saved[l]) nested[l] = { ...saved[l] };
  const parsed = LabelOverridesSchema.safeParse(nested);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((i) => `Text ${i.message}`) };
  const value = Object.fromEntries(Object.entries(parsed.data).map(([l, o]) => {
    const builtIn = builtinLabels(l);
    return [l, Object.fromEntries(Object.entries(o).filter(([k, v]) => !builtIn || builtIn[k as keyof typeof builtIn] !== v))];
  }).filter(([, o]) => Object.keys(o as object).length));
  return { ok: true, value };
}

export function adminRoutes(d: Deps): Router {
  const r = Router();
  const { auth } = d;
  const R = (res: Response) => res.locals.repos as TenantRepos;
  const method = (res: Response): SignInMethod => (res.locals.signIn ??= d.signIn.method(R(res).tenant));
  const oidcOf = (res: Response): Oidc | null => {
    const m = method(res);
    return m.kind === "server" || m.kind === "tenant" ? m.oidc : null;
  };
  const passwordLogin = (res: Response) => {
    const m = method(res);
    return m.kind === "password" || (m.kind === "server" && m.passwordLogin);
  };
  /** The sign-in button's label, when the tenant uses a provider. */
  const providerLabel = (res: Response) => {
    const m = method(res);
    return m.kind === "server" ? m.oidc.displayName : m.kind === "tenant" ? m.settings.label : undefined;
  };
  const loginIpLimiter = new RateLimiter(20, 15 * 60_000);
  const loginEmailLimiter = new RateLimiter(5, 15 * 60_000);
  const writeLimiter = new RateLimiter(300, 60_000);
  const feedLimiter = new RateLimiter(20, 15 * 60_000);

  // Room for an update's translations and a project's texts in up to MAX_LANGUAGES languages.
  r.use(express.urlencoded({ extended: false, limit: "1mb", parameterLimit: 1000 }));
  // An import carries a whole export file; the general limit stays small everywhere else.
  r.use("/projects/:id/import", express.json({ limit: MAX_IMPORT_BYTES }));
  r.use(express.json({ limit: "200kb" }));
  // Links and redirects get the tenant's prefix from here on (see views/paths.ts).
  r.use((_req, res, next) => runWithTenantBase(d.prefix(R(res).tenant), next));
  r.use(auth.loadSession);
  r.use(auth.csrfProtect);
  r.use(rateLimit(writeLimiter, (req, res) => `a:${R(res).tenant.id}:${clientIp(req)}:${req.method === "GET" ? "r" : "w"}`));

  /**
   * The dashboard's own changelog, for the signed-in admin. Looked up by slug on
   * each page, so rotating the project's key needs no config change. The admin
   * is identified with a signed hash, so read state follows them across devices.
   */
  const whatsNew = (admin: Admin | undefined): WhatsNew | undefined => {
    const p = admin ? d.whatsNewProject() : undefined;
    if (!p || !admin) return undefined;
    const userId = `admin-${admin.id}`;
    return { publicKey: p.publicKey, userId, userHash: userHash(p.identitySecret, userId) };
  };

  const render = (req: Request, res: Response, title: string, body: SafeHtml, opts: { status?: number; scripts?: string[]; narrow?: boolean; privateUrl?: boolean; flashNext?: SafeHtml } = {}) => {
    const flash = typeof req.query.ok === "string" ? req.query.ok : undefined;
    const count = (v: unknown) => (typeof v === "string" && /^\d{1,5}$/.test(v) ? Number(v) : 0);
    res.status(opts.status ?? 200).type("html").send(
      layout({
        title, csrf: auth.csrfToken(req, res), flash, flashCounts: { n: count(req.query.n), skip: count(req.query.skip), left: count(req.query.left) }, flashNext: opts.flashNext, body, scripts: opts.scripts, narrow: opts.narrow, privateUrl: opts.privateUrl,
        nav: res.locals.admin ? d.dashboard?.nav?.(R(res).tenant) : undefined,
        notice: res.locals.admin ? d.dashboard?.notice?.(R(res).tenant) : undefined,
        // A page holding someone's invite link doesn't show whoever else is signed in on this browser.
        admin: opts.privateUrl ? undefined : res.locals.admin, whatsNew: opts.privateUrl ? undefined : whatsNew(res.locals.admin),
      }),
    );
  };
  const notFound = (req: Request, res: Response) => render(req, res, "Not found", pages.notFoundPage(), { status: 404 });

  /** Records a security-relevant event in the tenant's audit log, as the signed-in admin unless told otherwise. */
  const audit = (req: Request, res: Response, action: string, detail: Record<string, unknown> = {}, actor?: Actor) => {
    const a = res.locals.admin as Admin | undefined;
    R(res).audit.record(actor ?? (a ? { id: a.id, email: a.email } : "system"), action, detail, clientIp(req));
  };

  /**
   * Where a re-authentication returns to. Only these keys travel through the
   * login form and the OIDC round trip, so they can't become an open redirect.
   */
  const NEXT: Record<string, string> = {
    // An extension's pages, by path inside the tenant ("/billing"); never another site.
    ...Object.fromEntries(Object.entries(d.dashboard?.reauth ?? {}).filter(([, path]) => /^\/(?![/\\])/.test(path))),
    admins: "/admins", account: "/account", signin: "/settings/sign-in",
  };
  const nextKey = (v: unknown) => (typeof v === "string" && Object.hasOwn(NEXT, v) ? v : undefined);
  const afterSignIn = (key: string | undefined) => tp(key ? NEXT[key]! : "/projects");

  /**
   * Managing admins and API tokens needs a sign-in within the last 15 minutes.
   * Otherwise the person signs in again and comes back to the page the form
   * was on, to submit it again.
   */
  const requireRecentSignIn = (key: keyof typeof NEXT & string) => (req: Request, res: Response, next: () => void) => {
    if (auth.recentlySignedIn(res)) return next();
    res.redirect(303, tp(`/login?reauth=${key}`));
  };

  /* ---------------------------------------------------------- setup -- */

  const needsSetup = (res: Response) =>
    !!d.setup.token && d.setup.tenantId === R(res).tenant.id && passwordLogin(res) && R(res).admins.count() === 0;

  r.get("/", (_req, res) => res.redirect(303, tp(res.locals.admin ? "/projects" : needsSetup(res) ? "/setup" : "/login")));

  r.get("/setup", (req, res) => {
    if (!needsSetup(res)) return res.redirect(303, tp("/login"));
    render(req, res, "Setup", pages.setupPage({ csrf: auth.csrfToken(req, res) }), { narrow: true });
  });

  r.post("/setup", rateLimit(loginIpLimiter, (req) => `setup:${clientIp(req)}`), async (req, res) => {
    if (!needsSetup(res) || !d.setup.token) return res.redirect(303, tp("/login"));
    const errors: string[] = [];
    if (!safeEqual(str(req.body.token), d.setup.token)) errors.push("Setup token is wrong.");
    const email = EmailSchema.safeParse(req.body.email);
    if (!email.success) errors.push("Enter a valid email.");
    const password = str(req.body.password);
    if (password.length < MIN_PASSWORD_LENGTH) errors.push(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    if (errors.length || !email.success) {
      return render(req, res, "Setup", pages.setupPage({ csrf: auth.csrfToken(req, res), errors, email: str(req.body.email) }), { status: 400, narrow: true });
    }
    const id = R(res).admins.create(email.data, await hashPassword(password));
    d.setup.token = null;
    audit(req, res, "user.created", { email: email.data, via: "setup" }, { id, email: email.data });
    auth.startSession(res, id);
    res.redirect(303, tp("/projects"));
  });

  /* ---------------------------------------------------------- login -- */

  const loginOptions = (res: Response) => ({ oidcName: providerLabel(res), passwordLogin: passwordLogin(res), forgot: passwordLogin(res) && d.outbox.enabled });
  const loginPage = (req: Request, res: Response, o: { error?: string; email?: string; notice?: string; status?: number; reauth?: string; providerSignOut?: { name: string; url: string } } = {}) =>
    render(req, res, "Sign in", pages.loginPage({ csrf: auth.csrfToken(req, res), ...loginOptions(res), ...o }), { status: o.status, narrow: true });

  /** A one-time password link (the token is only ever in this URL, and in the email or page that carries it). */
  const linkUrl = (token: string) => `${d.publicUrl}${tp(`/welcome/${token}`)}`;

  r.get("/login", (req, res) => {
    const reauth = nextKey(req.query.reauth);
    const admin = res.locals.admin as Admin | undefined;
    if (admin && !reauth) return res.redirect(303, tp("/projects"));
    if (needsSetup(res)) return res.redirect(303, tp("/setup"));
    if (reauth) {
      return loginPage(req, res, { reauth, email: admin?.email, notice: admin ? "For your security, sign in again to continue." : undefined });
    }
    const notice = req.query.signed_out === "1" ? "You're signed out."
      : req.query.switched === "1" ? `Sign-in has changed: everyone signs in with ${providerLabel(res) ?? "their email and password"} from now on.` : undefined;
    loginPage(req, res, { notice });
  });

  /* ----------------------------------------------------- OIDC login -- */

  /**
   * Results of test sign-ins with pending settings, by a one-time key. The
   * callback can't see the admin's session (its SameSite=Strict cookie isn't
   * sent on the way back from the provider), so it parks the result here and
   * continues to a dashboard page that checks it's the same admin.
   */
  const testResults = new Map<string, { tenant: number; admin: number; fingerprint: string; exp: number; result: { ok: true; subject: string; email: string } | { ok: false; error: string } }>();
  /**
   * Test sign-ins in progress, by their OIDC state: only a signed-in admin can
   * start one, so a forged round-trip cookie can't. Also records which settings
   * were being tested.
   */
  const testStarts = new Map<string, { tenant: number; admin: number; fingerprint: string; exp: number }>();
  const MAX_TESTS = 500;
  const remember = <T extends { exp: number }>(map: Map<string, T>, key: string, v: T) => {
    const now = Date.now();
    for (const [k, x] of map) if (x.exp < now) map.delete(k);
    while (map.size >= MAX_TESTS) map.delete(map.keys().next().value!);
    map.set(key, v);
  };
  const parkTestResult = (v: Omit<typeof testResults extends Map<string, infer T> ? T : never, "exp">) => {
    const key = randomToken(24);
    remember(testResults, key, { ...v, exp: Date.now() + 10 * 60_000 });
    return key;
  };

  /** Whether the tenant's claim rule holds, reading userinfo when neither token has the claim. */
  const claimResult = async (oidc: Oidc, s: TenantOidcSettings, id: OidcIdentity): Promise<boolean | undefined> => {
    if (!s.claim) return undefined;
    let ok = claimMatches(id.claimSources, s.claim);
    if (ok === undefined && id.accessToken) {
      const info = await oidc.userinfo(id.accessToken, String(id.claims.sub));
      if (info) ok = claimMatches([info], s.claim);
    }
    return ok;
  };

  r.get("/login/oidc", async (req, res, next) => {
    const testing = req.query.test === "1";
    const admin = res.locals.admin as Admin | undefined;
    try {
      let oidc: Oidc | null;
      let fingerprint = "";
      if (testing) {
        // Testing new settings: only for a signed-in admin, and signs nobody in.
        if (!admin) return res.redirect(303, tp("/login"));
        const p = d.signIn.pendingProvider(R(res).tenant);
        oidc = p?.oidc ?? null;
        fingerprint = p?.pending.fingerprint ?? "";
      } else {
        oidc = oidcOf(res);
        const m = method(res);
        if (m.kind === "tenant" && !oidc) return loginPage(req, res, { error: m.problem, status: 503 });
      }
      if (!oidc) return notFound(req, res);
      const nextKeyValue = testing ? "signin" : nextKey(req.query.reauth);
      const { url, pending } = await oidc.start(R(res).tenant.id, oidcRedirectUri(d.publicUrl, d.prefix(R(res).tenant)), {
        fresh: !testing && !!nextKeyValue, next: nextKeyValue, test: testing ? admin!.id : undefined,
      });
      if (testing) remember(testStarts, pending.state, { tenant: R(res).tenant.id, admin: admin!.id, fingerprint, exp: pending.exp });
      auth.setPendingLogin(res, encodePending(pending));
      res.redirect(303, url);
    } catch (err) {
      if (err instanceof SecretBoxError) return loginPage(req, res, { error: "Sign-in settings can't be read on this server. Ask the server operator.", status: 503 });
      if (!(err instanceof OidcLoginError)) return next(err);
      console.warn(`[oidc] ${err.message} ${err.detail ?? ""}`);
      if (testing) {
        const error = err.message + (err.detail ? ` (${err.detail.slice(0, 300)})` : "");
        return res.redirect(303, tp(`/settings/sign-in/tested?r=${parkTestResult({ tenant: R(res).tenant.id, admin: admin!.id, fingerprint: "", result: { ok: false, error } })}`));
      }
      loginPage(req, res, { error: err.message, status: err.status });
    }
  });

  r.get("/login/oidc/callback", async (req, res, next) => {
    const raw = decodePending(auth.takePendingLogin(req, res));
    // A sign-in started in another tenant can't be completed here.
    const pending = raw && raw.tenant === R(res).tenant.id ? raw : null;
    if (pending?.test !== undefined) return testCallback(req, res, pending, next);
    const oidc = oidcOf(res);
    if (!oidc) return notFound(req, res);
    if (!pending) return loginPage(req, res, { error: "That sign-in link has expired. Please sign in again.", status: 400 });
    let identity: Awaited<ReturnType<typeof oidc.finish>> | undefined;
    try {
      identity = await oidc.finish(new URL(req.originalUrl, d.publicUrl + "/"), pending);
      const m = method(res);
      let admin: Admin;
      if (m.kind === "tenant") {
        identity.emailVerified = emailVerified(m.settings, identity.claims);
        admin = admitMember(R(res).admins, m.settings, identity, await claimResult(oidc, m.settings, identity), R(res).limits);
        if (admin.last_login_at === null && (admin.source === "domain" || admin.source === "claim")) {
          audit(req, res, "user.joined", { via: admin.source }, { id: admin.id, email: admin.email });
        }
      } else {
        oidc.authorize(identity);
        admin = provisionOidcAdmin(R(res).admins, identity, R(res).limits);
      }
      auth.endSession(req, res); // never reuse a pre-login session id
      auth.startSession(res, admin.id, identity.idToken ?? "");
      R(res).admins.touchLogin(admin.id);
      audit(req, res, "user.signed_in", { method: "oidc", ...(pending.fresh ? { reauth: true } : {}) }, { id: admin.id, email: admin.email });
      // The session cookie is SameSite=Strict, and browsers withhold those on
      // a redirect chain that started on the provider's site. Continue from a
      // page of our own instead, so the first dashboard request carries it.
      res.status(200).type("html").send(pages.continuePage(afterSignIn(nextKey(pending.next))));
    } catch (err) {
      if (!(err instanceof OidcLoginError)) return next(err);
      console.warn(`[oidc] sign-in refused: ${err.message} ${err.detail ?? ""}`);
      // The provider signed them in but the rules refused them: worth an
      // admin's attention. (Failures before that have no identity to record.)
      if (identity) {
        const known = R(res).admins.byOidcSubject(identity.subject);
        audit(req, res, "user.sign_in_failed", { method: "oidc", email: identity.email.slice(0, 254), reason: err.message.slice(0, 200) },
          known ? { id: known.id, email: known.email } : "system");
      }
      // Signed in at the provider but refused here: let them sign out there to switch accounts.
      const signOutUrl = identity ? await oidc.logoutUrl(undefined, `${d.publicUrl}${tp("/login")}?signed_out=1`) : null;
      loginPage(req, res, { error: err.message, status: err.status, providerSignOut: signOutUrl ? { name: oidc.displayName, url: signOutUrl } : undefined });
    }
  });

  /** The end of a test sign-in with pending settings: checks them, signs nobody in. */
  const testCallback = async (req: Request, res: Response, pending: PendingLogin, next: (err: unknown) => void) => {
    const started = testStarts.get(pending.state);
    testStarts.delete(pending.state);
    if (!started || started.exp < Date.now() || started.tenant !== R(res).tenant.id || started.admin !== pending.test) {
      return loginPage(req, res, { error: "That sign-in link has expired. Please sign in again.", status: 400 });
    }
    const tester = R(res).admins.byId(pending.test!);
    const park = (fingerprint: string, result: { ok: true; subject: string; email: string } | { ok: false; error: string }) =>
      res.status(200).type("html").send(pages.continuePage(tp(`/settings/sign-in/tested?r=${parkTestResult({ tenant: R(res).tenant.id, admin: tester!.id, fingerprint, result })}`)));
    if (!tester || tester.disabled_at !== null) return notFound(req, res);
    let p: ReturnType<SignIn["pendingProvider"]>;
    try {
      p = d.signIn.pendingProvider(R(res).tenant);
    } catch (err) {
      return park("", { ok: false, error: err instanceof SecretBoxError ? "The saved client secret can't be read on this server." : String(err) });
    }
    // Never exchange a code from one version of the settings at another's token endpoint.
    if (!p || p.pending.fingerprint !== started.fingerprint) return park("", { ok: false, error: "The new settings were changed or removed during the test. Test them again." });
    try {
      const identity = await p.oidc.finish(new URL(req.originalUrl, d.publicUrl + "/"), pending);
      identity.emailVerified = emailVerified(p.pending.settings, identity.claims);
      checkTestSignIn(R(res).admins, p.pending.settings, identity, await claimResult(p.oidc, p.pending.settings, identity), tester);
      park(p.pending.fingerprint, { ok: true, subject: identity.subject, email: identity.email });
    } catch (err) {
      if (!(err instanceof OidcLoginError)) return next(err);
      console.warn(`[oidc] test sign-in failed: ${err.message} ${err.detail ?? ""}`);
      park(p.pending.fingerprint, { ok: false, error: err.message + (err.detail ? ` (${err.detail.slice(0, 300)})` : "") });
    }
  };

  r.post("/login", async (req, res) => {
    if (!passwordLogin(res)) return notFound(req, res);
    const emailRaw = str(req.body.email).trim().toLowerCase().slice(0, 254);
    const password = str(req.body.password).slice(0, 1024);
    const ipKey = `ip:${clientIp(req)}`;
    const emailKey = `em:${R(res).tenant.id}:${emailRaw}`;
    const fail = (msg: string, status = 401) => loginPage(req, res, { error: msg, email: emailRaw, status, reauth: nextKey(req.body.reauth) });

    if (loginIpLimiter.isBlocked(ipKey) || loginEmailLimiter.isBlocked(emailKey)) {
      res.setHeader("Retry-After", String(Math.max(loginIpLimiter.retryAfterSeconds(ipKey), loginEmailLimiter.retryAfterSeconds(emailKey))));
      return fail("Too many attempts. Wait a few minutes and try again.", 429);
    }
    const admin = R(res).admins.byEmail(emailRaw);
    // Always run one scrypt so response time doesn't reveal which emails exist.
    const ok = await verifyPassword(password, admin?.password_hash ?? (await dummyPasswordHash()));
    // A disabled admin gets the same answer as a wrong password.
    if (!admin || !ok || admin.disabled_at !== null) {
      loginIpLimiter.hit(ipKey);
      loginEmailLimiter.hit(emailKey);
      if (admin) audit(req, res, "user.sign_in_failed", { method: "password", ...(admin.disabled_at !== null && ok ? { reason: "disabled" } : {}) }, { id: admin.id, email: admin.email });
      return fail("Email or password is incorrect.");
    }
    loginEmailLimiter.reset(emailKey);
    const next = nextKey(req.body.reauth);
    auth.endSession(req, res); // never reuse a pre-login session id
    auth.startSession(res, admin.id);
    R(res).admins.touchLogin(admin.id);
    audit(req, res, "user.signed_in", { method: "password", ...(next ? { reauth: true } : {}) }, { id: admin.id, email: admin.email });
    res.redirect(303, afterSignIn(next));
  });

  r.post("/logout", async (req, res) => {
    const admin = res.locals.admin as Admin | undefined;
    const idToken = auth.endSession(req, res);
    const signedOut = `${d.publicUrl}${tp("/login")}?signed_out=1`;
    // Also end the Keycloak session, or "Sign in" would let them straight back in.
    const oidc = oidcOf(res);
    const keycloak = oidc && (idToken || admin?.oidc_subject) ? await oidc.logoutUrl(idToken, signedOut) : null;
    res.redirect(303, keycloak ?? tp("/login?signed_out=1"));
  });

  /* ------------------------------------------- invite / reset links -- */

  const welcomeLimiter = new RateLimiter(30, 15 * 60_000);
  /** The person opening an invite link isn't signed in yet: these come before requireAdmin. */
  const welcome = (req: Request, res: Response, o: { status?: number; errors?: string[]; purpose?: LinkPurpose; email?: string } = {}) => {
    // The token is in this page's URL: keep it out of Referer headers and caches.
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Cache-Control", "no-store, no-transform");
    render(req, res, o.email ? "Set your password" : "Link expired",
      pages.welcomePage({ csrf: auth.csrfToken(req, res), token: String(req.params.token), errors: o.errors, purpose: o.purpose, email: o.email }),
      { status: o.status, narrow: true, privateUrl: true });
  };

  r.get("/welcome/:token", rateLimit(welcomeLimiter, (req) => `welcome:${clientIp(req)}`), (req, res) => {
    if (!passwordLogin(res)) return notFound(req, res);
    const found = R(res).links.resolve(String(req.params.token));
    if (!found) return welcome(req, res, { status: 410 });
    welcome(req, res, { purpose: found.link.purpose, email: found.admin.email });
  });

  r.post("/welcome/:token", rateLimit(welcomeLimiter, (req) => `welcome:${clientIp(req)}`), async (req, res) => {
    if (!passwordLogin(res)) return notFound(req, res);
    const found = R(res).links.resolve(String(req.params.token));
    if (!found) return welcome(req, res, { status: 410 });
    const { link, admin } = found;
    const password = str(req.body.password);
    if (password.length < MIN_PASSWORD_LENGTH || password.length > 1024) {
      return welcome(req, res, { status: 400, purpose: link.purpose, email: admin.email, errors: [`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`] });
    }
    const hash = await hashPassword(password);
    if (!R(res).links.consume(link.token_hash)) return welcome(req, res, { status: 410 }); // used in another tab meanwhile
    R(res).admins.setPassword(admin.id, hash);
    R(res).links.revokeFor(admin.id); // any other link they had is used up too
    // A reset means the old password may be known to someone else: end
    // everything that was signed in with it.
    d.sessions.destroyAllFor(admin.id);
    const revoked = d.apiTokens.revokeAllFor(admin.id);
    auth.endSession(req, res);
    auth.startSession(res, admin.id);
    R(res).admins.touchLogin(admin.id);
    audit(req, res, "user.password_set", { via: link.purpose, ...(revoked ? { tokens_revoked: revoked } : {}) }, { id: admin.id, email: admin.email });
    res.redirect(303, tp("/projects?ok=welcome"));
  });

  /* ------------------------------------------------ forgot password -- */

  const forgotIpLimiter = new RateLimiter(5, 15 * 60_000);
  const forgotEmailLimiter = new RateLimiter(3, 3_600_000);
  const forgotAvailable = (res: Response) => passwordLogin(res) && d.outbox.enabled && !needsSetup(res);
  const forgotPage = (req: Request, res: Response, o: { sent?: string; error?: string; email?: string; status?: number } = {}) =>
    render(req, res, "Reset your password", pages.forgotPage({ csrf: auth.csrfToken(req, res), ...o }), { status: o.status, narrow: true });

  r.get("/login/forgot", (req, res) => {
    if (!forgotAvailable(res)) return notFound(req, res);
    forgotPage(req, res);
  });

  // The answer is the same whether or not the email is an admin's, and the
  // email goes out after the response, so neither its text nor its timing tells.
  r.post("/login/forgot", (req, res) => {
    if (!forgotAvailable(res)) return notFound(req, res);
    const email = EmailSchema.safeParse(req.body.email);
    if (!email.success) return forgotPage(req, res, { error: "Enter your email.", email: str(req.body.email).slice(0, 254), status: 400 });
    const ipKey = `forgot:${ipBucket(clientIp(req))}`;
    if (forgotIpLimiter.isBlocked(ipKey)) {
      res.setHeader("Retry-After", String(forgotIpLimiter.retryAfterSeconds(ipKey)));
      return forgotPage(req, res, { error: "Too many requests. Wait a few minutes and try again.", email: email.data, status: 429 });
    }
    forgotIpLimiter.hit(ipKey);
    forgotPage(req, res, { sent: email.data });
    setImmediate(async () => {
      try {
        // Only enabled admins who have a password: a pending invite stays the one its admin sent.
        const tenantId = R(res).tenant.id;
        const admin = R(res).admins.byEmail(email.data);
        if (!admin || admin.disabled_at !== null || !admin.password_hash) return;
        // Counted per admin (not per address typed), and only when an email can go out.
        const adminKey = `forgot:${tenantId}:${admin.id}`;
        if (forgotEmailLimiter.isBlocked(adminKey) || !d.outbox.available(tenantId, "self")) return;
        forgotEmailLimiter.hit(adminKey);
        const token = R(res).links.create(admin.id, "reset", admin.id, Date.now(), { self: true });
        const sent = await d.outbox.send(tenantId, linkEmail({ to: admin.email, tenant: R(res).tenant.name, purpose: "reset", url: linkUrl(token), sender: "self" }), "self");
        audit(req, res, "user.link_created", { user: admin.id, email: admin.email, purpose: "reset", via: "forgot", emailed: sent.ok }, { id: admin.id, email: admin.email });
      } catch (err) {
        console.error("[email] forgot-password failed:", err);
      }
    });
  });

  /* ------------------------------------------------ everything below -- */

  r.use(auth.requireAdmin);
  const me = (res: Response) => res.locals.admin as Admin;

  const loadProject = (req: Request, res: Response): Project | undefined => {
    const id = intParam(req, "id");
    const p = id === null ? undefined : R(res).projects.byId(id);
    if (!p) notFound(req, res);
    return p;
  };

  /* ------------------------------------------------------- projects -- */

  r.get("/projects", (req, res) => {
    render(req, res, "Projects", pages.projectsPage({ projects: R(res).projects.list(), csrf: auth.csrfToken(req, res) }));
  });

  r.post("/projects", (req, res) => {
    const errors: string[] = [];
    const name = NameSchema.safeParse(req.body.name);
    const slug = SlugSchema.safeParse(req.body.slug);
    if (!name.success) errors.push(name.error.issues[0]!.message);
    if (!slug.success) errors.push(slug.error.issues[0]!.message);
    else if (R(res).projects.slugTaken(slug.data)) errors.push("That slug is already used by another project or collection.");
    const refused = R(res).limits.refuse("project.create");
    if (refused) errors.push(refused);
    if (errors.length || !name.success || !slug.success) {
      return render(req, res, "Projects", pages.projectsPage({
        projects: R(res).projects.list(), csrf: auth.csrfToken(req, res), errors,
        values: { name: str(req.body.name), slug: str(req.body.slug) },
      }), { status: 400 });
    }
    const id = R(res).projects.create(name.data, slug.data);
    audit(req, res, "project.created", { project: id, slug: slug.data });
    res.redirect(303, tp(`/projects/${id}?ok=project-created`));
  });

  const setupState = (p: Project, entries: Pick<Entry, "status">[], users: number): pages.SetupState => ({
    published: entries.some((e) => e.status === "published"), origins: p.allowedOrigins.length > 0, seen: users > 0, publicPage: p.publicPage,
  });

  r.get("/projects/:id", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const entries = R(res).entries.listForAdmin(p.id);
    const stats = R(res).entries.projectStats(p.id);
    render(req, res, p.name, pages.entriesPage({ project: p, entries, stats, setup: setupState(p, entries, stats.users), csrf: auth.csrfToken(req, res) }));
  });

  /* -------------------------------------------------------- entries -- */

  const blankEntry = (): pages.EntryFormValues => ({
    title: "", summary: "", body_md: "", category: "new", published_at: null, status: "draft", quiet: false,
    pinned: false, expires_at: null, cta_label: "", cta_url: "", audience_text: "", audience_match: "all", translations: {},
    release: "", external_ref: "",
  });

  r.get("/projects/:id/entries/new", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    render(req, res, "New update", pages.entryFormPage({ project: p, values: blankEntry(), csrf: auth.csrfToken(req, res) }));
  });

  r.get("/projects/:id/entries/:eid", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const eid = intParam(req, "eid");
    const e = eid === null ? undefined : R(res).entries.byId(p.id, eid);
    if (!e) return notFound(req, res);
    const audience = readAudience(e.audience);
    render(req, res, e.title, pages.entryFormPage({ project: p, entry: e, csrf: auth.csrfToken(req, res), values: {
      ...e, quiet: e.quiet === 1, pinned: e.pinned === 1, cta_label: e.cta_label ?? "", cta_url: e.cta_url ?? "",
      release: e.release ?? "", external_ref: e.external_ref ?? "",
      // Unreadable rules (shown to no one) come back as a rule the admin has to fix or remove.
      audience_text: audience === "invalid" ? "unreadable_audience exists" : audienceText(audience),
      audience_match: audience && audience !== "invalid" ? audience.match : "all",
      translations: Object.fromEntries(Object.entries(R(res).entries.translations(p.id, e.id)).map(([l, t]) => [l, { title: t.title, summary: t.summary, body_md: t.body_md, cta_label: t.cta_label ?? "" }])),
    } }), { flashNext: req.query.ok === "published" ? pages.publishedNext(p, setupState(p, [e], R(res).entries.projectStats(p.id).users)) : undefined });
  });

  const saveEntry = (req: Request, res: Response, p: Project, existingId: number | null) => {
    const existing = existingId === null ? undefined : R(res).entries.byId(p.id, existingId);
    if (existingId !== null && !existing) return notFound(req, res);
    const title = plainText(str(req.body.title));
    const summary = plainText(str(req.body.summary));
    const body_md = str(req.body.body_md).replace(/\r\n/g, "\n");
    const category = (CATEGORIES as readonly string[]).includes(str(req.body.category)) ? (str(req.body.category) as Category) : "new";
    const publish = str(req.body.action) === "publish";
    const errors = entryProblems(title, summary, body_md);
    let published_at: number | null = null;
    const when = str(req.body.published_at).trim();
    if (when) {
      const t = Date.parse(when);
      if (Number.isNaN(t)) errors.push("Publish date is not a valid date.");
      else published_at = t;
    }
    if (publish && published_at === null) published_at = existing?.published_at ?? Date.now();
    let expires_at: number | null = null;
    const until = str(req.body.expires_at).trim();
    if (until) {
      const t = Date.parse(until);
      if (Number.isNaN(t)) errors.push("“Stop showing after” is not a valid date.");
      else expires_at = t;
    }
    const cta_label = plainText(str(req.body.cta_label));
    const cta_url = str(req.body.cta_url).trim();
    errors.push(...extraProblems({ ctaLabel: cta_label, ctaUrl: cta_url, publishedAt: published_at ?? Date.now(), expiresAt: expires_at }));
    const quiet = req.body.quiet === "1";
    const pinned = req.body.pinned === "1";
    const audience_text = str(req.body.audience).replace(/\r\n/g, "\n").slice(0, 5000);
    const audience_match = str(req.body.audience_match) === "any" ? "any" : "all";
    const audience = parseAudienceText(audience_text, audience_match);
    errors.push(...audience.errors);
    // A new or changed audience needs a plan that has them; one already saved can stay.
    if (audience.audience && audienceJson(audience.audience) !== (existing?.audience ?? null)) {
      const refused = R(res).limits.refuse("audiences");
      if (refused) errors.push(refused);
    }
    const release = str(req.body.release).trim();
    if (release && !RELEASE_RE.test(release)) errors.push(RELEASE_RULE);
    const external_ref = str(req.body.external_ref).trim();
    if (external_ref.length > MAX_EXTERNAL_REF) errors.push(`The reference must be ${MAX_EXTERNAL_REF} characters or fewer.`);
    const sameRef = external_ref ? R(res).entries.byExternalRef(p.id, external_ref) : undefined;
    if (sameRef && sameRef.id !== existing?.id) errors.push(`Another update already has this reference: “${sameRef.title}”.`);
    // One block per other language: all empty means no translation (a saved one is removed).
    const translations: Record<string, TranslationFields> = {};
    for (const l of p.languages) {
      const t = cleanTranslation({ title: req.body[`tr.${l}.title`], summary: req.body[`tr.${l}.summary`], body_md: req.body[`tr.${l}.body_md`], cta_label: req.body[`tr.${l}.cta_label`] });
      if (!t) continue;
      translations[l] = t;
      errors.push(...translationProblems(l, t));
    }
    const values: pages.EntryFormValues = {
      title, summary, body_md, category, published_at, status: publish ? "published" : "draft", quiet, pinned, expires_at, cta_label, cta_url,
      audience_text, audience_match, translations, release, external_ref,
    };
    if (errors.length) {
      return render(req, res, "Update", pages.entryFormPage({ project: p, entry: existing, values, errors, csrf: auth.csrfToken(req, res) }), { status: 400 });
    }
    const input = { ...values, category, body_html: renderMarkdown(body_md), cta_label: cta_label || null, cta_url: cta_url || null, audience: audience.audience };
    const id = existing ? (R(res).entries.update(p.id, existing.id, input), existing.id) : R(res).entries.create(p.id, me(res).id, input);
    if (p.languages.length) {
      R(res).entries.setTranslations(p.id, id, Object.fromEntries(p.languages.map((l) => [l, translations[l] ? translationInput(translations[l]) : null])));
    }
    const flash = !publish ? "draft" : (published_at ?? 0) > Date.now() ? "scheduled" : "published";
    res.redirect(303, tp(`/projects/${p.id}/entries/${id}?ok=${flash}`));
  };

  r.post("/projects/:id/entries", (req, res) => {
    const p = loadProject(req, res);
    if (p) saveEntry(req, res, p, null);
  });

  /** Publishes a release's drafts, as when it's deployed. */
  r.post("/projects/:id/releases/publish", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const release = str(req.body.release).trim();
    if (!RELEASE_RE.test(release)) return notFound(req, res);
    const published = R(res).entries.publishRelease(p.id, release);
    audit(req, res, "release.published", { project: p.id, release, count: published.length });
    res.redirect(303, tp(`/projects/${p.id}?ok=bulk-publish&n=${published.length}`));
  });

  /* ------------------------------------------------- export / import -- */

  /** A download of the given updates: text and dates, no statistics. */
  const sendExport = (req: Request, res: Response, p: Project, entries: Entry[]) => {
    audit(req, res, "entries.exported", { project: p.id, count: entries.length });
    res.set("Content-Disposition", `attachment; filename="${exportFileName(p.slug)}"`);
    res.type("application/json").send(`${JSON.stringify(exportFile(p, entries, Date.now(), (id) => R(res).entries.translations(p.id, id)), null, 2)}\n`);
  };

  r.get("/projects/:id/export", (req, res) => {
    const p = loadProject(req, res);
    if (p) sendExport(req, res, p, R(res).entries.listForAdmin(p.id));
  });

  r.get("/projects/:id/import", (req, res) => {
    const p = loadProject(req, res);
    if (p) render(req, res, `Import into ${p.name}`, pages.importPage({ project: p, csrf: auth.csrfToken(req, res) }));
  });

  /**
   * The dashboard script sends the file's JSON with the options. The whole
   * file is checked first; any problem stores nothing. Updates come in as
   * drafts unless asked otherwise, as a published one shows as new to everyone.
   */
  r.post("/projects/:id/import", (req, res) => {
    const id = intParam(req, "id");
    const p = id === null ? undefined : R(res).projects.byId(id);
    if (!p) return void res.status(404).json({ errors: ["This project doesn't exist."] });
    const { updates, errors } = parseImport(req.body?.file);
    if (!errors.length && updates.some((u) => u.audience)) {
      const refused = R(res).limits.refuse("audiences");
      if (refused) errors.push(`Some updates have an audience. ${refused}`);
    }
    if (errors.length) return void res.status(400).json({ errors: errors.slice(0, 20), more: Math.max(0, errors.length - 20) });
    const asDrafts = req.body?.as_drafts !== false;
    const { imported, skipped } = addImported(req, res, p, updates, { asDrafts, skipDuplicates: req.body?.skip_duplicates !== false });
    res.json({ imported, skipped, redirect: tp(`/projects/${p.id}?ok=${asDrafts ? "imported-drafts" : "imported"}&n=${imported}&skip=${skipped}`) });
  });

  /** Stores imported updates, leaving out those already in the project: same title and date, or (from a feed) the same post. */
  const addImported = (req: Request, res: Response, p: Project, updates: ImportedUpdate[], o: { asDrafts: boolean; skipDuplicates: boolean; feed?: string }) => {
    const { asDrafts, skipDuplicates } = o;
    const key = (e: { title: string; published_at: number | null }) => `${e.title}\u0000${e.published_at ?? ""}`;
    const existing = R(res).entries.listForAdmin(p.id);
    const seen = new Set(existing.map(key));
    const refs = new Set(o.feed ? existing.flatMap((e) => e.external_ref ?? []) : []);
    const now = Date.now();
    let skipped = 0;
    const toAdd = updates.flatMap((u) => {
      if (skipDuplicates && (seen.has(key(u)) || (u.external_ref && refs.has(u.external_ref)))) { skipped++; return []; }
      seen.add(key(u));
      const status = asDrafts ? "draft" : u.status;
      return [{ ...u, status, published_at: status === "published" ? (u.published_at ?? now) : u.published_at, body_html: renderMarkdown(u.body_md) }];
    });
    const imported = R(res).entries.importMany(p.id, me(res).id, toAdd);
    audit(req, res, "entries.imported", { project: p.id, count: imported, skipped, as_drafts: asDrafts, ...(o.feed ? { feed: o.feed } : {}) });
    return { imported, skipped };
  };

  /** Posts from another changelog's RSS or Atom feed, always as drafts. */
  r.post("/projects/:id/import/feed", async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const typed = str(req.body.url).trim().slice(0, 2000);
    const quiet = req.body.quiet === "1";
    const refuse = (message: string, status = 400) => render(req, res, `Import into ${p.name}`, pages.importPage({
      project: p, csrf: auth.csrfToken(req, res), feed: { url: typed, quiet }, errors: [{ field: "feed-url", message }],
    }), { status });
    const url = feedUrl(typed, d.allowPrivateIssuers);
    if (!url) return refuse("Enter the address of your changelog or its feed, such as https://headwayapp.co/your-changelog.");
    if (!feedLimiter.hit(String(R(res).tenant.id))) return refuse("That's a lot of imports in a short time. Try again in 15 minutes.", 429);
    try {
      const feed = await fetchFeed(url, d.feedFetch, d.allowPrivateIssuers);
      const { updates, left } = parseFeed(feed.xml, feed.url, { quiet });
      const { imported, skipped } = addImported(req, res, p, updates, { asDrafts: true, skipDuplicates: true, feed: new URL(feed.url).host });
      res.redirect(303, tp(`/projects/${p.id}?ok=imported-feed&n=${imported}&skip=${skipped}&left=${left}`));
    } catch (err) {
      if (!(err instanceof FeedError)) throw err;
      refuse(err.message);
    }
  });

  /**
   * One action on the updates ticked in the list. `ids` comes as repeated
   * fields, or joined with commas by the dashboard script (the form parser
   * takes only 1,000 fields).
   */
  r.post("/projects/:id/entries/bulk", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const raw = ([] as unknown[]).concat(req.body.ids ?? []).flatMap((v) => (typeof v === "string" ? v.split(",") : []));
    const ids = [...new Set(raw.map((s) => s.trim()).filter((s) => /^[1-9]\d{0,15}$/.test(s)).map(Number))].filter(Number.isSafeInteger);
    const back = (ok: string, counts = "") => res.redirect(303, tp(`/projects/${p.id}?ok=${ok}${counts}`));
    if (ids.length === 0) return back("bulk-none");
    if (ids.length > MAX_BULK) return back("bulk-too-many");
    const action = str(req.body.action);
    if (action === "export") {
      const wanted = new Set(ids);
      const chosen = R(res).entries.listForAdmin(p.id).filter((e) => wanted.has(e.id));
      return chosen.length ? sendExport(req, res, p, chosen) : back("bulk-none");
    }
    const entries = R(res).entries;
    let changed: BulkChanged[];
    if (action === "publish") changed = entries.publishMany(p.id, ids);
    else if (action === "draft") changed = entries.unpublishMany(p.id, ids);
    else if (action === "delete") changed = entries.deleteMany(p.id, ids);
    else if (action === "quiet") changed = entries.quietMany(p.id, ids);
    else if (action === "show-again") {
      changed = entries.showAgainMany(p.id, ids);
      for (const e of changed) audit(req, res, "entry.shown_again", { project: p.id, entry: e.id, title: e.title.slice(0, 140) });
    } else return res.status(400).type("text").send("Unknown action.");
    back(`bulk-${action}`, `&n=${changed.length}&skip=${ids.length - changed.length}`);
  });

  r.post("/projects/:id/entries/:eid", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const eid = intParam(req, "eid");
    if (eid === null) return notFound(req, res);
    saveEntry(req, res, p, eid);
  });

  /** Unread for everyone again; the statistics stay. Only for live updates. */
  r.post("/projects/:id/entries/:eid/show-again", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const eid = intParam(req, "eid");
    const e = eid === null ? undefined : R(res).entries.byId(p.id, eid);
    if (!e) return notFound(req, res);
    if (!R(res).entries.showAgain(p.id, e.id)) return res.redirect(303, tp(`/projects/${p.id}/entries/${e.id}`));
    audit(req, res, "entry.shown_again", { project: p.id, entry: e.id, title: e.title.slice(0, 140) });
    res.redirect(303, tp(`/projects/${p.id}/entries/${e.id}?ok=shown-again`));
  });

  r.post("/projects/:id/entries/:eid/delete", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const eid = intParam(req, "eid");
    if (eid !== null) R(res).entries.delete(p.id, eid);
    res.redirect(303, tp(`/projects/${p.id}?ok=deleted`));
  });

  /* ------------------------------------------------------- settings -- */

  const settingsValues = (p: Project): pages.SettingsValues => ({
    name: p.name, slug: p.slug, requireIdentity: p.requireIdentity, allowedOrigins: p.allowedOrigins.join("\n"),
    theme: p.theme, labels: p.labels, customCss: p.customCss, publicPage: p.publicPage, webhooks: p.webhooks.join("\n"),
    language: p.language, languages: p.languages.join(", "), labelTranslations: p.labelTranslations,
  });
  /** Where this tenant's public changelog pages live: <base>/<project slug>. */
  const publicBase = (res: Response) => `${d.publicUrl}${d.prefix(R(res).tenant)}/changelog`;

  r.get("/projects/:id/settings", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    render(req, res, `${p.name} settings`, pages.settingsPage({ project: p, values: settingsValues(p), csrf: auth.csrfToken(req, res), publicBase: publicBase(res) }), {
      scripts: [assetUrl("/widget.js")],
      flashNext: req.query.ok === "saved" ? pages.savedNext(p, setupState(p, R(res).entries.listForAdmin(p.id), R(res).entries.projectStats(p.id).users)) : undefined,
    });
  });

  /** Collects `prefix.key` form fields into an object. */
  const group = (body: Record<string, unknown>, prefix: string) =>
    Object.fromEntries(Object.entries(body).filter(([k]) => k.startsWith(`${prefix}.`)).map(([k, v]) => [k.slice(prefix.length + 1), v]));

  r.post("/projects/:id/settings", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const errors: FormError[] = [];
    const problem = (field: string | undefined, ...messages: string[]) => errors.push(...messages.map((message) => ({ message, field })));
    const name = NameSchema.safeParse(req.body.name);
    const slug = SlugSchema.safeParse(req.body.slug);
    if (!name.success) problem("project-name", name.error.issues[0]!.message);
    if (!slug.success) problem("project-slug", slug.error.issues[0]!.message);
    else if (R(res).projects.slugTaken(slug.data, p.id)) problem("project-slug", "That slug is already used by another project or collection.");

    const { origins, errors: originErrors } = parseOrigins(str(req.body.allowedOrigins).split(/[\n,]/).map((s) => s.trim()).filter(Boolean));
    problem("allowed-origins", ...originErrors);
    const { urls: webhooks, errors: webhookErrors } = parseWebhooks(str(req.body.webhooks).split(/\s+/).filter(Boolean));
    problem("webhook-urls", ...webhookErrors);

    // "Same as accent" stores no colour for New, so it follows later accent changes.
    // A ticked "same as …" box empties its colour, which then follows the other one.
    const follow = [req.body.follow].flat().filter((f): f is keyof typeof FOLLOWING_COLORS => typeof f === "string" && Object.hasOwn(FOLLOWING_COLORS, f));
    const theme = ThemeSchema.safeParse({ ...group(req.body, "theme"), ...Object.fromEntries(follow.map((f) => [f, ""])) });
    if (!theme.success) for (const i of theme.error.issues) problem(undefined, `Theme ${i.path.join(".")}: ${i.message}`);
    const labels = LabelsSchema.safeParse(group(req.body, "labels"));
    if (!labels.success) for (const i of labels.error.issues) problem(undefined, `Text ${i.path.join(".")}: ${i.message}`);
    // A form without the fields (an older page) keeps the project's languages.
    const langs = parseLanguages(req.body.language === undefined ? p.language : str(req.body.language),
      req.body.languages === undefined ? p.languages : str(req.body.languages).split(/[\s,;]+/));
    problem("cla-other-languages", ...langs.errors);
    if (langs.languages.some((l) => !p.languages.includes(l))) {
      const refused = R(res).limits.refuse("languages");
      if (refused) problem("cla-other-languages", `Languages: ${refused}`);
    }
    const labelTranslations = labelOverrides(group(req.body, "labelsFor"), langs.languages, p.labelTranslations);
    if (!labelTranslations.ok) problem(undefined, ...labelTranslations.errors);
    const css = validateCustomCss(str(req.body.customCss));
    if (!css.ok) problem("custom-css", ...css.errors.map((e) => `Custom CSS: ${e}`));
    else if (css.css !== p.customCss && css.css.trim()) {
      // CSS already saved can stay (and be removed); new CSS needs a plan that has it.
      const refused = R(res).limits.refuse("customCss");
      if (refused) problem("custom-css", `Custom CSS: ${refused}`);
    }

    const values: pages.SettingsValues = {
      name: str(req.body.name), slug: str(req.body.slug), requireIdentity: req.body.requireIdentity === "1",
      allowedOrigins: str(req.body.allowedOrigins),
      theme: theme.success ? theme.data : p.theme, labels: labels.success ? labels.data : p.labels,
      customCss: str(req.body.customCss), publicPage: req.body.publicPage === "1", webhooks: str(req.body.webhooks),
      language: req.body.language === undefined ? p.language : str(req.body.language),
      languages: req.body.languages === undefined ? p.languages.join(", ") : str(req.body.languages),
      labelTranslations: labelTranslations.ok ? labelTranslations.value : p.labelTranslations,
    };
    if (errors.length || !name.success || !slug.success || !theme.success || !labels.success || !css.ok) {
      return render(req, res, `${p.name} settings`, pages.settingsPage({ project: p, values, errors, csrf: auth.csrfToken(req, res), publicBase: publicBase(res) }), { status: 400, scripts: [assetUrl("/widget.js")] });
    }
    R(res).projects.update(p.id, {
      name: name.data, slug: slug.data, requireIdentity: values.requireIdentity, allowedOrigins: origins,
      theme: theme.data, labels: relabel(labels.data, p.language, langs.language), customCss: css.css, publicPage: values.publicPage, webhooks,
      language: langs.language, languages: langs.languages, labelTranslations: labelTranslations.ok ? labelTranslations.value : p.labelTranslations,
    });
    if (langs.language !== p.language || langs.languages.join() !== p.languages.join()) {
      audit(req, res, "project.languages_changed", { project: p.id, language: langs.language, languages: langs.languages });
    }
    if (values.publicPage !== p.publicPage) audit(req, res, values.publicPage ? "project.public_page_on" : "project.public_page_off", { project: p.id, slug: slug.data });
    if (webhooks.join("\n") !== p.webhooks.join("\n")) audit(req, res, "project.webhooks_changed", { project: p.id, count: webhooks.length });
    res.redirect(303, tp(`/projects/${p.id}/settings?ok=saved`));
  });

  /** Signs JSON notifications; receivers must switch to the new one. */
  r.post("/projects/:id/rotate-webhook-secret", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    R(res).projects.rotateWebhookSecret(p.id);
    audit(req, res, "project.webhook_secret_rotated", { project: p.id, slug: p.slug });
    res.redirect(303, tp(`/projects/${p.id}/settings?ok=webhook-secret-rotated#notifications`));
  });

  /** A sample message to the saved webhooks; the result shows on the settings page. */
  r.post("/projects/:id/webhooks/test", async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    if (p.webhooks.length === 0) return res.redirect(303, tp(`/projects/${p.id}/settings?ok=webhook-none#notifications`));
    const status = await d.notifier.sendTest(R(res).tenant, p);
    res.redirect(303, tp(`/projects/${p.id}/settings?ok=${status.results.every((x) => x.ok) ? "webhook-test-ok" : "webhook-test-failed"}#notifications`));
  });

  r.post("/projects/:id/rotate-secret", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    R(res).projects.rotateIdentitySecret(p.id);
    audit(req, res, "project.secret_rotated", { project: p.id, slug: p.slug });
    res.redirect(303, tp(`/projects/${p.id}/settings?ok=secret-rotated`));
  });

  r.post("/projects/:id/rotate-key", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    R(res).projects.rotatePublicKey(p.id);
    audit(req, res, "project.key_rotated", { project: p.id, slug: p.slug });
    res.redirect(303, tp(`/projects/${p.id}/settings?ok=key-rotated`));
  });

  r.post("/projects/:id/delete", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    if (str(req.body.confirm) !== p.slug) {
      return res.status(400).type("text/plain").send("Type the project slug to confirm deletion.");
    }
    R(res).projects.delete(p.id);
    audit(req, res, "project.deleted", { project: p.id, slug: p.slug });
    res.redirect(303, tp("/projects?ok=deleted"));
  });

  r.get("/projects/:id/embed", (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    render(req, res, `${p.name} embed`, pages.embedPage({ project: p, publicUrl: d.publicUrl, guides: d.dashboard?.widgetGuides }));
  });

  /* ---------------------------------------------------- collections -- */

  const loadCollection = (req: Request, res: Response): Collection | undefined => {
    const id = intParam(req, "id");
    const c = id === null ? undefined : R(res).collections.byId(id);
    if (!c) notFound(req, res);
    return c;
  };
  const collectionValues = (c: Collection): collectionViews.CollectionValues => ({
    name: c.name, slug: c.slug, projectIds: c.projectIds, styleProjectId: c.styleProjectId,
    allowedOrigins: c.allowedOrigins.join("\n"), requireIdentity: c.requireIdentity, publicPage: c.publicPage,
  });
  const collectionPage = (req: Request, res: Response, c: Collection, values: collectionViews.CollectionValues, errors?: FormError[]) =>
    render(req, res, c.name, collectionViews.collectionPage({
      collection: c, projects: R(res).projects.list(), values, errors, csrf: auth.csrfToken(req, res),
      publicUrl: d.publicUrl, publicBase: publicBase(res), guides: d.dashboard?.widgetGuides,
    }), { status: errors?.length ? 400 : 200 });

  r.get("/collections", (req, res) => {
    render(req, res, "Collections", collectionViews.collectionsPage({ collections: R(res).collections.list(), projects: R(res).projects.list(), csrf: auth.csrfToken(req, res) }));
  });

  r.post("/collections", (req, res) => {
    const errors: string[] = [];
    const name = NameSchema.safeParse(req.body.name);
    const slug = SlugSchema.safeParse(req.body.slug);
    if (!name.success) errors.push(name.error.issues[0]!.message);
    if (!slug.success) errors.push(slug.error.issues[0]!.message);
    else if (R(res).collections.slugTaken(slug.data)) errors.push("That slug is already used by a project or another collection.");
    const refused = R(res).limits.refuse("collection.create");
    if (refused) errors.push(refused);
    if (errors.length || !name.success || !slug.success) {
      return render(req, res, "Collections", collectionViews.collectionsPage({
        collections: R(res).collections.list(), projects: R(res).projects.list(), csrf: auth.csrfToken(req, res), errors,
        values: { name: str(req.body.name), slug: str(req.body.slug) },
      }), { status: 400 });
    }
    const id = R(res).collections.create(name.data, slug.data);
    audit(req, res, "collection.created", { collection: id, slug: slug.data });
    res.redirect(303, tp(`/collections/${id}?ok=created`));
  });

  r.get("/collections/:id", (req, res) => {
    const c = loadCollection(req, res);
    if (c) collectionPage(req, res, c, collectionValues(c));
  });

  r.post("/collections/:id", (req, res) => {
    const c = loadCollection(req, res);
    if (!c) return;
    const errors: FormError[] = [];
    const problem = (field: string, ...messages: string[]) => errors.push(...messages.map((message) => ({ message, field })));
    const name = NameSchema.safeParse(req.body.name);
    const slug = SlugSchema.safeParse(req.body.slug);
    if (!name.success) problem("collection-name", name.error.issues[0]!.message);
    if (!slug.success) problem("collection-slug", slug.error.issues[0]!.message);
    else if (R(res).collections.slugTaken(slug.data, c.id)) problem("collection-slug", "That slug is already used by a project or another collection.");
    const { origins, errors: originErrors } = parseOrigins(str(req.body.allowedOrigins).split(/[\n,]/).map((s) => s.trim()).filter(Boolean));
    problem("allowed-origins", ...originErrors);
    // Only this tenant's projects: the repository ignores any other id too.
    const own = new Set(R(res).projects.list().map((p) => p.id));
    const projectIds = [...new Set(([] as unknown[]).concat(req.body.projects ?? []).map((v) => Number(v)))].filter((id) => own.has(id));
    const style = Number(str(req.body.styleProjectId));
    const values: collectionViews.CollectionValues = {
      name: str(req.body.name), slug: str(req.body.slug), projectIds, styleProjectId: own.has(style) ? style : null,
      allowedOrigins: str(req.body.allowedOrigins), requireIdentity: req.body.requireIdentity === "1", publicPage: req.body.publicPage === "1",
    };
    if (errors.length || !name.success || !slug.success) return collectionPage(req, res, c, values, errors);
    R(res).collections.update(c.id, {
      name: name.data, slug: slug.data, requireIdentity: values.requireIdentity, allowedOrigins: origins,
      styleProjectId: values.styleProjectId, publicPage: values.publicPage, projectIds,
    });
    if (values.publicPage !== c.publicPage) audit(req, res, values.publicPage ? "collection.public_page_on" : "collection.public_page_off", { collection: c.id, slug: slug.data });
    if ([...projectIds].sort().join(",") !== [...c.projectIds].sort().join(",")) audit(req, res, "collection.projects_changed", { collection: c.id, projects: projectIds });
    res.redirect(303, tp(`/collections/${c.id}?ok=saved`));
  });

  r.post("/collections/:id/rotate-secret", (req, res) => {
    const c = loadCollection(req, res);
    if (!c) return;
    R(res).collections.rotateIdentitySecret(c.id);
    audit(req, res, "collection.secret_rotated", { collection: c.id, slug: c.slug });
    res.redirect(303, tp(`/collections/${c.id}?ok=secret-rotated`));
  });

  r.post("/collections/:id/rotate-key", (req, res) => {
    const c = loadCollection(req, res);
    if (!c) return;
    R(res).collections.rotatePublicKey(c.id);
    audit(req, res, "collection.key_rotated", { collection: c.id, slug: c.slug });
    res.redirect(303, tp(`/collections/${c.id}?ok=key-rotated`));
  });

  r.post("/collections/:id/delete", (req, res) => {
    const c = loadCollection(req, res);
    if (!c) return;
    if (str(req.body.confirm) !== c.slug) return res.status(400).type("text/plain").send("Type the collection slug to confirm deletion.");
    R(res).collections.delete(c.id);
    audit(req, res, "collection.deleted", { collection: c.id, slug: c.slug });
    res.redirect(303, tp("/collections?ok=deleted"));
  });

  /* ------------------------------------------- dashboard JSON helpers -- */

  r.post("/api/markdown-preview", (req, res) => {
    const source = str(req.body?.source);
    if (source.length > 50_000) return void res.status(413).json({ error: "too_large" });
    res.json({ html: renderMarkdown(source) });
  });

  r.post("/api/css-check", (req, res) => {
    const result = validateCustomCss(str(req.body?.css));
    res.json(result.ok ? { ok: true } : result);
  });

  /** Feed for the settings-page preview. Session-authenticated; never records views. */
  r.get("/api/preview/:id/feed", (req, res) => {
    const id = intParam(req, "id");
    const p = id === null ? undefined : R(res).projects.byId(id);
    if (!p) return void res.status(404).json({ error: "unknown_project" });
    // ?locale=es previews one of the project's languages.
    const { locale, requested } = feedLocales(p, { locale: str(req.query.locale) || undefined }, {});
    res.json(feedPayload(p, d.feed.translate(d.feed.feed(p.id, null, 20, "all"), requested, withButton), d.widgetPlan(p.tenantId), locale));
  });

  /* --------------------------------------------------------- admins -- */

  /** What the Admins page says about how people get in. */
  const signInSummary = (res: Response): pages.SignInSummary => {
    const m = method(res);
    if (m.kind === "server") return { kind: "server", label: m.oidc.displayName, role: m.oidc.adminRole, clientId: m.oidc.clientId };
    if (m.kind === "tenant") return { kind: "tenant", label: m.settings.label, domains: m.settings.domains, claim: m.settings.claim };
    return { kind: "password" };
  };
  const adminsPage = (req: Request, res: Response, o: { errors?: string[]; newLink?: pages.NewLink; added?: { email: string; emailed?: boolean; emailError?: string }; status?: number } = {}) => {
    render(req, res, "Admins", pages.adminsPage({
      admins: R(res).admins.list(), links: R(res).links.live(), me: me(res), csrf: auth.csrfToken(req, res),
      passwordLogin: passwordLogin(res), signIn: signInSummary(res), email: d.outbox.enabled,
      errors: o.errors, newLink: o.newLink, added: o.added,
    }), { status: o.status });
  };
  /** Emails a new link when asked to; otherwise (or if that fails) it's shown once to copy. */
  const deliverLink = async (req: Request, res: Response, to: string, purpose: LinkPurpose, token: string): Promise<pages.NewLink> => {
    const url = linkUrl(token);
    if (req.body.send_email !== "1" || !d.outbox.enabled) return { email: to, purpose, url };
    const sender: Sender = { admin: me(res).email };
    const sent = await d.outbox.send(R(res).tenant.id, linkEmail({ to, tenant: R(res).tenant.name, purpose, url, sender }));
    return sent.ok ? { email: to, purpose, emailed: true } : { email: to, purpose, url, emailError: sent.error };
  };

  /** Another admin of this tenant, by the :aid param; never yourself. */
  const otherAdmin = (req: Request, res: Response): Admin | undefined => {
    const aid = intParam(req, "aid");
    const a = aid === null ? undefined : R(res).admins.byId(aid);
    return a && a.id !== me(res).id ? a : undefined;
  };

  r.get("/admins", (req, res) => adminsPage(req, res));

  r.get("/audit", (req, res) => {
    const refused = R(res).limits.refuse("audit.view");
    if (refused) return render(req, res, "Audit log", pages.refusedPage("Audit log", refused), { status: 403 });
    render(req, res, "Audit log", pages.auditPage({ events: R(res).audit.list(200) }));
  });

  // Adding an admin creates an invite link: they choose their own password.
  // With the tenant's own provider, they sign in there with that email instead.
  r.post("/admins", requireRecentSignIn("admins"), async (req, res) => {
    const kind = method(res).kind;
    if (!passwordLogin(res) && kind !== "tenant") return notFound(req, res);
    const errors: string[] = [];
    const email = EmailSchema.safeParse(req.body.email);
    const name = plainText(str(req.body.name)).slice(0, 100);
    if (!email.success) errors.push("Enter a valid email.");
    else if (R(res).admins.byEmail(email.data)) errors.push("An admin with that email already exists.");
    else {
      const refused = R(res).limits.refuse("admin.add");
      if (refused) errors.push(refused);
    }
    if (errors.length || !email.success) return adminsPage(req, res, { errors, status: 400 });
    const id = R(res).admins.createInvited(email.data, name);
    const m = method(res);
    if (m.kind === "tenant") {
      let added: { email: string; emailed?: boolean; emailError?: string } = { email: email.data };
      if (req.body.send_email === "1" && d.outbox.enabled) {
        // The provider's kind, not the admin-chosen button label: the email's text stays fixed.
        const sent = await d.outbox.send(R(res).tenant.id, addedEmail({
          to: email.data, tenant: R(res).tenant.name, provider: PRESET_LABELS[m.settings.preset], url: `${d.publicUrl}${tp("/login")}`, sender: { admin: me(res).email },
        }));
        added = sent.ok ? { ...added, emailed: true } : { ...added, emailError: sent.error };
      }
      audit(req, res, "user.invited", { user: id, email: email.data, ...(added.emailed ? { emailed: true } : {}) });
      return adminsPage(req, res, { added, status: 201 });
    }
    const token = R(res).links.create(id, "invite", me(res).id);
    const link = await deliverLink(req, res, email.data, "invite", token);
    audit(req, res, "user.invited", { user: id, email: email.data, ...(link.emailed ? { emailed: true } : {}) });
    // Shown once, in this response only: never in a URL or a redirect.
    adminsPage(req, res, { newLink: link, status: 201 });
  });

  // A new invite (if they never set a password) or a password reset link.
  r.post("/admins/:aid/link", requireRecentSignIn("admins"), async (req, res) => {
    if (!passwordLogin(res)) return notFound(req, res);
    const a = otherAdmin(req, res);
    if (!a || a.disabled_at !== null) return notFound(req, res);
    const purpose: LinkPurpose = a.password_hash ? "reset" : "invite";
    const token = R(res).links.create(a.id, purpose, me(res).id);
    const link = await deliverLink(req, res, a.email, purpose, token);
    audit(req, res, "user.link_created", { user: a.id, email: a.email, purpose, ...(link.emailed ? { emailed: true } : {}) });
    adminsPage(req, res, { newLink: link, status: 201 });
  });

  r.post("/admins/:aid/disable", requireRecentSignIn("admins"), (req, res) => {
    const a = otherAdmin(req, res);
    if (!a) return notFound(req, res);
    if (a.disabled_at === null) {
      // Never leave a tenant with nobody who can sign in.
      if (R(res).admins.activeCount() <= 1) return adminsPage(req, res, { errors: ["The last active admin can't be disabled."], status: 409 });
      R(res).admins.setDisabled(a.id, true);
      d.sessions.destroyAllFor(a.id);
      const revoked = d.apiTokens.revokeAllFor(a.id);
      R(res).links.revokeFor(a.id);
      audit(req, res, "user.disabled", { user: a.id, email: a.email, ...(revoked ? { tokens_revoked: revoked } : {}) });
    }
    res.redirect(303, tp("/admins?ok=admin-disabled"));
  });

  r.post("/admins/:aid/enable", requireRecentSignIn("admins"), (req, res) => {
    const a = otherAdmin(req, res);
    if (!a) return notFound(req, res);
    if (a.disabled_at !== null) {
      R(res).admins.setDisabled(a.id, false);
      audit(req, res, "user.enabled", { user: a.id, email: a.email });
    }
    res.redirect(303, tp("/admins?ok=admin-enabled"));
  });

  r.post("/admins/:aid/delete", requireRecentSignIn("admins"), (req, res) => {
    const a = otherAdmin(req, res);
    if (a) {
      if (a.disabled_at === null && R(res).admins.activeCount() <= 1) {
        return adminsPage(req, res, { errors: ["The last active admin can't be removed."], status: 409 });
      }
      R(res).admins.delete(a.id); // sessions, tokens and links cascade
      audit(req, res, "user.removed", { user: a.id, email: a.email });
    }
    res.redirect(303, tp("/admins?ok=deleted"));
  });

  const mcpOptions = (res: Response, admin: Admin, extra: Partial<pages.McpAccountOptions> = {}): pages.McpAccountOptions => ({
    url: `${d.publicUrl}${tp("/mcp")}`, apiTokens: d.mcp.apiTokens, oauth: d.mcp.oauth && method(res).kind === "server" ? providerLabel(res) ?? null : d.signIn.mcpProvider(R(res).tenant)?.settings.label ?? null, tokens: d.apiTokens.listFor(admin.id),
    projects: R(res).projects.list(), ...extra,
  });
  const accountPage = (req: Request, res: Response, o: { errors?: string[]; mcp?: Partial<pages.McpAccountOptions>; status?: number } = {}) =>
    render(req, res, "Account", pages.accountPage({
      me: me(res), csrf: auth.csrfToken(req, res), passwordLogin: passwordLogin(res), providerLabel: providerLabel(res), errors: o.errors, mcp: mcpOptions(res, me(res), o.mcp),
      passwordChanged: req.query.ok === "password",
    }), { status: o.status });

  r.get("/account", (req, res) => accountPage(req, res));

  r.post("/account/tokens", requireRecentSignIn("account"), (req, res) => {
    if (!d.mcp.apiTokens) return notFound(req, res);
    const admin = me(res);
    const errors: string[] = [];
    const name = plainText(str(req.body.name));
    if (!name) errors.push("Give the token a name.");
    if (name.length > 60) errors.push("The name must be 60 characters or fewer.");
    const asked = str(req.body.scope);
    const scope: TokenScope = asked === "read" || asked === "draft" ? asked : "write";
    const days = Number(str(req.body.days));
    if (!(TOKEN_LIFETIMES_DAYS as readonly number[]).includes(days)) errors.push("Choose when the token expires.");
    // Only this tenant's projects. Contradicting choices are refused rather than guessed: guessing wrong would reach too much.
    const own = new Set(R(res).projects.list().map((p) => p.id));
    const ticked = [...new Set(([] as unknown[]).concat(req.body.projects ?? []).map((v) => Number(v)))].filter((id) => own.has(id));
    const reach = str(req.body.project_access) || "all";
    if (reach !== "all" && reach !== "some") errors.push("Choose which projects the token can use.");
    if (reach === "some" && !ticked.length) errors.push("Tick at least one project, or choose all projects.");
    if (reach === "all" && ticked.length) errors.push("You ticked projects but chose all projects. Choose one or the other.");
    const projectIds = reach === "all" ? null : ticked;
    if (d.apiTokens.countFor(admin.id) >= MAX_TOKENS_PER_ADMIN) errors.push(`You can have at most ${MAX_TOKENS_PER_ADMIN} tokens. Revoke one first.`);
    if (errors.length) return accountPage(req, res, { mcp: { tokenErrors: errors, tokenValues: { name, scope, days, projectIds: reach === "all" && !ticked.length ? null : ticked } }, status: 400 });
    const { id, token } = d.apiTokens.create(admin.id, name, scope, days, { projectIds });
    audit(req, res, "token.created", { token: id, name, scope, days, ...(projectIds ? { projects: projectIds } : {}) });
    // Shown once, in this response only: never in a URL or a redirect.
    accountPage(req, res, { mcp: { newToken: { name, token, scope, projectIds } }, status: 201 });
  });

  r.post("/account/tokens/:tid/delete", requireRecentSignIn("account"), (req, res) => {
    const tid = intParam(req, "tid");
    if (tid !== null && d.apiTokens.revoke(me(res).id, tid)) audit(req, res, "token.revoked", { token: tid });
    res.redirect(303, tp("/account?ok=token-revoked#mcp"));
  });

  r.post("/account/tokens/revoke-all", requireRecentSignIn("account"), (req, res) => {
    const revoked = d.apiTokens.revokeAllFor(me(res).id);
    if (revoked) audit(req, res, "token.revoked_all", { tokens_revoked: revoked });
    res.redirect(303, tp("/account?ok=tokens-revoked"));
  });

  r.post("/account/password", async (req, res) => {
    const admin = me(res);
    if (!passwordLogin(res) || !admin.password_hash) return notFound(req, res);
    const errors: string[] = [];
    if (!(await verifyPassword(str(req.body.current), admin.password_hash))) errors.push("Current password is incorrect.");
    const password = str(req.body.password);
    if (password.length < MIN_PASSWORD_LENGTH) errors.push(`New password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    if (errors.length) {
      return accountPage(req, res, { errors, status: 400 });
    }
    R(res).admins.setPassword(admin.id, await hashPassword(password));
    // Every session ends, this one too: if someone copied its cookie, it stops
    // working. This browser gets a new one, which also counts as a recent
    // sign-in, so it can revoke API tokens straight away.
    const idToken = (res.locals.session as Session).id_token ?? undefined;
    d.sessions.destroyAllFor(admin.id);
    auth.startSession(res, admin.id, idToken);
    audit(req, res, "user.password_changed");
    res.redirect(303, tp("/account?ok=password"));
  });

  /* ------------------------------------------------ sign-in settings -- */

  const redirectUri = (res: Response) => oidcRedirectUri(d.publicUrl, d.prefix(R(res).tenant));
  const signInPage = (req: Request, res: Response, o: { errors?: string[]; values?: pages.SignInFormValues; status?: number; mcpText?: string; mcpErrors?: string[] } = {}) => {
    const m = method(res);
    const t = R(res).tenant;
    render(req, res, "Sign-in", pages.signInPage({
      csrf: auth.csrfToken(req, res), current: signInSummary(res), currentIssuer: m.kind === "tenant" ? m.settings.issuer : m.kind === "server" ? m.oidc.issuerUrl : undefined,
      currentSettings: m.kind === "tenant" ? m.settings : undefined, problem: m.kind === "tenant" ? m.problem : undefined,
      pending: d.signIn.pending(R(res).tenant), redirectUri: redirectUri(res), available: d.signIn.tenantProvidersAvailable,
      me: me(res), errors: o.errors, values: o.values,
      mcp: m.kind === "tenant" ? {
        clients: d.signIn.mcpClients(t), url: `${d.publicUrl}${d.prefix(t)}/mcp`, supported: MCP_PRESETS.has(m.settings.preset),
        text: o.mcpText, errors: o.mcpErrors,
      } : undefined,
    }), { status: o.status });
  };

  r.get("/settings/sign-in", (req, res) => signInPage(req, res));

  // New provider settings are saved as pending: nothing changes until they've been tested and activated.
  r.post("/settings/sign-in", requireRecentSignIn("signin"), (req, res) => {
    // One string per field (a repeated field would arrive as an array).
    const values: pages.SignInFormValues = Object.fromEntries(
      ["preset", "issuer", "entra_tenant", "client_id", "client_secret", "label", "domains", "claim_path", "claim_value", "claim_required", "hosted_domain"].map((k) => [k, str(req.body[k])]),
    );
    if (!d.signIn.tenantProvidersAvailable) return signInPage(req, res, { errors: ["This server has no ENCRYPTION_KEY, so it can't store a client secret. Ask the server operator."], status: 409 });
    const refused = R(res).limits.refuse("signIn.provider");
    if (refused) return signInPage(req, res, { errors: [refused], values, status: 403 });
    const parsed = parseSettingsForm(values, d.allowPrivateIssuers);
    if (!parsed.ok) return signInPage(req, res, { errors: parsed.errors, values, status: 400 });
    d.signIn.savePending(R(res).tenant, parsed.settings, parsed.secret, me(res));
    audit(req, res, "signin.saved", { issuer: parsed.settings.issuer, client: parsed.settings.clientId, ...(parsed.secret ? { secret: "replaced" } : {}) });
    res.redirect(303, tp("/settings/sign-in?ok=signin-saved"));
  });

  // Which clients at the tenant's provider may sign admins in on /mcp.
  r.post("/settings/sign-in/mcp", requireRecentSignIn("signin"), (req, res) => {
    const m = method(res);
    if (m.kind !== "tenant" || !MCP_PRESETS.has(m.settings.preset)) return signInPage(req, res, { status: 409 });
    const text = str(req.body.clients).slice(0, 4000);
    const parsed = parseMcpClients(text);
    if (!parsed.ok) return signInPage(req, res, { mcpText: text, mcpErrors: [parsed.error], status: 400 });
    // Its tokens reach this server at every dashboard sign-in, and it may serve other sites too.
    if (parsed.clients.includes(m.settings.clientId)) {
      return signInPage(req, res, { mcpText: text, mcpErrors: ["Use a client of its own for AI assistants, not the one people sign in to the dashboard with."], status: 400 });
    }
    const before = d.signIn.mcpClients(R(res).tenant);
    d.signIn.setMcpClients(R(res).tenant, parsed.clients);
    audit(req, res, "signin.mcp_clients", { from: before, to: parsed.clients });
    res.redirect(303, tp("/settings/sign-in?ok=signin-mcp#mcp"));
  });

  r.post("/settings/sign-in/discard", requireRecentSignIn("signin"), (req, res) => {
    if (d.signIn.pending(R(res).tenant)) {
      d.signIn.discardPending(R(res).tenant);
      audit(req, res, "signin.discarded");
    }
    res.redirect(303, tp("/settings/sign-in?ok=signin-discarded"));
  });

  // Where a test sign-in ends up (see testResults above).
  r.get("/settings/sign-in/tested", (req, res) => {
    const key = str(req.query.r);
    const t = testResults.get(key);
    testResults.delete(key);
    if (!t || t.exp < Date.now() || t.tenant !== R(res).tenant.id || t.admin !== me(res).id) {
      return signInPage(req, res, { errors: ["That test result has expired. Test sign-in again."], status: 400 });
    }
    if (!t.result.ok) {
      audit(req, res, "signin.test_failed", { error: t.result.error.slice(0, 300) });
      return signInPage(req, res, { errors: [`Test sign-in failed: ${t.result.error}`], status: 400 });
    }
    if (!d.signIn.markTested(R(res).tenant, t.fingerprint, me(res), t.result.subject)) {
      return signInPage(req, res, { errors: ["The new settings changed during the test. Test them again."], status: 409 });
    }
    audit(req, res, "signin.tested", { as: t.result.email });
    res.redirect(303, tp("/settings/sign-in?ok=signin-tested"));
  });

  // Switches the tenant to its tested provider. Everyone, including you, signs in again.
  r.post("/settings/sign-in/activate", requireRecentSignIn("signin"), (req, res) => {
    const from = method(res).kind;
    const result = d.signIn.activate(R(res).tenant);
    if (!result.ok) return signInPage(req, res, { errors: [result.error], status: 409 });
    audit(req, res, "signin.changed", { from, to: "oidc", issuer: result.settings.issuer, client: result.settings.clientId });
    auth.endSession(req, res);
    res.redirect(303, tp("/login?switched=1"));
  });

  // Back to email and password: you set yours now; the others get invite links on the Admins page.
  r.post("/settings/sign-in/password", requireRecentSignIn("signin"), async (req, res) => {
    const from = method(res).kind;
    if (from === "password") return res.redirect(303, tp("/settings/sign-in"));
    const password = str(req.body.password);
    if (password.length < MIN_PASSWORD_LENGTH || password.length > 1024) {
      return signInPage(req, res, { errors: [`Choose a password of at least ${MIN_PASSWORD_LENGTH} characters for yourself.`], status: 400 });
    }
    d.signIn.usePasswords(R(res).tenant, me(res), await hashPassword(password));
    audit(req, res, "signin.changed", { from, to: "password" });
    auth.endSession(req, res);
    auth.startSession(res, me(res).id);
    res.redirect(303, tp("/admins?ok=signin-passwords"));
  });

  /* ----------------------------------------------- extensions' pages -- */

  if (d.dashboard?.routes) {
    const helpers: DashboardHelpers = {
      repos: R, admin: me,
      render: (req, res, title, body, opts) => render(req, res, title, body, opts),
      csrf: (req, res) => auth.csrfToken(req, res),
      audit: (req, res, action, detail) => audit(req, res, action, detail),
      requireRecentSignIn: (key) => {
        if (!Object.hasOwn(NEXT, key)) throw new Error(`requireRecentSignIn: "${key}" isn't in dashboard.reauth`);
        return requireRecentSignIn(key);
      },
    };
    d.dashboard.routes(r, helpers);
  }

  r.use(notFound);
  return r;
}
