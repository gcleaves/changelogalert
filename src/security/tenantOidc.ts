import { NO_LIMITS, type TenantLimits } from "../extensions.js";
import { plainText } from "../content/markdown.js";
import type { Admin, AdminRepo, AdminSource } from "../repo/admins.js";
import { OidcLoginError, type OidcIdentity } from "./oidc.js";

/**
 * A tenant's own OpenID Connect provider, and who it lets in. Stored as JSON
 * in tenants.oidc (the client secret separately, encrypted).
 */
export const PRESETS = ["google", "entra", "keycloak", "generic"] as const;
export type Preset = (typeof PRESETS)[number];

export interface TenantOidcSettings {
  preset: Preset;
  issuer: string;
  clientId: string;
  /** Button label: "Sign in with <label>". */
  label: string;
  /** Anyone with a verified email in these domains joins on first sign-in. */
  domains: string[];
  /** Anyone whose token has this claim value joins; `required` also refuses everyone without it. */
  claim: { path: string; value: string; required: boolean } | null;
  /** Google only: the Workspace domain every account must belong to (the `hd` claim). */
  hostedDomain: string | null;
}

export const PRESET_LABELS: Record<Preset, string> = {
  google: "Google",
  entra: "Microsoft",
  keycloak: "Keycloak",
  generic: "single sign-on",
};

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLIENT_ID = /^[\x21-\x7e]{1,255}$/;
const CLAIM_PATH = /^[A-Za-z0-9_:/.-]{1,200}$/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** What the settings form submits. */
export interface SettingsForm {
  preset?: string; issuer?: string; entra_tenant?: string; client_id?: string; client_secret?: string;
  label?: string; domains?: string; claim_path?: string; claim_value?: string; claim_required?: string; hosted_domain?: string;
}

/**
 * Validates the settings form. `allowPrivate` (development only) accepts an
 * http issuer. A blank secret means "keep the one already saved" (`keepSecret`).
 */
export function parseSettingsForm(f: SettingsForm, allowPrivate: boolean):
  { ok: true; settings: TenantOidcSettings; secret: string | null } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const preset = (PRESETS as readonly string[]).includes(f.preset ?? "") ? (f.preset as Preset) : null;
  if (!preset) errors.push("Choose a provider.");

  let issuer = "";
  if (preset === "google") {
    issuer = "https://accounts.google.com";
  } else if (preset === "entra") {
    const tid = (f.entra_tenant ?? "").trim().toLowerCase();
    // "common" and friends have a templated issuer that would let any Microsoft
    // account's directory in; only a single directory is supported.
    if (!GUID.test(tid)) errors.push("Enter your Microsoft Entra tenant ID (a GUID such as 3f2504e0-4f89-11d3-9a0c-0305e82c3301).");
    else issuer = `https://login.microsoftonline.com/${tid}/v2.0`;
  } else if (preset) {
    const problem = issuerProblem((f.issuer ?? "").trim(), allowPrivate);
    if (problem) errors.push(problem);
    else issuer = (f.issuer ?? "").trim().replace(/\/+$/, "");
  }

  const clientId = (f.client_id ?? "").trim();
  if (!CLIENT_ID.test(clientId)) errors.push("Enter the client ID (the application ID at your provider).");
  const secretRaw = (f.client_secret ?? "").trim();
  if (secretRaw.length > 1000) errors.push("The client secret is too long.");

  const label = plainText(f.label ?? "").slice(0, 40) || (preset ? PRESET_LABELS[preset] : "");

  const domains = [...new Set((f.domains ?? "").split(/[\s,]+/).map((d) => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean))];
  const badDomain = domains.find((d) => !DOMAIN.test(d));
  if (badDomain) errors.push(`"${badDomain.slice(0, 60)}" is not an email domain.`);
  if (domains.length > 20) errors.push("List at most 20 email domains.");

  const path = (f.claim_path ?? "").trim();
  const value = (f.claim_value ?? "").trim();
  let claim: TenantOidcSettings["claim"] = null;
  if (path || value) {
    if (!CLAIM_PATH.test(path)) errors.push("The claim name may use letters, digits and _ : / . - (dots go into nested claims).");
    if (!value || value.length > 200) errors.push("Enter the claim value to look for (at most 200 characters).");
    claim = { path, value, required: f.claim_required === "on" || f.claim_required === "1" };
  } else if (f.claim_required === "on" || f.claim_required === "1") {
    errors.push("A required claim needs a claim name and value.");
  }

  let hostedDomain: string | null = null;
  const hd = (f.hosted_domain ?? "").trim().toLowerCase();
  if (preset === "google" && hd) {
    if (!DOMAIN.test(hd)) errors.push("The Google Workspace domain is not a domain.");
    else hostedDomain = hd;
  }

  if (errors.length || !preset) return { ok: false, errors };
  return { ok: true, settings: { preset, issuer, clientId, label, domains, claim, hostedDomain }, secret: secretRaw || null };
}

function issuerProblem(raw: string, allowPrivate: boolean): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return "Enter the issuer URL, e.g. https://auth.example.com/realms/acme."; }
  if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:")) return "The issuer URL must use https.";
  if (url.username || url.password || url.search || url.hash) return "The issuer URL can't contain a user name, password, query or fragment.";
  if (raw.length > 300) return "The issuer URL is too long.";
  return null;
}

/** Reads a settings object stored as JSON, or null if it doesn't have the expected shape. */
export function readSettings(json: string | null): TenantOidcSettings | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as TenantOidcSettings;
    if (!v || !(PRESETS as readonly string[]).includes(v.preset) || typeof v.issuer !== "string" || typeof v.clientId !== "string") return null;
    return { preset: v.preset, issuer: v.issuer, clientId: v.clientId, label: String(v.label ?? PRESET_LABELS[v.preset]),
      domains: Array.isArray(v.domains) ? v.domains.map(String) : [], claim: v.claim ?? null, hostedDomain: v.hostedDomain ?? null };
  } catch {
    return null;
  }
}

/**
 * The values at a claim path in any of the token claim sets. The path is first
 * tried as one claim name (some providers use names with dots, like
 * "https://example.com/roles"), then as dot-separated nested names.
 */
export function claimValues(sources: Record<string, unknown>[], path: string): unknown[] {
  const out: unknown[] = [];
  for (const src of sources) {
    let v: unknown = Object.hasOwn(src, path) ? src[path] : undefined;
    if (v === undefined) {
      v = src;
      for (const part of path.split(".")) {
        v = v && typeof v === "object" && !Array.isArray(v) && Object.hasOwn(v, part) ? (v as Record<string, unknown>)[part] : undefined;
      }
    }
    if (v !== undefined) out.push(v);
  }
  return out;
}

/** Whether the claim holds the value, as itself or in a list. Undefined if no source has the claim at all. */
export function claimMatches(sources: Record<string, unknown>[], rule: { path: string; value: string }): boolean | undefined {
  const found = claimValues(sources, rule.path);
  if (!found.length) return undefined;
  return found.some((v) => (Array.isArray(v) ? v.some((x) => String(x) === rule.value) : String(v) === rule.value));
}

/** Whether a provider vouches for the email: email_verified, or Entra's xms_edov (domain owner verified). */
export function emailVerified(s: TenantOidcSettings, claims: Record<string, unknown>): boolean {
  if (claims.email_verified === true || claims.email_verified === "true") return true;
  return s.preset === "entra" && (claims.xms_edov === true || claims.xms_edov === 1 || claims.xms_edov === "1" || claims.xms_edov === "true");
}

/**
 * The checks that apply to everyone, joined or not: an email, the Google
 * Workspace domain and a required claim. Throws OidcLoginError.
 */
function checkRestrictions(s: TenantOidcSettings, id: OidcIdentity, claimOk: boolean | undefined): void {
  if (!EMAIL.test(id.email) || id.email.length > 254) {
    throw new OidcLoginError(`Your ${s.label} account has no email address, or doesn't share it. Ask your ${s.label} administrator.`);
  }
  if (s.hostedDomain && id.claims.hd !== s.hostedDomain) {
    throw new OidcLoginError(`Sign-in is limited to ${s.hostedDomain} Google accounts.`);
  }
  if (s.claim?.required && claimOk !== true) {
    throw new OidcLoginError(`Your ${s.label} account doesn't have access to Changelog Alert here. Ask your ${s.label} administrator.`);
  }
}

/**
 * Finds or creates the admin for someone who signed in with the tenant's own
 * provider, following its membership rules:
 *  1. already linked (by "<issuer> <sub>"), or invited by email and the
 *     provider has verified that email;
 *  2. a verified email in an allowed domain;
 *  3. the claim rule.
 * Everyone else is refused. `claimOk` is the claim rule's result (undefined: no
 * rule, or the claim is missing).
 */
export function admitMember(admins: AdminRepo, s: TenantOidcSettings, id: OidcIdentity, claimOk: boolean | undefined, limits: TenantLimits = NO_LIMITS): Admin {
  checkRestrictions(s, id, claimOk);
  let admin = admins.byOidcSubject(id.subject);
  if (!admin) {
    const existing = admins.byEmail(id.email);
    if (existing) {
      if (existing.oidc_subject || !id.emailVerified) {
        throw new OidcLoginError(`An admin with the email ${id.email} already exists and can't be linked to this ${s.label} account.${id.emailVerified ? " Ask another admin to remove the old account." : ` ${s.label} hasn't verified this email.`}`, 409);
      }
      admins.linkOidc(existing.id, id.subject);
      admin = existing;
    } else {
      const domain = id.email.split("@").pop()!;
      // Joining by a rule needs a verified email too: otherwise someone could
      // take an address that belongs to a person invited later.
      const source: AdminSource | null = !id.emailVerified ? null : s.domains.includes(domain) ? "domain" : s.claim && claimOk ? "claim" : null;
      if (!source) {
        throw new OidcLoginError(`${id.email} doesn't have access to Changelog Alert here.${id.emailVerified ? "" : ` ${s.label} hasn't verified this email.`} Ask an admin to add you.`);
      }
      const refused = limits.refuse("admin.add");
      if (refused) throw new OidcLoginError(refused, 403);
      admin = admins.byId(admins.createOidc(id.email, id.name, id.subject, source))!;
    }
  }
  if (admin.disabled_at !== null) {
    throw new OidcLoginError("Your Changelog Alert account is disabled. Ask another admin to enable it.", 403);
  }
  // Follow an email change only when the provider has verified the new address.
  if (!admins.updateProfile(admin.id, id.emailVerified ? id.email : admin.email, id.name)) {
    console.warn(`[oidc] kept old email for admin ${admin.id}: ${id.email} belongs to another admin`);
  }
  return admins.byId(admin.id)!;
}

/**
 * The test of new settings, before they're used: would `me` be let in, as
 * themselves? Changes nothing. Throws OidcLoginError with what's wrong.
 */
export function checkTestSignIn(admins: AdminRepo, s: TenantOidcSettings, id: OidcIdentity, claimOk: boolean | undefined, me: Admin): void {
  checkRestrictions(s, id, claimOk);
  const bySubject = admins.byOidcSubject(id.subject);
  if (bySubject && bySubject.id !== me.id) {
    throw new OidcLoginError(`That ${s.label} account already belongs to another admin (${bySubject.email}). Test with your own account.`, 409);
  }
  if (!bySubject) {
    if (id.email !== me.email) {
      throw new OidcLoginError(`You signed in at ${s.label} as ${id.email}, but your admin email here is ${me.email}. Test with your own account, or change your email first.`, 409);
    }
    if (!id.emailVerified) {
      throw new OidcLoginError(`${s.label} didn't say your email is verified, so existing admins couldn't be matched to their accounts.${s.preset === "entra" ? " In Entra, add the optional ID token claims email and xms_edov." : ""}`, 409);
    }
  }
}

/** Providers whose access tokens /mcp can check (Entra's need an API of their own: use API tokens). */
export const MCP_PRESETS: ReadonlySet<Preset> = new Set(["google", "keycloak", "generic"]);
export const MAX_MCP_CLIENTS = 10;
const MCP_CLIENT_ID = /^[\x21-\x7e]{1,200}$/;

/** The MCP client ids a tenant stored (JSON), ignoring anything malformed. */
export function readMcpClients(json: string | null | undefined): string[] {
  try {
    const v = JSON.parse(json ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && MCP_CLIENT_ID.test(x)).slice(0, MAX_MCP_CLIENTS) : [];
  } catch {
    return [];
  }
}

/** Client ids from the settings form: one per line (or comma-separated). */
export function parseMcpClients(text: string): { ok: true; clients: string[] } | { ok: false; error: string } {
  const clients = [...new Set(text.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))];
  const bad = clients.find((c) => !MCP_CLIENT_ID.test(c));
  if (bad) return { ok: false, error: `"${bad.slice(0, 60)}" isn't a client id: up to 200 visible characters, no spaces.` };
  if (clients.length > MAX_MCP_CLIENTS) return { ok: false, error: `At most ${MAX_MCP_CLIENTS} clients.` };
  return { ok: true, clients };
}
