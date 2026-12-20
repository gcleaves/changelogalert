import path from "node:path";
import { tenantSlugProblem } from "./repo/tenants.js";
import { parseKey } from "./security/secretBox.js";

/** The server's own OpenID Connect sign-in (Keycloak by default) for the default tenant and the operator console. */
export interface OidcConfig {
  /** Realm URL, e.g. https://auth.example.com/realms/acme */
  issuerUrl: string;
  clientId: string;
  /** Empty for a public client (PKCE only); Keycloak clients are usually confidential. */
  clientSecret: string;
  /** Role an account needs to use the dashboard. */
  adminRole: string;
  /**
   * Where roles are read from: a claim in the ID token or this client's access
   * token, such as "roles" (Entra app roles) or "groups" (Okta); dots reach
   * nested claims. Null means Keycloak's client roles,
   * resource_access.<clientId>.roles.
   */
  rolesClaim: string | null;
  /**
   * Client role needed for the operator console (/platform). No default: the
   * console stays off until it's set, so tenant admins never become operators
   * by accident.
   */
  operatorRole: string | null;
  /** Lower-case email domains allowed to sign in; empty allows any. */
  allowedEmailDomains: string[];
  /** Label on the sign-in button. */
  displayName: string;
}

export interface AppConfig {
  /** Port the HTTP server listens on. */
  port: number;
  /** Public base URL of this service, used in embed snippets and the OIDC redirect URI. */
  publicUrl: string;
  /** SQLite database file, or ":memory:". */
  databasePath: string;
  /** When true, cookies are marked Secure and use the __Host- prefix. */
  secureCookies: boolean;
  /**
   * Behind a reverse proxy on a private network (e.g. Nginx Proxy Manager over
   * a Docker network): take the client IP from X-Forwarded-For set by proxies
   * on loopback/private addresses, and from CF-Connecting-IP when the request
   * came through Cloudflare. Never enable it with the port open to the internet.
   */
  trustProxy: boolean;
  /** Ask search engines to stay away (a staging copy, a private server): robots.txt disallows everything and every response says noindex. */
  noindex: boolean;
  /** Idle session lifetime in milliseconds. */
  sessionIdleMs: number;
  /** Absolute session lifetime in milliseconds. */
  sessionMaxMs: number;
  /** Keycloak sign-in; null when not configured. */
  oidc: OidcConfig | null;
  /** Email + password sign-in. Off by default once Keycloak is configured (break-glass only). */
  passwordLogin: boolean;
  /** The MCP endpoint (/mcp) for AI assistants. */
  mcp: McpConfig;
  /**
   * The project whose changelog the dashboard shows in a "What's new" button:
   * the app announcing its own updates. Null: no button. A null tenant means
   * the default tenant.
   */
  dashboardChangelog: { tenant: string | null; project: string } | null;
  /**
   * The tenant that data from before tenants existed moves into, and the first
   * tenant of a new database (DEFAULT_TENANT_SLUG, DEFAULT_TENANT_NAME).
   */
  defaultTenant: { slug: string; name: string } | null;
  /**
   * SINGLE_TENANT: serve one tenant (DEFAULT_TENANT_SLUG, or the only one) at
   * the root, with the URLs from before tenants existed (/projects, /mcp,
   * /login/oidc/callback), and no operator console. Other tenants in the
   * database are kept but can't be reached.
   */
  singleTenant: boolean;
  /**
   * Encrypts the secrets tenants store (their OIDC client secrets). Null: no
   * tenant can use its own sign-in provider. `previous` keys only decrypt, for
   * rotating the key.
   */
  encryptionKeys: { current: Buffer; previous: Buffer[] } | null;
  /**
   * Development only: lets a tenant's sign-in provider be on http or a private
   * address (e.g. a Keycloak on localhost). Off, the server refuses to fetch
   * from its own network on a tenant's behalf.
   */
  tenantOidcAllowPrivate: boolean;
  /** Outgoing email (invite and reset links). Null: links are shown to copy. */
  smtp: SmtpConfig | null;
}

export interface SmtpConfig {
  host: string;
  port: number;
  /** Empty: no authentication (a relay that trusts the server's network). */
  user: string;
  password: string;
  /** The From address, e.g. "Changelog Alert <changelog@example.com>". */
  from: string;
  /** starttls: upgrade on connect and refuse a server that can't; tls: TLS from the start (port 465); none: plain text. */
  tls: "starttls" | "tls" | "none";
}

export interface McpConfig {
  /** Admins may create API tokens in the dashboard and use them on /mcp. */
  apiTokens: boolean;
  /**
   * Keycloak clients (azp) whose access tokens /mcp accepts, e.g. the public
   * client that Claude signs in with. Empty: no Keycloak sign-in on /mcp.
   */
  oauthClients: string[];
}

function bool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === "") return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

function list(v: string | undefined): string[] {
  return (v ?? "").split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/** Like list(), but keeps case: Keycloak client ids are case-sensitive. */
function idList(v: string | undefined): string[] {
  return (v ?? "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

function loadOidc(env: NodeJS.ProcessEnv): OidcConfig | null {
  const issuerUrl = (env.OIDC_ISSUER_URL ?? "").trim().replace(/\/+$/, "");
  if (!issuerUrl) return null;
  let url: URL;
  try { url = new URL(issuerUrl); } catch { throw new Error(`OIDC_ISSUER_URL is not a URL: ${issuerUrl}`); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !local) throw new Error("OIDC_ISSUER_URL must use https (http is allowed for localhost only).");
  const clientId = (env.OIDC_CLIENT_ID ?? "").trim();
  if (!clientId) throw new Error("OIDC_CLIENT_ID is required when OIDC_ISSUER_URL is set.");
  const adminRole = (env.OIDC_ADMIN_ROLE ?? "changelog-admin").trim();
  if (!adminRole) throw new Error("OIDC_ADMIN_ROLE must not be empty.");
  const rolesClaim = (env.OIDC_ROLES_CLAIM ?? "").trim() || null;
  if (rolesClaim && !/^[A-Za-z0-9_:/.-]{1,200}$/.test(rolesClaim)) throw new Error(`OIDC_ROLES_CLAIM is not a claim name: ${rolesClaim}`);
  return {
    issuerUrl,
    clientId,
    clientSecret: env.OIDC_CLIENT_SECRET ?? "",
    adminRole,
    rolesClaim,
    operatorRole: (env.OIDC_OPERATOR_ROLE ?? "").trim() || null,
    allowedEmailDomains: list(env.OIDC_ALLOWED_EMAIL_DOMAINS),
    displayName: (env.OIDC_DISPLAY_NAME ?? "").trim() || (rolesClaim ? "single sign-on" : "Keycloak"),
  };
}

function loadMcp(env: NodeJS.ProcessEnv, oidc: OidcConfig | null): McpConfig {
  const oauthClients = idList(env.MCP_OAUTH_CLIENTS);
  if (oauthClients.length && !oidc) throw new Error("MCP_OAUTH_CLIENTS needs the server's sign-in (OIDC_ISSUER_URL) to be configured.");
  return { apiTokens: bool(env.API_TOKENS, true), oauthClients };
}

function loadDashboardChangelog(env: NodeJS.ProcessEnv): AppConfig["dashboardChangelog"] {
  const value = (env.DASHBOARD_CHANGELOG ?? "").trim().toLowerCase();
  if (!value) return null;
  const m = /^(?:([a-z0-9][a-z0-9-]{1,47})\/)?([a-z0-9][a-z0-9-]{1,47})$/.exec(value);
  if (!m) throw new Error(`DASHBOARD_CHANGELOG must be tenant/project, e.g. acme/changelog-alert (got "${value}").`);
  return { tenant: m[1] ?? null, project: m[2]! };
}

function loadDefaultTenant(env: NodeJS.ProcessEnv): AppConfig["defaultTenant"] {
  const slug = (env.DEFAULT_TENANT_SLUG ?? "").trim().toLowerCase();
  if (!slug) return null;
  const problem = tenantSlugProblem(slug);
  if (problem) throw new Error(`DEFAULT_TENANT_SLUG: ${problem}`);
  const name = (env.DEFAULT_TENANT_NAME ?? "").trim().slice(0, 80) || slug;
  return { slug, name };
}

function loadEncryptionKeys(env: NodeJS.ProcessEnv): AppConfig["encryptionKeys"] {
  const current = (env.ENCRYPTION_KEY ?? "").trim();
  const previous = (env.ENCRYPTION_KEY_PREVIOUS ?? "").split(/[\s,]+/).filter(Boolean);
  if (!current) {
    if (previous.length) throw new Error("ENCRYPTION_KEY_PREVIOUS is set without ENCRYPTION_KEY.");
    return null;
  }
  return { current: parseKey(current), previous: previous.map((k) => parseKey(k, "ENCRYPTION_KEY_PREVIOUS")) };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = Number(env.PORT ?? 4000);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const isHttps = publicUrl.startsWith("https://");
  const oidc = loadOidc(env);
  // With SSO, signing in again is a redirect, so sessions can be short; that's
  // also how soon removing the role in Keycloak locks someone out.
  const maxHours = Number(env.SESSION_MAX_HOURS) || (oidc ? 24 : 24 * 7);
  return {
    port,
    publicUrl,
    databasePath: env.DATABASE_PATH ?? path.resolve("data", "changelog.db"),
    secureCookies: bool(env.SECURE_COOKIES, isHttps),
    trustProxy: bool(env.TRUST_PROXY, false),
    noindex: bool(env.NOINDEX, false),
    sessionIdleMs: 1000 * 60 * 60 * Math.min(12, maxHours),
    sessionMaxMs: 1000 * 60 * 60 * maxHours,
    oidc,
    passwordLogin: bool(env.PASSWORD_LOGIN, !oidc),
    mcp: loadMcp(env, oidc),
    dashboardChangelog: loadDashboardChangelog(env),
    defaultTenant: loadDefaultTenant(env),
    singleTenant: bool(env.SINGLE_TENANT, false),
    encryptionKeys: loadEncryptionKeys(env),
    tenantOidcAllowPrivate: loadAllowPrivate(env, isHttps),
    smtp: loadSmtp(env),
  };
}

const FROM = /^(?:[^<>\r\n]{0,100}<[^\s<>@]+@[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+)$/;

function loadSmtp(env: NodeJS.ProcessEnv): SmtpConfig | null {
  const host = (env.SMTP_HOST ?? "").trim();
  if (!host) return null;
  const tlsRaw = (env.SMTP_TLS ?? "").trim().toLowerCase();
  const portRaw = (env.SMTP_PORT ?? "").trim();
  const port = portRaw ? Number(portRaw) : tlsRaw === "tls" ? 465 : 587;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SMTP_PORT must be a port number.");
  const tls = tlsRaw || (port === 465 ? "tls" : "starttls");
  if (tls !== "starttls" && tls !== "tls" && tls !== "none") throw new Error("SMTP_TLS must be starttls, tls or none.");
  const user = env.SMTP_USER ?? "";
  const password = env.SMTP_PASSWORD ?? "";
  if (!user !== !password) throw new Error("Set both SMTP_USER and SMTP_PASSWORD, or neither.");
  // A password (and the links in the emails) in plain text: only to a relay on this machine.
  if (tls === "none" && user && !["localhost", "127.0.0.1", "::1"].includes(host.toLowerCase())) {
    throw new Error("SMTP_TLS=none would send SMTP_PASSWORD unencrypted. Use starttls or tls, or a relay without a password.");
  }
  const from = (env.SMTP_FROM ?? "").trim();
  if (!FROM.test(from)) throw new Error('SMTP_FROM must be an email address, e.g. "Changelog Alert <changelog@example.com>".');
  return { host, port, user, password, from, tls };
}

/**
 * TENANT_OIDC_ALLOW_PRIVATE lets tenants' providers be on http and private
 * addresses, which would let a tenant admin reach the server's own network.
 * Development only, so it's refused on an https server.
 */
function loadAllowPrivate(env: NodeJS.ProcessEnv, isHttps: boolean): boolean {
  const on = bool(env.TENANT_OIDC_ALLOW_PRIVATE, false);
  if (on && isHttps) throw new Error("TENANT_OIDC_ALLOW_PRIVATE is for development only and can't be used with an https PUBLIC_URL.");
  return on;
}
