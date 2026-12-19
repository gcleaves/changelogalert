import { transaction, type DB } from "../db.js";
import type { Category } from "../content/style.js";
import { audienceJson, inAudience, readAudience, type Attributes, type Audience } from "../content/audience.js";
import { normalizeLocale, pickLocale } from "../content/i18n.js";

export interface Entry {
  id: number; project_id: number; title: string; summary: string; body_md: string; body_html: string;
  category: Category; status: "draft" | "published"; published_at: number | null;
  author_id: number | null; created_at: number; updated_at: number;
  /** "Show again": views from before this no longer count as seen. */
  shown_again_at: number | null;
  /** 1: never shown as new; the widget lists it as already seen. */
  quiet: 0 | 1;
  /** A link shown as a button with the update: https://, http:// or a path on the host app. */
  cta_label: string | null; cta_url: string | null;
  /** 1: listed first. */
  pinned: 0 | 1;
  /** No longer shown anywhere public from this time. */
  expires_at: number | null;
  /** When publish notifications went out (or were skipped); null until it's live. */
  notified_at: number | null;
  /** Who it's for (JSON rules on the host's user attributes); null: everyone. */
  audience: string | null;
  /** Where it came from, such as a pull request's URL; unique in its project. */
  external_ref: string | null;
  /** The release it ships in, such as "v2.4", to publish with the release. */
  release: string | null;
}
export interface EntryWithStats extends Entry {
  seen_count: number; opened_count: number; clicked_count: number;
  /** The languages it has a translation in, comma-separated ("" for none). */
  translated: string;
}

/** An update in another of its project's languages. Empty summary and body: the original's. */
export interface Translation {
  locale: string; title: string; summary: string; body_md: string; body_html: string;
  /** Empty or null: the language's default button text. */
  cta_label: string | null;
  updated_at: number;
}
export type TranslationInput = Omit<Translation, "locale" | "updated_at">;
export interface FeedEntry {
  id: number; title: string; summary: string; body_html: string; category: Category;
  published_at: number; seen: boolean; opened: boolean;
  pinned: boolean; cta?: { label: string; url: string };
  /** In a collection's feed: the project it's from. */
  project?: { slug: string; name: string };
}
/** A live update for the public page and RSS: no read state. */
export interface PublicEntry {
  id: number; title: string; summary: string; body_html: string; category: Category;
  published_at: number; pinned: boolean; cta_label: string | null; cta_url: string | null;
  project_slug: string; project_name: string;
}

export interface EntryInput {
  title: string; summary: string; body_md: string; body_html: string;
  category: Category; status: "draft" | "published"; published_at: number | null;
  /** The fields below, left out on an update, keep their current value. */
  /** Never shown as new. */
  quiet?: boolean | 0 | 1;
  cta_label?: string | null; cta_url?: string | null;
  pinned?: boolean | 0 | 1;
  expires_at?: number | null;
  /** null: everyone. Text: as stored (an Entry spread into an update keeps its audience). */
  audience?: Audience | string | null;
  external_ref?: string | null;
  release?: string | null;
}

const flag = (v: boolean | 0 | 1 | undefined) => (v ? 1 : 0);
const storedAudience = (a: Audience | string | null | undefined) => (typeof a === "string" ? a : audienceJson(a ?? null));

/** Live and not ended, for queries on entries aliased `e`; takes `now` twice. */
const LIVE = "e.status = 'published' AND e.published_at <= ? AND (e.expires_at IS NULL OR e.expires_at > ?)";

export type ViewKind = "seen" | "opened" | "clicked";

/** An entry a bulk action changed. */
export interface BulkChanged { id: number; title: string }

/** The most entries one bulk action takes. */
export const MAX_BULK = 500;

const marks = (ids: number[]) => ids.map(() => "?").join(", ");

/** Only projects of this tenant: every entry query below is limited by it. */
const OWN_PROJECT = "project_id IN (SELECT id FROM projects WHERE tenant_id = ?)";

/** One tenant's entries ("changes"), for the dashboard and MCP. */
export class EntryRepo {
  constructor(private db: DB, private tenantId: number) {}

  listForAdmin(projectId: number): EntryWithStats[] {
    return this.db.prepare(`
      SELECT e.*,
        (SELECT COUNT(*) FROM entry_views v WHERE v.entry_id = e.id) AS seen_count,
        (SELECT COUNT(*) FROM entry_views v WHERE v.entry_id = e.id AND v.opened_at IS NOT NULL) AS opened_count,
        (SELECT COUNT(*) FROM entry_views v WHERE v.entry_id = e.id AND v.clicked_at IS NOT NULL) AS clicked_count,
        COALESCE((SELECT group_concat(t.locale, ',') FROM entry_translations t WHERE t.entry_id = e.id), '') AS translated
      FROM entries e WHERE e.project_id = ? AND e.${OWN_PROJECT}
      ORDER BY COALESCE(e.published_at, e.updated_at) DESC, e.id DESC`).all(projectId, this.tenantId) as unknown as EntryWithStats[];
  }

  byId(projectId: number, id: number): Entry | undefined {
    return this.db.prepare(`SELECT * FROM entries WHERE project_id = ? AND id = ? AND ${OWN_PROJECT}`).get(projectId, id, this.tenantId) as Entry | undefined;
  }

  create(projectId: number, authorId: number | null, e: EntryInput): number {
    const now = Date.now();
    const r = this.db.prepare(`
      INSERT INTO entries (project_id, title, summary, body_md, body_html, category, status, published_at, quiet,
        cta_label, cta_url, pinned, expires_at, audience, external_ref, release, author_id, created_at, updated_at)
      SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM projects WHERE id = ? AND tenant_id = ?`)
      .run(e.title, e.summary, e.body_md, e.body_html, e.category, e.status, e.published_at, flag(e.quiet),
        e.cta_url ? e.cta_label ?? null : null, e.cta_url ?? null, flag(e.pinned), e.expires_at ?? null, storedAudience(e.audience),
        e.external_ref || null, e.release || null, authorId, now, now, projectId, this.tenantId);
    if (Number(r.changes) !== 1) throw new Error(`Project ${projectId} is not one of this tenant's projects`);
    return Number(r.lastInsertRowid);
  }

  update(projectId: number, id: number, e: EntryInput): void {
    const cur = this.byId(projectId, id);
    if (!cur) return;
    const keep = <K extends keyof Entry & keyof EntryInput>(k: K) => (e[k] === undefined ? cur[k] : e[k]);
    const ctaUrl = keep("cta_url") ?? null;
    const audience = e.audience === undefined ? cur.audience : storedAudience(e.audience);
    this.db.prepare(`
      UPDATE entries SET title = ?, summary = ?, body_md = ?, body_html = ?, category = ?, status = ?,
        published_at = ?, quiet = ?, cta_label = ?, cta_url = ?, pinned = ?, expires_at = ?, audience = ?,
        external_ref = ?, release = ?, updated_at = ?
      WHERE project_id = ? AND id = ? AND ${OWN_PROJECT}`)
      .run(e.title, e.summary, e.body_md, e.body_html, e.category, e.status, e.published_at, flag(keep("quiet")),
        ctaUrl ? keep("cta_label") ?? null : null, ctaUrl, flag(keep("pinned")), keep("expires_at") ?? null, audience,
        keep("external_ref") || null, keep("release") || null, Date.now(), projectId, id, this.tenantId);
  }

  /** The entry with this reference (a pull request's URL, say), if there is one. */
  byExternalRef(projectId: number, ref: string): Entry | undefined {
    return this.db.prepare(`SELECT * FROM entries WHERE project_id = ? AND external_ref = ? AND ${OWN_PROJECT}`).get(projectId, ref, this.tenantId) as Entry | undefined;
  }

  /**
   * Publishes a release's drafts, as when it's deployed: they go live now,
   * except a draft dated in the past (backdated history), which keeps its
   * date. Already published ones are left alone, so calling it again does
   * nothing more.
   */
  publishRelease(projectId: number, release: string, now = Date.now()): BulkChanged[] {
    return this.db.prepare(`
      UPDATE entries SET status = 'published', updated_at = ?,
        published_at = CASE WHEN published_at IS NOT NULL AND published_at <= ? THEN published_at ELSE ? END
      WHERE status = 'draft' AND project_id = ? AND release = ? AND ${OWN_PROJECT} RETURNING id, title`)
      .all(now, now, now, projectId, release, this.tenantId) as unknown as BulkChanged[];
  }

  /**
   * Makes a live update unread for everyone: views from before now stop
   * counting as seen or opened. The view rows (and so the statistics) stay.
   * A quiet update is announced: it shows as new from now on.
   * Returns false if it isn't published and live.
   */
  showAgain(projectId: number, id: number, now = Date.now()): boolean {
    const r = this.db.prepare(`
      UPDATE entries SET shown_again_at = ?, quiet = 0 WHERE project_id = ? AND id = ? AND status = 'published' AND published_at <= ? AND ${OWN_PROJECT}`)
      .run(now, projectId, id, now, this.tenantId);
    return Number(r.changes) === 1;
  }

  delete(projectId: number, id: number): void {
    this.db.prepare(`DELETE FROM entries WHERE project_id = ? AND id = ? AND ${OWN_PROJECT}`).run(projectId, id, this.tenantId);
  }

  /** An entry's translations, by language. */
  translations(projectId: number, id: number): Record<string, Translation> {
    if (!this.byId(projectId, id)) return {};
    const rows = this.db.prepare("SELECT locale, title, summary, body_md, body_html, cta_label, updated_at FROM entry_translations WHERE entry_id = ? ORDER BY locale")
      .all(id) as unknown as Translation[];
    return Object.fromEntries(rows.map((r) => [r.locale, r]));
  }

  /**
   * Saves translations of one entry: a language given a translation gets it,
   * one given null loses it, the rest stay. Languages must be valid tags.
   */
  setTranslations(projectId: number, id: number, changes: Record<string, TranslationInput | null>): void {
    if (!this.byId(projectId, id)) return;
    const save = this.db.prepare(`
      INSERT INTO entry_translations (entry_id, locale, title, summary, body_md, body_html, cta_label, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (entry_id, locale) DO UPDATE SET title = excluded.title, summary = excluded.summary, body_md = excluded.body_md,
        body_html = excluded.body_html, cta_label = excluded.cta_label, updated_at = excluded.updated_at`);
    const drop = this.db.prepare("DELETE FROM entry_translations WHERE entry_id = ? AND locale = ?");
    transaction(this.db, () => {
      for (const [tag, t] of Object.entries(changes)) {
        const locale = normalizeLocale(tag);
        if (!locale) throw new Error(`Not a language tag: ${tag}`);
        if (t === null) drop.run(id, locale);
        else save.run(id, locale, t.title, t.summary, t.body_md, t.body_html, t.cta_label || null, Date.now());
      }
    });
  }

  /** Stores imported entries all at once: if one fails, none are kept. Oldest first, so ids follow dates. */
  importMany(projectId: number, authorId: number | null, items: (EntryInput & { translations?: Record<string, TranslationInput> })[]): number {
    const sorted = [...items].sort((a, b) => (a.published_at ?? Infinity) - (b.published_at ?? Infinity));
    // Imports are history: they never trigger publish notifications.
    const notified = this.db.prepare("UPDATE entries SET notified_at = ? WHERE id = ?");
    // A reference already in the project (or twice in the file) is dropped: the update is still imported.
    const refs = new Set((this.db.prepare("SELECT external_ref FROM entries WHERE project_id = ? AND external_ref IS NOT NULL").all(projectId) as { external_ref: string }[]).map((r) => r.external_ref));
    return transaction(this.db, () => {
      for (const item of sorted) {
        const e = item.external_ref && refs.has(item.external_ref) ? { ...item, external_ref: null } : item;
        if (e.external_ref) refs.add(e.external_ref);
        const id = this.create(projectId, authorId, e);
        notified.run(Date.now(), id);
        if (e.translations && Object.keys(e.translations).length) this.setTranslations(projectId, id, e.translations);
      }
      return sorted.length;
    });
  }

  /*
   * Bulk actions on a project's entries. Ids not in this project (or tenant)
   * are ignored; each returns the entries it changed.
   */

  /** Drafts go live (or scheduled, if they carry a future date); a draft with no date is published now. */
  publishMany(projectId: number, ids: number[], now = Date.now()): BulkChanged[] {
    return this.bulk(`UPDATE entries SET status = 'published', published_at = COALESCE(published_at, ?), updated_at = ?
      WHERE status = 'draft' AND project_id = ? AND id IN (${marks(ids)}) AND ${OWN_PROJECT} RETURNING id, title`,
      [now, now, projectId, ...ids, this.tenantId], ids);
  }

  /** Published and scheduled entries go back to draft, keeping their date. */
  unpublishMany(projectId: number, ids: number[], now = Date.now()): BulkChanged[] {
    return this.bulk(`UPDATE entries SET status = 'draft', updated_at = ?
      WHERE status = 'published' AND project_id = ? AND id IN (${marks(ids)}) AND ${OWN_PROJECT} RETURNING id, title`,
      [now, projectId, ...ids, this.tenantId], ids);
  }

  /** showAgain for each live one. */
  showAgainMany(projectId: number, ids: number[], now = Date.now()): BulkChanged[] {
    return this.bulk(`UPDATE entries SET shown_again_at = ?, quiet = 0
      WHERE status = 'published' AND published_at <= ? AND project_id = ? AND id IN (${marks(ids)}) AND ${OWN_PROJECT} RETURNING id, title`,
      [now, now, projectId, ...ids, this.tenantId], ids);
  }

  /** Never shown as new, whatever their status; those already quiet are left out. */
  quietMany(projectId: number, ids: number[], now = Date.now()): BulkChanged[] {
    return this.bulk(`UPDATE entries SET quiet = 1, updated_at = ?
      WHERE quiet = 0 AND project_id = ? AND id IN (${marks(ids)}) AND ${OWN_PROJECT} RETURNING id, title`,
      [now, projectId, ...ids, this.tenantId], ids);
  }

  deleteMany(projectId: number, ids: number[]): BulkChanged[] {
    return this.bulk(`DELETE FROM entries WHERE project_id = ? AND id IN (${marks(ids)}) AND ${OWN_PROJECT} RETURNING id, title`,
      [projectId, ...ids, this.tenantId], ids);
  }

  private bulk(sql: string, params: number[], ids: number[]): BulkChanged[] {
    if (ids.length === 0) return [];
    if (ids.length > MAX_BULK) throw new Error(`At most ${MAX_BULK} entries at once`);
    return this.db.prepare(sql).all(...params) as unknown as BulkChanged[];
  }

  projectStats(projectId: number): { users: number; views: number } {
    return this.db.prepare(`
      SELECT COUNT(DISTINCT user_key) AS users, COUNT(*) AS views FROM entry_views WHERE project_id = ? AND ${OWN_PROJECT}`)
      .get(projectId, this.tenantId) as { users: number; views: number };
  }
}

/** Who's asking, for the audience rules: their attributes, or (dashboard preview) everyone's updates. */
export type Viewer = { attributes: Attributes } | "all";

/** Several projects' ids as one SQL parameter: `IN (SELECT value FROM json_each(?))`. */
const ids = (projectIds: number | number[]) => JSON.stringify(([] as number[]).concat(projectIds));
const IN_PROJECTS = "e.project_id IN (SELECT value FROM json_each(?))";
/** For everyone, or targeted and allowed for this viewer (their ids as one JSON parameter). */
const VISIBLE = "(e.audience IS NULL OR e.id IN (SELECT value FROM json_each(?)))";

/**
 * The widget's side: a project's (or a collection's projects') live feed and
 * recording views. Projects come from PublicProjectRepo or
 * PublicCollectionRepo by public key, so these aren't tenant-scoped.
 */
export class FeedRepo {
  constructor(private db: DB) {}

  /**
   * The ids of live targeted updates this viewer is in the audience of, as a
   * JSON parameter for VISIBLE. Rules are checked here, not in SQL: attributes
   * are never stored. Unreadable rules match no one.
   */
  private allowed(projectIds: number | number[], viewer: Viewer, now: number): string {
    const rows = this.db.prepare(`SELECT e.id, e.audience FROM entries e WHERE ${IN_PROJECTS} AND e.audience IS NOT NULL AND ${LIVE}`)
      .all(ids(projectIds), now, now) as { id: number; audience: string }[];
    return JSON.stringify(rows.filter((r) => viewer === "all" || inAudience(readAudience(r.audience), viewer.attributes)).map((r) => r.id));
  }

  /**
   * Live entries (published, past their date, not ended, and for this viewer)
   * with this user's seen/opened state; pinned first. With several projects,
   * each entry says which it's from.
   */
  feed(projectIds: number | number[], userKey: string | null, limit: number, viewer: Viewer = { attributes: {} }, now = Date.now()): FeedEntry[] {
    const several = Array.isArray(projectIds);
    const rows = this.db.prepare(`
      SELECT e.id, e.title, e.summary, e.body_html, e.category, e.published_at, e.pinned, e.cta_label, e.cta_url,
        p.slug AS project_slug, p.name AS project_name,
        CASE WHEN e.quiet = 1 THEN 1 ELSE COALESCE(v.seen_at >= COALESCE(e.shown_again_at, 0), 0) END AS seen,
        COALESCE(v.opened_at >= COALESCE(e.shown_again_at, 0), 0) AS opened
      FROM entries e JOIN projects p ON p.id = e.project_id
      LEFT JOIN entry_views v ON v.entry_id = e.id AND v.user_key = ?
      WHERE ${IN_PROJECTS} AND ${LIVE} AND ${VISIBLE}
      ORDER BY e.pinned DESC, e.published_at DESC, e.id DESC LIMIT ?`)
      .all(userKey ?? "", ids(projectIds), now, now, this.allowed(projectIds, viewer, now), limit) as unknown as (Omit<FeedEntry, "seen" | "opened" | "pinned" | "cta" | "project"> & {
        seen: number; opened: number; pinned: number; cta_label: string | null; cta_url: string | null; project_slug: string; project_name: string;
      })[];
    return rows.map(({ cta_label, cta_url, project_slug, project_name, ...r }) => ({
      ...r, seen: r.seen === 1, opened: r.opened === 1, pinned: r.pinned === 1,
      ...(cta_url ? { cta: { label: cta_label ?? "", url: cta_url } } : {}),
      ...(several ? { project: { slug: project_slug, name: project_name } } : {}),
    }));
  }

  /**
   * A page of live entries for everyone, for the public changelog and RSS,
   * pinned first, and how many there are. Targeted updates are never public.
   */
  publicList(projectIds: number | number[], limit: number, offset = 0, opts: { pinnedFirst?: boolean } = {}, now = Date.now()): { entries: PublicEntry[]; total: number } {
    const entries = this.db.prepare(`
      SELECT e.id, e.title, e.summary, e.body_html, e.category, e.published_at, e.pinned, e.cta_label, e.cta_url,
        p.slug AS project_slug, p.name AS project_name
      FROM entries e JOIN projects p ON p.id = e.project_id WHERE ${IN_PROJECTS} AND ${LIVE} AND e.audience IS NULL
      ORDER BY ${opts.pinnedFirst === false ? "" : "e.pinned DESC, "}e.published_at DESC, e.id DESC LIMIT ? OFFSET ?`)
      .all(ids(projectIds), now, now, limit, offset) as unknown as (Omit<PublicEntry, "pinned"> & { pinned: number })[];
    const { n } = this.db.prepare(`SELECT COUNT(*) AS n FROM entries e WHERE ${IN_PROJECTS} AND ${LIVE} AND e.audience IS NULL`)
      .get(ids(projectIds), now, now) as { n: number };
    return { entries: entries.map((e) => ({ ...e, pinned: e.pinned === 1 })), total: n };
  }

  /** One live entry for everyone, for its public page. */
  publicEntry(projectIds: number | number[], id: number, now = Date.now()): PublicEntry | undefined {
    const e = this.db.prepare(`
      SELECT e.id, e.title, e.summary, e.body_html, e.category, e.published_at, e.pinned, e.cta_label, e.cta_url,
        p.slug AS project_slug, p.name AS project_name
      FROM entries e JOIN projects p ON p.id = e.project_id WHERE ${IN_PROJECTS} AND e.id = ? AND ${LIVE} AND e.audience IS NULL`)
      .get(ids(projectIds), id, now, now) as (Omit<PublicEntry, "pinned"> & { pinned: number }) | undefined;
    return e && { ...e, pinned: e.pinned === 1 };
  }

  /**
   * Puts each entry in the best language for these preferences (in order)
   * that its project has and it has a translation in; others stay as written.
   * A translation's empty summary or body keeps the original's; its button
   * text, if empty, is the language's default (the widget's "Learn more").
   */
  translate<T extends { id: number; title: string; summary: string; body_html: string }>(list: T[], requested: readonly string[],
    button: (e: T, label: string | null) => T = (e) => e): T[] {
    if (list.length === 0 || requested.length === 0) return list;
    const rows = this.db.prepare(`
      SELECT t.entry_id, t.locale, t.title, t.summary, t.body_md, t.body_html, t.cta_label, p.language, p.languages
      FROM entry_translations t JOIN entries e ON e.id = t.entry_id JOIN projects p ON p.id = e.project_id
      WHERE t.entry_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(list.map((e) => e.id))) as unknown as
      { entry_id: number; locale: string; title: string; summary: string; body_md: string; body_html: string; cta_label: string | null; language: string; languages: string }[];
    if (rows.length === 0) return list;
    const byEntry = new Map<number, typeof rows>();
    for (const r of rows) byEntry.set(r.entry_id, [...(byEntry.get(r.entry_id) ?? []), r]);
    return list.map((e) => {
      const ts = byEntry.get(e.id);
      if (!ts) return e;
      let langs: string[] = [];
      try { langs = (JSON.parse(ts[0]!.languages) as unknown[]).map(normalizeLocale).filter((l): l is string => !!l); } catch { /* none */ }
      const offered = ts.filter((t) => langs.includes(t.locale));
      const pick = pickLocale(requested, [normalizeLocale(ts[0]!.language) ?? "en", ...offered.map((t) => t.locale)]);
      const t = offered.find((x) => x.locale === pick);
      if (!t) return e;
      return button({ ...e, title: t.title, summary: t.summary || e.summary, body_html: t.body_md.trim() ? t.body_html : e.body_html }, t.cta_label);
    });
  }

  /**
   * Records views. Only ids that are live, published entries of these
   * projects, and for this viewer, are accepted, so a caller can't write rows
   * for drafts, other projects or updates meant for others.
   * `ids === "all"` marks every such entry. A view from before an update was
   * shown again is renewed; an earlier "opened" is kept for the statistics
   * until it's opened again.
   */
  markViewed(projectIds: number | number[], userKey: string, entryIds: number[] | "all", kind: ViewKind, viewer: Viewer = { attributes: {} }, now = Date.now()): number {
    const opened = kind === "opened" ? now : null;
    const clicked = kind === "clicked" ? now : null;
    let filter = "";
    const params: (number | string | null)[] = [userKey, now, opened, clicked, ids(projectIds), now, now, this.allowed(projectIds, viewer, now)];
    if (entryIds !== "all") {
      if (entryIds.length === 0) return 0;
      filter = ` AND e.id IN (${entryIds.map(() => "?").join(",")})`;
      params.push(...entryIds);
    }
    const r = this.db.prepare(`
      INSERT INTO entry_views (entry_id, project_id, user_key, seen_at, opened_at, clicked_at)
      SELECT e.id, e.project_id, ?, ?, ?, ? FROM entries e
      WHERE ${IN_PROJECTS} AND ${LIVE} AND ${VISIBLE}${filter}
      ON CONFLICT (entry_id, user_key) DO UPDATE SET
        clicked_at = COALESCE(entry_views.clicked_at, excluded.clicked_at),
        seen_at = CASE WHEN entry_views.seen_at < COALESCE((SELECT shown_again_at FROM entries WHERE id = excluded.entry_id), 0)
          THEN excluded.seen_at ELSE entry_views.seen_at END,
        opened_at = CASE WHEN excluded.opened_at IS NOT NULL
            AND (entry_views.opened_at IS NULL OR entry_views.opened_at < COALESCE((SELECT shown_again_at FROM entries WHERE id = excluded.entry_id), 0))
          THEN excluded.opened_at ELSE entry_views.opened_at END`)
      .run(...params);
    return Number(r.changes);
  }
}
