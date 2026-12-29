import { createHash } from "node:crypto";
import { createRemoteJWKSet, customFetch, decodeProtectedHeader, jwtVerify, type JWTPayload } from "jose";
import type { Admin } from "../repo/admins.js";
import type { TenantRepos } from "../repo/index.js";
import { TOKEN_PREFIX, type ApiTokenRepo, type TokenScope } from "../repo/apiTokens.js";
import type { Tenant } from "../repo/tenants.js";
import { identityFromClaims, rolesFrom, OidcLoginError, type Oidc, type OidcIdentity } from "./oidc.js";
import { provisionOidcAdmin } from "./provision.js";
import { admitMember, claimMatches, emailVerified, type TenantOidcSettings } from "./tenantOidc.js";

/** Who is calling the MCP endpoint, and what they may do. */
export interface McpPrincipal {
  admin: Admin;
  /** What the caller may do: an API token's scope; sign-ins act fully as the admin. */
  access: TokenScope;
  /** The only projects they reach, for a token limited to some; null: all of the tenant's. */
  projectIds: readonly number[] | null;
  /** For logs: "token 12", "keycloak" or the tenant's provider label. */
  via: string;
}

/**
 * A request that can't go ahead. `code` is the RFC 6750 error for the
 * WWW-Authenticate header; `message` is safe to show to the caller.
 */
export class McpAuthError extends Error {
  constructor(message: string, readonly status: 401 | 403 | 503, readonly code?: "invalid_token" | "insufficient_scope") {
    super(message);
  }
}

interface Deps {
  apiTokens: ApiTokenRepo;
  /** API tokens are accepted. */
  apiTokensEnabled: boolean;
  /**
   * Keycloak access tokens are accepted when set, for the one tenant whose
   * admins sign in with that Keycloak (see app.ts: the default tenant).
   */
  keycloak: { oidc: Oidc; clients: string[]; tenantId: () => number | undefined } | null;
  /** The tenant's own provider, when its access tokens are accepted on its /mcp (signIn.mcpProvider). */
  tenantProvider?: (tenant: Tenant) => TenantProvider | null;
  /** fetch for tenants' providers: the guarded one. */
  fetch?: typeof fetch;
  /** Google's tokeninfo endpoint (tests point it elsewhere). */
  googleTokeninfo?: string;
}

export interface TenantProvider { oidc: Oidc; settings: TenantOidcSettings; clients: string[]; key: string }

const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];
/** Google's endpoint that says which client an (opaque) access token was issued to. */
export const GOOGLE_TOKENINFO = "https://oauth2.googleapis.com/tokeninfo";
/** A checked token is trusted for at most this long, or until it expires. */
const CACHE_MS = 5 * 60_000;
const CACHE_MAX = 1000;

/** The tenant a request is for, and that tenant's /mcp URL (the OAuth resource). */
export interface McpTenant { repos: TenantRepos; resource: string }

export function createMcpAuth(d: Deps) {
  let jwks: { issuer: string; keys: ReturnType<typeof createRemoteJWKSet> } | null = null;
  /** Signing keys of tenants' providers, by TenantProvider.key. */
  const tenantJwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
  /**
   * Tokens already checked: sha256(provider key, token) → who, until `until`.
   * Only the few fields the membership rules need, so a provider can't fill
   * memory with large claims.
   */
  const checked = new Map<string, { identity: OidcIdentity; claimOk: boolean | undefined; client: string; until: number }>();
  /** Providers whose discovery just failed: no new attempt before this time. */
  const down = new Map<string, number>();

  async function signingKeys() {
    if (!jwks) {
      let meta;
      try {
        meta = await d.keycloak!.oidc.metadata();
      } catch {
        throw new McpAuthError("Can't reach Keycloak right now. Try again in a moment.", 503);
      }
      if (!meta.jwks_uri) throw new McpAuthError("Keycloak publishes no signing keys.", 503);
      jwks = { issuer: meta.issuer, keys: createRemoteJWKSet(new URL(meta.jwks_uri), { timeoutDuration: 5000, cooldownDuration: 30_000 }) };
    }
    return jwks;
  }

  function fromApiToken(token: string, at: McpTenant): McpPrincipal {
    if (!d.apiTokensEnabled) throw new McpAuthError("API tokens are turned off on this server.", 401, "invalid_token");
    // A token only works for its own admin's tenant.
    const t = d.apiTokens.resolve(token, at.repos.tenant.id);
    const admin = t && at.repos.admins.byId(t.admin_id);
    if (!t || !admin || admin.disabled_at !== null) throw new McpAuthError("The API token is unknown, revoked or expired.", 401, "invalid_token");
    return { admin, access: t.scope, projectIds: t.projectIds, via: `token ${t.id}` };
  }

  async function fromKeycloak(token: string, at: McpTenant): Promise<McpPrincipal> {
    const kc = d.keycloak!;
    const { issuer, keys } = await signingKeys();
    let claims: JWTPayload;
    try {
      ({ payload: claims } = await jwtVerify(token, keys, {
        issuer,
        algorithms: ALGORITHMS,
        requiredClaims: ["exp", "sub"],
        clockTolerance: 30,
      }));
    } catch {
      throw new McpAuthError("The access token is invalid or expired.", 401, "invalid_token");
    }
    // Keycloak marks access tokens typ "Bearer"; ID and refresh tokens are
    // signed by the same keys and must not work here.
    if (claims.typ !== undefined && claims.typ !== "Bearer") throw new McpAuthError("That is not an access token.", 401, "invalid_token");
    if (typeof claims.azp !== "string" || !kc.clients.includes(claims.azp)) {
      throw new McpAuthError("This Keycloak client may not use the MCP endpoint.", 401, "invalid_token");
    }
    const identity = { ...identityFromClaims(issuer, claims), roles: rolesFrom(kc.oidc, [claims]), idToken: undefined, claims, claimSources: [claims] };
    try {
      kc.oidc.authorize(identity);
    } catch (err) {
      if (err instanceof OidcLoginError) throw new McpAuthError(err.message, 403, "insufficient_scope");
      throw err;
    }
    // The audience is checked after the role, so someone without the role is
    // told so. Keycloak adds a client to `aud` when the token carries that
    // client's roles, so a token holding our admin role names our client.
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(kc.oidc.clientId) && !aud.includes(at.resource)) {
      throw new McpAuthError("The access token is not meant for this server.", 401, "invalid_token");
    }
    try {
      return { admin: provisionOidcAdmin(at.repos.admins, identity, at.repos.limits), access: "write", projectIds: null, via: "keycloak" };
    } catch (err) {
      // A disabled admin, or an email that can't be linked.
      if (err instanceof OidcLoginError) throw new McpAuthError(err.message, 403, "insufficient_scope");
      throw err;
    }
  }

  const invalid = (msg = "The access token is invalid or expired.") => new McpAuthError(msg, 401, "invalid_token");

  async function tenantKeys(p: TenantProvider) {
    let keys = tenantJwks.get(p.key);
    if (!keys) {
      const unreachable = () => new McpAuthError(`Can't reach ${p.settings.label} right now. Try again in a moment.`, 503);
      if ((down.get(p.key) ?? 0) > Date.now()) throw unreachable();
      let meta;
      try {
        meta = await p.oidc.metadata();
      } catch {
        // Back off, so requests can't keep the server waiting on a broken provider.
        down.set(p.key, Date.now() + 30_000);
        throw unreachable();
      }
      if (!meta.jwks_uri) throw new McpAuthError(`${p.settings.label} publishes no signing keys.`, 503);
      keys = createRemoteJWKSet(new URL(meta.jwks_uri), {
        timeoutDuration: 5000, cooldownDuration: 30_000, ...(d.fetch ? { [customFetch]: d.fetch } : {}),
      });
      for (const k of tenantJwks.keys()) if (k.startsWith(p.key.split(":")[0] + ":")) tenantJwks.delete(k);
      tenantJwks.set(p.key, keys);
    }
    return keys;
  }

  /**
   * A JWT access token from the tenant's provider (Keycloak and most others):
   * signed by its keys, from its issuer, issued to one of its MCP clients, for
   * this server, and an access token, not an ID token.
   */
  async function tenantJwt(token: string, p: TenantProvider, at: McpTenant): Promise<{ claims: Record<string, unknown>; exp: number; client: string }> {
    let claims: JWTPayload;
    try {
      const header = decodeProtectedHeader(token);
      if (typeof header.typ === "string" && !/^(?:at\+jwt|application\/at\+jwt|jwt)$/i.test(header.typ)) throw new Error("typ");
      ({ payload: claims } = await jwtVerify(token, await tenantKeys(p), {
        issuer: p.settings.issuer, algorithms: ALGORITHMS, requiredClaims: ["exp", "sub"], clockTolerance: 30,
      }));
    } catch (err) {
      if (err instanceof McpAuthError) throw err;
      throw invalid();
    }
    // ID tokens are signed by the same keys: they carry a nonce, or Keycloak's typ "ID".
    if ((claims.typ !== undefined && claims.typ !== "Bearer") || claims.nonce !== undefined) throw invalid("That is not an access token.");
    const client = typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? claims.client_id : "";
    if (!p.clients.includes(client)) throw invalid(`This ${p.settings.label} client may not use the MCP endpoint.`);
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(p.settings.clientId) && !aud.includes(at.resource)) throw invalid("The access token is not meant for this server.");
    return { claims, exp: claims.exp! * 1000, client };
  }

  /**
   * Google's opaque access tokens: tokeninfo says which client it was issued
   * to and whether it's still valid (userinfo alone can't: any app's token
   * would pass). userinfo adds the Workspace domain and name.
   */
  async function googleToken(token: string, p: TenantProvider): Promise<{ claims: Record<string, unknown>; exp: number; client: string }> {
    let info: Record<string, unknown>;
    try {
      const res = await (d.fetch ?? fetch)(d.googleTokeninfo ?? GOOGLE_TOKENINFO, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ access_token: token }).toString(),
      });
      if (res.status === 400) throw invalid();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      info = await res.json() as Record<string, unknown>;
    } catch (err) {
      if (err instanceof McpAuthError) throw err;
      throw new McpAuthError("Can't reach Google right now. Try again in a moment.", 503);
    }
    const exp = Number(info.exp) * 1000;
    if (typeof info.sub !== "string" || !info.sub || !Number.isFinite(exp) || exp <= Date.now()) throw invalid();
    if (typeof info.azp !== "string" || !p.clients.includes(info.azp)) throw invalid(`This ${p.settings.label} client may not use the MCP endpoint.`);
    const user = await p.oidc.userinfo(token, info.sub);
    if (user && user.sub !== info.sub) throw invalid();
    return { claims: { ...user, sub: info.sub, email: info.email, email_verified: info.email_verified === true || info.email_verified === "true" }, exp, client: info.azp };
  }

  async function fromTenantProvider(token: string, p: TenantProvider, at: McpTenant): Promise<McpPrincipal> {
    const cacheKey = createHash("sha256").update(p.key).update("\n").update(token).digest("base64url");
    let hit = checked.get(cacheKey);
    if (hit && hit.until <= Date.now()) { checked.delete(cacheKey); hit = undefined; }
    // The client list may have changed since: a removed client stops at once.
    if (hit && !p.clients.includes(hit.client)) throw invalid(`This ${p.settings.label} client may not use the MCP endpoint.`);
    if (!hit) {
      const isJwt = token.split(".").length === 3;
      let got: { claims: Record<string, unknown>; exp: number; client: string };
      if (isJwt) got = await tenantJwt(token, p, at);
      else if (p.settings.preset === "google") got = await googleToken(token, p);
      else throw invalid(`${p.settings.label}'s access tokens can't be checked here. Use an API token from your account page.`);
      let { claims } = got;
      const sources: Record<string, unknown>[] = [claims];
      // Access tokens often leave out the email (or the claim): ask userinfo.
      if (isJwt && (typeof claims.email !== "string" || (p.settings.claim && claimMatches(sources, p.settings.claim) === undefined))) {
        const info = await p.oidc.userinfo(token, String(claims.sub));
        if (info && info.sub === claims.sub) {
          // An email and whether it's verified always come from the same place:
          // userinfo's "verified" says nothing about the token's address.
          const token = claims;
          claims = { ...info, ...token };
          if (typeof token.email !== "string") { claims.email = info.email; claims.email_verified = info.email_verified; }
          else claims.email_verified = token.email_verified ?? (info.email === token.email ? info.email_verified : undefined);
          sources.push(info);
        }
      }
      const base = identityFromClaims(p.settings.issuer, claims);
      const identity: OidcIdentity = {
        ...base, emailVerified: emailVerified(p.settings, claims), roles: [], idToken: undefined,
        claims: typeof claims.hd === "string" ? { hd: claims.hd } : {}, claimSources: [],
      };
      hit = { identity, claimOk: p.settings.claim ? claimMatches(sources, p.settings.claim) : undefined, client: got.client, until: Math.min(got.exp, Date.now() + CACHE_MS) };
      for (const [k, v] of checked) if (v.until <= Date.now()) checked.delete(k);
      while (checked.size >= CACHE_MAX) checked.delete(checked.keys().next().value!);
      checked.set(cacheKey, hit);
    }
    try {
      // The tenant's membership rules, as at sign-in (a disabled admin is refused here too).
      return { admin: admitMember(at.repos.admins, p.settings, hit.identity, hit.claimOk, at.repos.limits), access: "write", projectIds: null, via: p.settings.label };
    } catch (err) {
      if (err instanceof OidcLoginError) throw new McpAuthError(err.message, 403, "insufficient_scope");
      throw err;
    }
  }

  /** Checks the Authorization header. Throws McpAuthError. */
  async function authenticate(authorization: string | undefined, at: McpTenant): Promise<McpPrincipal> {
    const m = /^Bearer[ ]+([A-Za-z0-9._~+/=-]{1,4096})$/.exec(authorization?.trim() ?? "");
    if (!m) throw new McpAuthError("Sign in, or send an API token as \"Authorization: Bearer <token>\".", 401);
    const token = m[1]!;
    if (token.startsWith(TOKEN_PREFIX)) return fromApiToken(token, at);
    if (d.keycloak && d.keycloak.tenantId() === at.repos.tenant.id) return fromKeycloak(token, at);
    const p = d.tenantProvider?.(at.repos.tenant);
    if (p) return fromTenantProvider(token, p, at);
    throw new McpAuthError("The API token is unknown, revoked or expired.", 401, "invalid_token");
  }

  /**
   * Checks an Authorization header that must hold an API token, as the REST
   * API needs: sign-in tokens are made for the MCP endpoint only.
   */
  function apiToken(authorization: string | undefined, at: McpTenant): McpPrincipal {
    const m = /^Bearer[ ]+(\S{1,4096})$/.exec(authorization?.trim() ?? "");
    if (!m) throw new McpAuthError("Send an API token from the dashboard's Account page as \"Authorization: Bearer <token>\".", 401);
    if (!m[1]!.startsWith(TOKEN_PREFIX)) throw new McpAuthError("The REST API takes API tokens only (they start with " + TOKEN_PREFIX + ").", 401, "invalid_token");
    return fromApiToken(m[1]!, at);
  }

  return { authenticate, apiToken };
}

export type McpAuth = ReturnType<typeof createMcpAuth>;
