import type { NextFunction, Request, Response } from "express";
import type { Admin, Session, SessionRepo } from "../repo/admins.js";
import type { TenantRepos } from "../repo/index.js";
import { tp } from "../views/paths.js";
import { clearCookie, cookieNames, LAST_WORKSPACE_MAX_AGE, lastWorkspaceCookie, parseCookies, setCookie, type CookieNames } from "./cookies.js";
import { randomToken, safeEqual } from "./tokens.js";

/** Sensitive actions need a sign-in within this window; otherwise the person signs in again. */
export const RECENT_SIGN_IN_MS = 15 * 60_000;

export interface AuthLocals { admin?: Admin; session?: Session }

interface Deps {
  sessions: SessionRepo;
  secure: boolean;
  selfOrigin: string;
  /** Remember the tenant at each sign-in, for the workspace finder at /login (several tenants only). */
  rememberWorkspace?: boolean;
}

/**
 * Dashboard sessions and CSRF. Every function works on the tenant of the
 * current request (res.locals.repos, set by the tenant router): cookie names,
 * session lookups and admin lookups are all for that tenant only.
 */
export function createAuth({ sessions, secure, selfOrigin, rememberWorkspace = false }: Deps) {
  const repos = (res: Response) => res.locals.repos as TenantRepos;
  const names = (res: Response): CookieNames => cookieNames(secure, repos(res).tenant.id);

  /** Attaches res.locals.admin / res.locals.session when a valid session cookie for this tenant is present. */
  function loadSession(req: Request, res: Response, next: NextFunction) {
    const { tenant, admins } = repos(res);
    const cookie = names(res).session;
    const raw = parseCookies(req)[cookie];
    if (raw && /^[A-Za-z0-9_-]{20,100}$/.test(raw)) {
      const session = sessions.resolve(raw, tenant.id);
      const admin = session && admins.byId(session.admin_id);
      if (session && admin && admin.disabled_at === null) {
        res.locals.session = session;
        res.locals.admin = admin;
      } else {
        clearCookie(res, cookie, secure);
      }
    }
    next();
  }

  function requireAdmin(req: Request, res: Response, next: NextFunction) {
    if (res.locals.admin) return next();
    if (req.method === "GET" && req.accepts(["html", "json"]) === "html") return res.redirect(303, tp("/login"));
    res.status(401).json({ error: "unauthenticated" });
  }

  /** Token for forms rendered before login (login, setup): double-submit cookie. */
  function preSessionCsrf(req: Request, res: Response): string {
    // A page may ask for the token several times (form field, <meta>); issue
    // at most one per response, or the cookie ends up holding a different
    // token from the one the form submits.
    if (typeof res.locals.preSessionCsrf === "string") return res.locals.preSessionCsrf;
    const cookie = names(res).csrf;
    let token = parseCookies(req)[cookie];
    if (!token || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) {
      token = randomToken(32);
      setCookie(res, cookie, token, secure, 60 * 60 * 2);
    }
    res.locals.preSessionCsrf = token;
    return token;
  }

  function csrfToken(req: Request, res: Response): string {
    const s = res.locals.session as Session | undefined;
    return s ? s.csrf_token : preSessionCsrf(req, res);
  }

  /**
   * CSRF defence for every state-changing request, in layers:
   *  - SameSite=Strict cookies (set in cookies.ts)
   *  - Fetch metadata / Origin must be this site
   *  - a synchronizer token (session-bound, or double-submit before login)
   *
   * All tenants share this origin, so the first two layers can't tell tenants
   * apart. The token can: it belongs to a session of this tenant (or to this
   * tenant's pre-login cookie), so a page of one tenant can't forge a request
   * for another.
   */
  function csrfProtect(req: Request, res: Response, next: NextFunction) {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    const fetchSite = req.get("Sec-Fetch-Site");
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return forbid(res);
    const origin = req.get("Origin");
    if (origin && origin !== selfOrigin) return forbid(res);
    if (!origin) {
      const referer = req.get("Referer");
      if (referer) {
        try { if (new URL(referer).origin !== selfOrigin) return forbid(res); } catch { return forbid(res); }
      }
    }
    const sent = (typeof req.body?._csrf === "string" ? req.body._csrf : undefined) ?? req.get("X-CSRF-Token") ?? "";
    const session = res.locals.session as Session | undefined;
    const expected = session ? session.csrf_token : parseCookies(req)[names(res).csrf] ?? "";
    if (!expected || !sent || !safeEqual(sent, expected)) return forbid(res);
    next();
  }

  function forbid(res: Response) {
    res.status(403).type("text/plain").send("Forbidden: invalid or missing CSRF token. Reload the page and try again.");
  }

  /**
   * Whether the session's sign-in is recent enough for sensitive actions
   * (managing admins and API tokens). Sessions are created at sign-in, so
   * their age is the time since the person last proved who they are.
   */
  function recentlySignedIn(res: Response, now = Date.now()): boolean {
    const s = res.locals.session as Session | undefined;
    return !!s && now - s.created_at < RECENT_SIGN_IN_MS;
  }

  function startSession(res: Response, adminId: number, idToken?: string): void {
    const n = names(res);
    const { id } = sessions.create(repos(res).tenant.id, adminId, idToken);
    setCookie(res, n.session, id, secure);
    clearCookie(res, n.csrf, secure);
    // Lax: the finder link arrives as a top-level navigation, often from an email.
    if (rememberWorkspace) setCookie(res, lastWorkspaceCookie(secure), String(repos(res).tenant.id), secure, LAST_WORKSPACE_MAX_AGE, "Lax");
  }

  /** Ends this tenant's session; returns its ID token, if any, for single sign-out. */
  function endSession(req: Request, res: Response): string | undefined {
    const cookie = names(res).session;
    const raw = parseCookies(req)[cookie];
    const idToken = (res.locals.session as Session | undefined)?.id_token ?? undefined;
    if (raw && res.locals.session) sessions.destroy(raw);
    clearCookie(res, cookie, secure);
    return idToken;
  }

  /**
   * The OIDC round trip's state/nonce/PKCE verifier. SameSite=Lax, because
   * the callback is a top-level navigation coming back from the provider's site.
   */
  function setPendingLogin(res: Response, value: string): void {
    setCookie(res, names(res).oidc, value, secure, 10 * 60, "Lax");
  }
  function takePendingLogin(req: Request, res: Response): string | undefined {
    const cookie = names(res).oidc;
    const v = parseCookies(req)[cookie];
    if (v !== undefined) clearCookie(res, cookie, secure);
    return v;
  }

  return { loadSession, requireAdmin, csrfProtect, csrfToken, recentlySignedIn, startSession, endSession, setPendingLogin, takePendingLogin };
}

export type Auth = ReturnType<typeof createAuth>;
