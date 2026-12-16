import { transaction, type DB } from "../db.js";
import type { Category } from "../content/style.js";
import { audienceJson, inAudience, readAudience, type Attributes, type Audience } from "../content/audience.js";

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
}
export interface EntryWithStats extends Entry { seen_count: number; opened_count: number; clicked_count: number }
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
        (SELECT COUNT(*) FROM entry_views v WHERE v.entry_id = e.id AND v.clicked_at IS NOT NULL) AS clicked_count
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
        cta_label, cta_url, pinned, expires_at, audience, author_id, created_at, updated_at)
      SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM projects WHERE id = ? AND tenant_id = ?`)
      .run(e.title, e.summary, e.body_md, e.body_html, e.category, e.status, e.published_at, flag(e.quiet),
        e.cta_url ? e.cta_label ?? null : null, e.cta_url ?? null, flag(e.pinned), e.expires_at ?? null, storedAudience(e.audience),
        authorId, now, now, projectId, this.tenantId);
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
        published_at = ?, quiet = ?, cta_label = ?, cta_url = ?, pinned = ?, expires_at = ?, audience = ?, updated_at = ?
      WHERE project_id = ? AND id = ? AND ${OWN_PROJECT}`)
      .run(e.title, e.summary, e.body_md, e.body_html, e.category, e.status, e.published_at, flag(keep("quiet")),
        ctaUrl ? keep("cta_label") ?? null : null, ctaUrl, flag(keep("pinned")), keep("expires_at") ?? null, audience,
        Date.now(), projectId, id, this.tenantId);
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

  /** Stores imported entries all at once: if one fails, none are kept. Oldest first, so ids follow dates. */
  importMany(projectId: number, authorId: number | null, items: EntryInput[]): number {
    const sorted = [...items].sort((a, b) => (a.published_at ?? Infinity) - (b.published_at ?? Infinity));
    // Imports are history: they never trigger publish notifications.
    const notified = this.db.prepare("UPDATE entries SET notified_at = ? WHERE id = ?");
    return transaction(this.db, () => {
      for (const e of sorted) notified.run(Date.now(), this.create(projectId, authorId, e));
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
