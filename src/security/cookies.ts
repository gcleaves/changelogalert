import type { Request, Response } from "express";

export function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k && !(k in out)) {
      try { out[k] = decodeURIComponent(v); } catch { /* ignore malformed */ }
    }
  }
  return out;
}

export interface CookieNames { session: string; csrf: string; oidc: string }

/**
 * Cookie names for one tenant. All tenants share one origin, and `__Host-`
 * cookies must be Path=/ (browsers enforce it), so every tenant's cookies reach
 * every URL. Separate names let someone be signed in to two tenants at once;
 * the server still checks that a session belongs to the URL's tenant. The
 * numeric id keeps the names stable if a tenant's slug is renamed.
 */
export function cookieNames(secure: boolean, tenantId: number): CookieNames {
  const p = secure ? "__Host-cla_" : "cla_";
  return { session: `${p}sid_${tenantId}`, csrf: `${p}csrf_${tenantId}`, oidc: `${p}oidc_${tenantId}` };
}

/**
 * The workspace this browser last signed in to (its tenant id), so /login can
 * offer "Continue to …". Not a credential: it only picks which sign-in page to
 * link to. Kept after sign-out, which is when it's useful.
 */
export const lastWorkspaceCookie = (secure: boolean) => (secure ? "__Host-cla_ws" : "cla_ws");
/** 400 days: the longest browsers keep a cookie. */
export const LAST_WORKSPACE_MAX_AGE = 400 * 24 * 60 * 60;

export function setCookie(res: Response, name: string, value: string, secure: boolean, maxAgeSec?: number, sameSite: "Strict" | "Lax" = "Strict"): void {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", `SameSite=${sameSite}`];
  if (secure) parts.push("Secure");
  if (maxAgeSec !== undefined) parts.push(`Max-Age=${maxAgeSec}`);
  res.append("Set-Cookie", parts.join("; "));
}

export function clearCookie(res: Response, name: string, secure: boolean): void {
  setCookie(res, name, "", secure, 0);
}
