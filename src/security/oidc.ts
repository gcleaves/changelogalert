import * as client from "openid-client";
import type { OidcConfig } from "../config.js";
import { claimValues } from "./tenantOidc.js";

/** What a successful sign-in at an OpenID provider tells us about the person. */
export interface OidcIdentity {
  /** "<issuer> <sub>": stable even if the person changes their email. */
  subject: string;
  email: string;
  emailVerified: boolean;
  name: string;
  /** Roles, from OIDC_ROLES_CLAIM or Keycloak's client roles (rolesFrom). */
  roles: string[];
  idToken: string | undefined;
  /** The verified ID token's claims. */
  claims: Record<string, unknown>;
  /** Claim sets to look a membership claim up in: the ID token, then the access token when it's ours. */
  claimSources: Record<string, unknown>[];
  /** For a userinfo lookup when a claim is in neither token. */
  accessToken?: string;
}

/** A sign-in that can't go ahead; `message` is safe to show to the person. */
export class OidcLoginError extends Error {
  constructor(message: string, readonly status = 403, readonly detail?: string) {
    super(message);
  }
}

/**
 * Kept in a short-lived cookie between the redirect to the provider and the
 * callback. `tenant` is the tenant the sign-in started in: a callback under
 * another tenant's path is refused.
 */
export interface PendingLogin {
  state: string; nonce: string; verifier: string; exp: number; tenant: number;
  /** A re-authentication: the provider must ask for credentials again (max_age=0). */
  fresh?: boolean;
  /** Where to go afterwards, as a key the dashboard maps to a path (never a URL). */
  next?: string;
  /** A test of the tenant's pending settings, by this admin; signs nobody in. */
  test?: number;
  /** Operator console: the tenant page to return to after signing in again. */
  back?: number;
}

/** With `fresh`, the ID token's auth_time must be at most this old. */
const FRESH_AUTH_MAX_AGE_S = 120;

export const CALLBACK_PATH = "/login/oidc/callback";

/** An error and its causes, for logs and the sign-in test: openid-client wraps the useful part. */
export function describeError(err: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = err, i = 0; e !== undefined && e !== null && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg && !parts.includes(msg)) parts.push(msg);
  }
  return parts.join(": ");
}
const PENDING_TTL_MS = 10 * 60_000;

function decodeJwtPayload(token: string | undefined): Record<string, unknown> | undefined {
  const part = token?.split(".")[1];
  if (!part) return undefined;
  try {
    const v = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return v && typeof v === "object" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Keycloak puts client roles at resource_access.<client>.roles. */
export function clientRoles(claims: Record<string, unknown> | undefined, clientId: string): string[] {
  const access = claims?.resource_access as Record<string, { roles?: unknown }> | undefined;
  const roles = access?.[clientId]?.roles;
  return Array.isArray(roles) ? roles.filter((r): r is string => typeof r === "string") : [];
}

/**
 * The roles in some claim sets: at OIDC_ROLES_CLAIM (a list of strings, or
 * one string), else Keycloak's client roles on this client.
 */
export function rolesFrom(cfg: Pick<OidcConfig, "rolesClaim" | "clientId">, sources: Record<string, unknown>[]): string[] {
  if (!cfg.rolesClaim) return [...new Set(sources.flatMap((s) => clientRoles(s, cfg.clientId)))];
  const values = claimValues(sources, cfg.rolesClaim).flatMap((v) => (Array.isArray(v) ? v : [v]));
  return [...new Set(values.filter((r): r is string => typeof r === "string"))];
}

/** Who a set of verified claims (ID token or access token) describes. */
export function identityFromClaims(issuer: string, claims: Record<string, unknown>): Pick<OidcIdentity, "subject" | "email" | "emailVerified" | "name"> {
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  const name = [claims.name, claims.preferred_username].find((v): v is string => typeof v === "string" && v.trim() !== "")?.trim() ?? "";
  return { subject: `${issuer} ${String(claims.sub)}`, email, emailVerified: claims.email_verified === true, name: name.slice(0, 120) };
}

/** A tenant's OIDC callback URL: register it at the provider. `prefix` is the tenant's path ("/acme", or "" in single-tenant mode). */
export function oidcRedirectUri(publicUrl: string, prefix: string): string {
  return `${publicUrl}${prefix}${CALLBACK_PATH}`;
}

export interface OidcOptions {
  /** fetch for every request to the provider; tenant-supplied providers use the guarded one. */
  fetch?: typeof fetch;
  /**
   * A re-authentication must come with an auth_time no older than two minutes.
   * The server's Keycloak always sends auth_time; for tenants' providers that
   * may not, it's checked only when present.
   */
  requireAuthTime?: boolean;
  /**
   * Also send prompt=login when signing in again, for providers that may not
   * send auth_time. Not for Google, which rejects prompt=login (max_age=0 makes
   * it ask again and report auth_time).
   */
  freshPrompt?: boolean;
}

export function createOidc(cfg: OidcConfig, opts: OidcOptions = {}) {
  let discovered: Promise<client.Configuration> | null = null;
  const name = cfg.displayName;
  const requireAuthTime = opts.requireAuthTime ?? true;

  /** Discovery happens on first use and is retried after a failure, so the provider being down at boot doesn't stop the server. */
  function configuration(): Promise<client.Configuration> {
    if (!discovered) {
      const server = new URL(cfg.issuerUrl);
      discovered = client
        .discovery(
          server,
          cfg.clientId,
          cfg.clientSecret || undefined,
          cfg.clientSecret ? undefined : client.None(),
          // http is only accepted for a localhost issuer (checked in config.ts).
          {
            timeout: 10,
            ...(server.protocol === "http:" ? { execute: [client.allowInsecureRequests] } : {}),
            // Also used for the keys, token and userinfo requests that follow.
            ...(opts.fetch ? { [client.customFetch]: opts.fetch as client.CustomFetch } : {}),
          },
        )
        .catch((err: unknown) => {
          discovered = null;
          throw new OidcLoginError(`Can't reach ${name} right now. Try again in a moment.`, 503, describeError(err));
        });
    }
    return discovered;
  }

  /** Starts a sign-in for a tenant; `redirectUri` is that tenant's callback URL. */
  async function start(tenantId: number, redirectUri: string, flow: { fresh?: boolean; next?: string; test?: number; back?: number } = {}): Promise<{ url: string; pending: PendingLogin }> {
    const config = await configuration();
    const pending: PendingLogin = {
      state: client.randomState(),
      nonce: client.randomNonce(),
      verifier: client.randomPKCECodeVerifier(),
      exp: Date.now() + PENDING_TTL_MS,
      tenant: tenantId,
      ...(flow.fresh ? { fresh: true } : {}),
      ...(flow.next ? { next: flow.next } : {}),
      ...(flow.test !== undefined ? { test: flow.test } : {}),
      ...(flow.back !== undefined ? { back: flow.back } : {}),
    };
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: redirectUri,
      scope: "openid email profile",
      code_challenge: await client.calculatePKCECodeChallenge(pending.verifier),
      code_challenge_method: "S256",
      state: pending.state,
      nonce: pending.nonce,
      // Without this, Keycloak's own session would sign the person straight
      // back in, and a "re-authentication" would prove nothing.
      ...(pending.fresh ? { max_age: "0", ...(opts.freshPrompt ? { prompt: "login" } : {}) } : {}),
    });
    return { url: url.href, pending };
  }

  /** Exchanges the code (checking state, nonce and PKCE) and returns who signed in. */
  async function finish(callbackUrl: URL, pending: PendingLogin): Promise<OidcIdentity> {
    const config = await configuration();
    const kcError = callbackUrl.searchParams.get("error");
    if (kcError) {
      throw new OidcLoginError(
        kcError === "access_denied" ? "Sign-in was cancelled." : `${name} refused the sign-in.`,
        403,
        `${kcError}: ${callbackUrl.searchParams.get("error_description") ?? ""}`,
      );
    }
    let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
    try {
      tokens = await client.authorizationCodeGrant(config, callbackUrl, {
        pkceCodeVerifier: pending.verifier,
        expectedState: pending.state,
        expectedNonce: pending.nonce,
        idTokenExpected: true,
        // A re-authentication must carry a recent auth_time.
        ...(pending.fresh && requireAuthTime ? { maxAge: FRESH_AUTH_MAX_AGE_S } : {}),
      });
    } catch (err) {
      throw new OidcLoginError("The sign-in couldn't be completed. Please try again.", 400, describeError(err));
    }
    if (pending.fresh && !requireAuthTime) {
      const at = tokens.claims()?.auth_time;
      if (typeof at === "number" && Date.now() / 1000 - at > FRESH_AUTH_MAX_AGE_S + 30) {
        throw new OidcLoginError(`${name} didn't ask for your credentials again. Please try again.`, 400, `auth_time ${at}`);
      }
    }
    const claims = tokens.claims();
    if (!claims) throw new OidcLoginError(`${name} sent no ID token.`, 400);

    // Client roles are in Keycloak's access token by default and in the ID
    // token only with an extra mapper, so read both. The access token came
    // straight from the token endpoint over TLS, so it's trusted as-is, but it
    // must still be for this realm and this client.
    const issuer = config.serverMetadata().issuer;
    const access = decodeJwtPayload(tokens.access_token);
    const accessIsOurs = access?.iss === issuer && access?.azp === cfg.clientId;
    const idClaims = { ...claims } as Record<string, unknown>;
    const roles = rolesFrom(cfg, accessIsOurs && access ? [idClaims, access] : [idClaims]);

    return {
      ...identityFromClaims(issuer, idClaims), roles, idToken: tokens.id_token,
      claims: idClaims, claimSources: accessIsOurs && access ? [idClaims, access] : [idClaims], accessToken: tokens.access_token,
    };
  }

  /** The provider's userinfo for an access token, if it has a userinfo endpoint. */
  async function userinfo(accessToken: string, subject: string): Promise<Record<string, unknown> | undefined> {
    const config = await configuration();
    if (!config.serverMetadata().userinfo_endpoint) return undefined;
    try {
      return { ...(await client.fetchUserInfo(config, accessToken, subject)) } as Record<string, unknown>;
    } catch (err) {
      console.warn(`[oidc] userinfo from ${cfg.issuerUrl} failed: ${String(err)}`);
      return undefined;
    }
  }

  /** Who may use the dashboard. Throws OidcLoginError with a message for the person. */
  function authorize(id: OidcIdentity): void {
    if (!/^[^\s@]+@[^\s@]+$/.test(id.email) || id.email.length > 254) {
      throw new OidcLoginError(`Your ${name} account has no email address. Ask an administrator to add one.`);
    }
    if (cfg.allowedEmailDomains.length) {
      const domain = id.email.split("@").pop()!;
      if (!cfg.allowedEmailDomains.includes(domain) || !id.emailVerified) {
        throw new OidcLoginError(`Sign-in is limited to verified ${cfg.allowedEmailDomains.join(", ")} email addresses.`);
      }
    }
    if (!id.roles.includes(cfg.adminRole)) {
      throw new OidcLoginError(
        cfg.rolesClaim
          ? `Your account doesn't have access to Changelog Alert. Ask an administrator for the "${cfg.adminRole}" role.`
          : `Your account doesn't have access to Changelog Alert. Ask an administrator for the "${cfg.adminRole}" role on the "${cfg.clientId}" client in Keycloak.`,
      );
    }
  }

  /** Keycloak's sign-out page, which ends the SSO session too; null if the realm has none. */
  async function logoutUrl(idToken: string | undefined, postLogoutRedirect: string): Promise<string | null> {
    try {
      const config = await configuration();
      if (!config.serverMetadata().end_session_endpoint) return null;
      const url = client.buildEndSessionUrl(config, {
        post_logout_redirect_uri: postLogoutRedirect,
        client_id: cfg.clientId,
        ...(idToken ? { id_token_hint: idToken } : {}),
      });
      // The dashboard's CSP lets sign-out forms continue to the issuer's origin only.
      return url.origin === new URL(cfg.issuerUrl).origin ? url.href : null;
    } catch {
      return null;
    }
  }

  /** The realm's discovery document (issuer, jwks_uri, ...). */
  async function metadata(): Promise<client.ServerMetadata> {
    return (await configuration()).serverMetadata();
  }

  return { start, finish, authorize, logoutUrl, metadata, userinfo, issuerUrl: cfg.issuerUrl, displayName: cfg.displayName, adminRole: cfg.adminRole, clientId: cfg.clientId, rolesClaim: cfg.rolesClaim };
}

export type Oidc = ReturnType<typeof createOidc>;

export function encodePending(p: PendingLogin): string {
  return Buffer.from(JSON.stringify(p)).toString("base64url");
}

export function decodePending(raw: string | undefined): PendingLogin | null {
  if (!raw || raw.length > 1000) return null;
  try {
    const p = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<PendingLogin>;
    if (typeof p.state !== "string" || typeof p.nonce !== "string" || typeof p.verifier !== "string" || typeof p.exp !== "number" || typeof p.tenant !== "number") return null;
    if (p.fresh !== undefined && p.fresh !== true) return null;
    if (p.next !== undefined && (typeof p.next !== "string" || !/^[a-z]{1,20}$/.test(p.next))) return null;
    if (p.test !== undefined && (typeof p.test !== "number" || !Number.isSafeInteger(p.test))) return null;
    if (p.back !== undefined && (typeof p.back !== "number" || !Number.isSafeInteger(p.back))) return null;
    return p.exp > Date.now() ? (p as PendingLogin) : null;
  } catch {
    return null;
  }
}
