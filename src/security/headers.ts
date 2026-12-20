import type { NextFunction, Request, Response } from "express";

/** Baseline headers for every response. */
export function baseHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.removeHeader("X-Powered-By");
  next();
}

/**
 * Strict CSP for the admin dashboard: no inline script or style, no framing,
 * forms may only post back to us. Any injected markup is inert.
 *
 * `formActionOrigins` adds origins a form submission may be redirected to:
 * browsers apply form-action to redirects too, so signing out (a POST that
 * redirects to Keycloak's sign-out page) needs Keycloak's origin here.
 */
export function adminCsp(formActionOrigins: string[] = []): string {
  return ADMIN_CSP.replace("form-action 'self'", ["form-action 'self'", ...formActionOrigins].join(" "));
}

export const ADMIN_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' https: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

/** `formActionOrigins` may depend on the request: each tenant can have its own sign-in provider. */
export function adminHeaders(secure: boolean, formActionOrigins: string[] | ((res: Response) => string[]) = []) {
  const fixed = typeof formActionOrigins === "function" ? null : adminCsp(formActionOrigins);
  return (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Content-Security-Policy", fixed ?? adminCsp((formActionOrigins as (res: Response) => string[])(res)));
    res.setHeader("X-Frame-Options", "DENY");
    // no-transform: proxies such as Cloudflare (email obfuscation) mustn't rewrite pages whose CSP blocks their scripts.
    res.setHeader("Cache-Control", "no-store, no-transform");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    // Dashboards and sign-in pages have nothing for search engines.
    res.setHeader("X-Robots-Tag", "noindex");
    if (secure) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    next();
  };
}

/** Public JSON API: nothing in these responses should ever render as a document. */
export function apiHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  next();
}
