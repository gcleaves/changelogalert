import express, { type NextFunction, type Request, type Response, Router } from "express";
import { z } from "zod";
import type { Project } from "../repo/projects.js";
import { originAllowed } from "../repo/projects.js";
import type { FeedEntry, FeedRepo } from "../repo/entries.js";
import type { PublicProjectRepo } from "../repo/projects.js";
import { COLLECTION_KEY, type Collection, type CollectionStyle, type PublicCollectionRepo } from "../repo/collections.js";
import { AUDIENCE_LIMITS, parseAttributes, type Attributes } from "../content/audience.js";
import { verifyAttributesHash, verifyUserHash } from "../security/identity.js";
import { RateLimiter, rateLimit } from "../security/rateLimit.js";
import { apiHeaders } from "../security/headers.js";
import { clientIp } from "../security/clientIp.js";
import { chooseLocale, labelsFor, type Localization } from "../content/i18n.js";

const FEED_LIMIT_MAX = 50;

const UserSchema = z.object({
  id: z.string().min(1).max(200),
  hash: z.string().max(128).optional(),
});
const IdentitySchema = z.object({
  user: UserSchema.optional(),
  anonymousId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/).optional(),
  /** For segmentation: an object, or the JSON text of one, which the host's server can sign. */
  attributes: z.union([z.string().max(AUDIENCE_LIMITS.attributesJson), z.record(z.string(), z.unknown())]).optional(),
  /** HMAC-SHA256(identity secret, user id + "\n" + attributes text); see security/identity.ts. */
  attributesHash: z.string().max(128).optional(),
});
const LocaleTag = z.string().max(35);
const FeedSchema = IdentitySchema.extend({
  limit: z.number().int().min(1).max(FEED_LIMIT_MAX).optional(),
  /** The language the host app asked for (the widget's locale option). */
  locale: LocaleTag.optional(),
  /** The page's and browser's languages, in order of preference, after the user's own "locale" attribute. */
  locales: z.array(LocaleTag).max(10).optional(),
});
const ViewsSchema = IdentitySchema.extend({
  ids: z.union([z.array(z.number().int().positive()).max(100), z.literal("all")]),
  kind: z.enum(["seen", "opened", "clicked"]),
}).refine((b) => !(b.kind === "clicked" && b.ids === "all"), "A click is on one update");

/**
 * What a widget key names: one project (pk_…) or a collection of a tenant's
 * projects (ck_…). Either way, one feed with its own identity rules.
 */
export interface FeedSource extends CollectionStyle {
  name: string;
  tenantId: number;
  /** One project; or a collection's, whose entries then say which project they're from. */
  projectIds: number | number[];
  identitySecret: string; requireIdentity: boolean; allowedOrigins: string[];
}

const localization = (l: Localization): Localization => ({
  language: l.language, languages: l.languages, labels: l.labels, labelTranslations: l.labelTranslations,
});

export const projectSource = (p: Project): FeedSource => ({
  name: p.name, tenantId: p.tenantId, projectIds: p.id, identitySecret: p.identitySecret, requireIdentity: p.requireIdentity,
  allowedOrigins: p.allowedOrigins, theme: p.theme, customCss: p.customCss, ...localization(p),
});

export const collectionSource = (c: Collection & CollectionStyle): FeedSource => ({
  name: c.name, tenantId: c.tenantId, projectIds: c.projectIds, identitySecret: c.identitySecret, requireIdentity: c.requireIdentity,
  allowedOrigins: c.allowedOrigins, theme: c.theme, customCss: c.customCss, ...localization(c),
});

export interface FeedPayload {
  project: { name: string };
  /** The language of the labels, and of the updates that have a translation in it. */
  locale: string;
  theme: Project["theme"];
  labels: Project["labels"];
  customCss: string;
  entries: FeedEntry[];
  unreadCount: number;
  /** Where "Powered by Changelog Alert" links to, on plans that show it. */
  poweredBy?: string;
}

/** What a tenant's plan changes in its widgets (extensions.ts). */
export interface WidgetPlan {
  /** The "Powered by" link, if shown. */
  poweredBy?: string;
  /** False: saved custom CSS isn't applied. */
  customCss: boolean;
}
export type WidgetPlanFor = (tenantId: number) => WidgetPlan;
export const FULL_WIDGET: WidgetPlanFor = () => ({ customCss: true });

export function feedPayload(source: Pick<FeedSource, "name" | "theme" | "customCss"> & Localization, entries: FeedEntry[],
  plan: WidgetPlan = { customCss: true }, locale = source.language): FeedPayload {
  return {
    project: { name: source.name },
    locale,
    theme: source.theme,
    labels: labelsFor(source, locale),
    customCss: plan.customCss ? source.customCss : "",
    entries,
    unreadCount: entries.filter((e) => !e.seen).length,
    ...(plan.poweredBy ? { poweredBy: plan.poweredBy } : {}),
  };
}

type Who = { userKey: string | null; attributes: Attributes };
type Resolved = ({ ok: true } & Who) | { ok: false; status: number; error: string };
type IdentityRules = Pick<FeedSource, "identitySecret" | "requireIdentity">;

/** A feed entry with a translation's button text: empty, the language's default. */
export const withButton = (e: FeedEntry, label: string | null): FeedEntry => (e.cta ? { ...e, cta: { ...e.cta, label: label ?? "" } } : e);

/**
 * Languages to try, best first: the host app's locale option, the user's
 * "locale" attribute, then the page's and browser's. The first is the one
 * the source has that best matches them.
 */
export function feedLocales(source: Localization, asked: { locale?: string; locales?: string[] }, attributes: Attributes): { locale: string; requested: string[] } {
  const attr = typeof attributes.locale === "string" ? attributes.locale : undefined;
  const requested = [asked.locale, attr, ...(asked.locales ?? [])].filter((l): l is string => !!l);
  const locale = chooseLocale(source, requested);
  return { locale, requested: [locale, ...requested] };
}

/** Works out whose read state a request refers to. See security/identity.ts. */
export function resolveUserKey(source: IdentityRules, body: z.infer<typeof IdentitySchema>): Resolved {
  const attrs = resolveAttributes(source, body);
  if (!attrs.ok) return attrs;
  const who = (userKey: string | null): Resolved => ({ ok: true, userKey, attributes: attrs.attributes });
  if (body.user) {
    const { id, hash } = body.user;
    if (hash !== undefined) {
      if (!verifyUserHash(source.identitySecret, id, hash)) return { ok: false, status: 401, error: "invalid_user_hash" };
      return who(`u:${id}`);
    }
    if (source.requireIdentity) return { ok: false, status: 401, error: "user_hash_required" };
    return who(`u:${id}`);
  }
  if (source.requireIdentity) return { ok: false, status: 401, error: "user_hash_required" };
  if (body.anonymousId) return who(`a:${body.anonymousId}`);
  return who(null);
}

/**
 * The user's attributes, for the audience rules. Signed attributes are checked
 * against the user id; a project that requires identity verification takes
 * only signed ones, so its users can't edit their way into an audience.
 */
function resolveAttributes(source: IdentityRules, body: z.infer<typeof IdentitySchema>): { ok: true; attributes: Attributes } | { ok: false; status: number; error: string } {
  if (body.attributes === undefined) {
    return body.attributesHash === undefined ? { ok: true, attributes: {} } : { ok: false, status: 400, error: "attributes_required" };
  }
  if (body.attributesHash !== undefined) {
    if (!body.user || typeof body.attributes !== "string") return { ok: false, status: 400, error: "signed_attributes_need_user_and_text" };
    if (!verifyAttributesHash(source.identitySecret, body.user.id, body.attributes, body.attributesHash)) {
      return { ok: false, status: 401, error: "invalid_attributes_hash" };
    }
  } else if (source.requireIdentity) {
    return { ok: false, status: 401, error: "attributes_hash_required" };
  }
  const parsed = parseAttributes(body.attributes);
  return parsed.ok ? parsed : { ok: false, status: 400, error: parsed.error };
}

/**
 * Projects and collections are found by public key across all tenants; the key alone identifies one.
 * `plan` and `onFeed` come from the extensions (extensions.ts).
 */
interface Deps {
  projects: PublicProjectRepo; collections: PublicCollectionRepo; entries: FeedRepo; selfOrigin: string;
  plan?: WidgetPlanFor;
  onFeed?: (tenantId: number, userKey: string | null) => void;
}

export function widgetApi({ projects, collections, entries, selfOrigin, plan = FULL_WIDGET, onFeed }: Deps): Router {
  const router = Router();
  const limiter = new RateLimiter(240, 60_000);

  router.use(apiHeaders);
  router.use(rateLimit(limiter, (req) => `w:${clientIp(req)}`));

  /** Loads the project or collection and applies its CORS policy. Unknown keys and origins get no CORS headers. */
  const withProject = (req: Request, res: Response, next: NextFunction) => {
    const key = String(req.params.key ?? "");
    const project = /^pk_[A-Za-z0-9_-]{10,64}$/.test(key) ? projects.byPublicKey(key) : undefined;
    const collection = !project && COLLECTION_KEY.test(key) ? collections.byPublicKey(key) : undefined;
    const source = project ? projectSource(project) : collection ? collectionSource(collection) : undefined;
    if (!source) return void res.status(404).json({ error: "unknown_project" });
    const origin = req.get("Origin");
    res.setHeader("Vary", "Origin");
    if (origin !== undefined) {
      if (origin !== selfOrigin && !originAllowed(origin, source.allowedOrigins)) {
        return void res.status(403).json({ error: "origin_not_allowed" });
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Access-Control-Max-Age", "600");
    }
    res.locals.source = source;
    next();
  };

  const json = express.json({ limit: "8kb", strict: true, type: "application/json" });

  router.options("/:key/:action", withProject, (_req, res) => void res.status(204).end());

  router.post("/:key/feed", withProject, json, (req, res) => {
    const source = res.locals.source as FeedSource;
    const body = FeedSchema.safeParse(req.body ?? {});
    if (!body.success) return void res.status(400).json({ error: "invalid_request" });
    const who = resolveUserKey(source, body.data);
    if (!who.ok) return void res.status(who.status).json({ error: who.error });
    const { locale, requested } = feedLocales(source, body.data, who.attributes);
    const list = entries.translate(entries.feed(source.projectIds, who.userKey, body.data.limit ?? 20, { attributes: who.attributes }), requested, withButton);
    if (onFeed) {
      try { onFeed(source.tenantId, who.userKey); } catch (err) { console.error("[extensions] onWidgetFeed failed:", err); }
    }
    res.json(feedPayload(source, list, plan(source.tenantId), locale));
  });

  router.post("/:key/views", withProject, json, (req, res) => {
    const source = res.locals.source as FeedSource;
    const body = ViewsSchema.safeParse(req.body ?? {});
    if (!body.success) return void res.status(400).json({ error: "invalid_request" });
    const who = resolveUserKey(source, body.data);
    if (!who.ok) return void res.status(who.status).json({ error: who.error });
    if (!who.userKey) return void res.status(400).json({ error: "identity_required" });
    const recorded = entries.markViewed(source.projectIds, who.userKey, body.data.ids, body.data.kind, { attributes: who.attributes });
    res.json({ recorded });
  });

  router.use((_req, res) => void res.status(404).json({ error: "not_found" }));
  return router;
}
