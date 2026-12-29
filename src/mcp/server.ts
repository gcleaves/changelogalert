import type { TenantLimits } from "../extensions.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { exportFile } from "../content/exchange.js";
import { plainText, renderMarkdown } from "../content/markdown.js";
import { CATEGORIES, CATEGORY_CASES, UNREAD_CORNERS, UNREAD_RINGS, UNREAD_SIZES, UNREAD_STYLES, CATEGORY_SHAPES, CATEGORY_STYLES, LabelsSchema, POSITIONS, SCHEMES, ThemeSchema, validateCustomCss } from "../content/style.js";
import { entryProblems, extraProblems, LIMITS, MAX_EXTERNAL_REF, NameSchema, parseOrigins, RELEASE_RE, RELEASE_RULE, SlugSchema } from "../content/validate.js";
import type { Admin } from "../repo/admins.js";
import type { TokenScope } from "../repo/apiTokens.js";
import type { Entry, EntryRepo } from "../repo/entries.js";
import type { Project, ProjectRepo } from "../repo/projects.js";
import type { CollectionRepo } from "../repo/collections.js";
import { LabelTextsSchema, MAX_LANGUAGES, normalizeLocale, parseLanguages, relabel } from "../content/i18n.js";
import { cleanTranslation, translationInput, translationProblems } from "../content/translations.js";
import { AUDIENCE_LIMITS, audienceForApi, audienceJson, OPS, parseAudience, readAudience, type Audience } from "../content/audience.js";

export interface McpContext {
  admin: Admin;
  /**
   * read: only the read tools are offered. draft: also creating and editing
   * drafts, never publishing (for AI agents and CI). write: everything.
   */
  access: TokenScope;
  /** The only projects this caller reaches (a token limited to some); null: all of the tenant's. */
  projectIds: readonly number[] | null;
  projects: ProjectRepo;
  collections: CollectionRepo;
  entries: EntryRepo;
  /** What the tenant's plan refuses (extensions.ts). */
  limits?: TenantLimits;
  /** This server's URL, for the widget script. */
  publicUrl: string;
  /** The tenant's dashboard, e.g. https://changelog.example.com/acme. */
  dashboardUrl: string;
  /** Called after each tool runs, for the audit log. */
  onToolCall?: (tool: string, ok: boolean) => void;
}

const INSTRUCTIONS = `Changelog Alert publishes product updates ("changes") to in-app widgets, one changelog per project.
- Refer to a project by its id or slug; list_projects shows both.
- New changes are drafts unless publish is true. Publish only when the user asks for it: a published change appears in every user's widget straight away (or at publish_at, if that is in the future).
- Write the description in Markdown. Raw HTML is shown as text, and images must be https URLs.
- A change can have an audience: rules on the attributes the host app sends about its users (plan, role, locale…). Then only matching users see it, and it never appears on the public page, in RSS or in webhook notifications. Without one, everyone sees it.
- A project can have other languages (get_project shows them). A change can then have translations; list_changes shows which are missing. Users whose language has none see the original.
- To avoid duplicates, give a change made from a pull request or issue its URL as external_ref: creating a second change with the same external_ref returns the first. list_changes can look one up by it.
- A change can name the release it ships in (release, e.g. v2.4). publish_release publishes a release's drafts together once it's deployed.
- Deleting projects, rotating keys and managing admins are only possible in the dashboard.`;
const DRAFT_ONLY = `
- This connection can only create and edit drafts. It can't publish, change published changes or edit projects: a person reviews and publishes the drafts in the dashboard.`;

const limitedTo = (slugs: string[]) => `
- This connection only reaches ${slugs.length ? `these projects: ${slugs.join(", ")}` : "projects that have since been deleted, so it can't do anything"}. Any others look as if they don't exist, and it can't create projects.`;

/**
 * A tool's failure, reported to the model rather than as a protocol error.
 * `status` is what the REST API answers with it.
 */
export class ToolError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 | 422 = 422) {
    super(message);
  }
}

/** One MCP tool, as the REST API calls it. */
export interface Operation {
  shape: z.ZodRawShape;
  run: (args: Record<string, unknown>) => unknown;
}

export const ReleaseName = z.string().trim().regex(RELEASE_RE, RELEASE_RULE)
  .describe("The release it ships in, e.g. v2.4.0 or 2026-12-19. publish_release publishes a release's drafts together once it's deployed.");
const ExternalRef = z.string().trim().min(1).max(MAX_EXTERNAL_REF)
  .describe("Where it comes from: the pull request or issue URL, or another id. Unique in the project.");

const ProjectRef = z.string().min(1).max(60).describe("Project id or slug, from list_projects.");
const LanguageTag = z.string().max(35);
const TranslationInputSchema = z.object({
  title: z.string().max(LIMITS.title).optional(),
  summary: z.string().max(LIMITS.summary).optional().describe("Empty: the original's summary is shown."),
  body_markdown: z.string().max(LIMITS.body).optional().describe("Empty: the original's description is shown."),
  button_text: z.string().max(LIMITS.ctaLabel).optional().describe("Empty: the language's default button text."),
});
/** A record keyed by language tags, with the tags in canonical form ("pt-br" → "pt-BR"); invalid tags are kept as given, to be refused. */
function normalizedKeys<T>(o: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [normalizeLocale(k) ?? k, v]));
}
const TranslationsInput = z.record(LanguageTag, TranslationInputSchema.nullable()).describe(
  "Translations by language tag (one of the project's languages, from get_project), e.g. {\"es\": {\"title\": \"…\", \"summary\": \"…\", \"body_markdown\": \"…\"}}. " +
  "Fields left out keep the saved translation's; null removes a language's translation. Users whose language has a translation see it; others see the original.");
const ChangeId = z.number().int().positive().describe("Change id, from list_changes.");
const When = z.iso.datetime({ offset: true }).describe("ISO 8601 date-time with a timezone, e.g. 2026-12-20T09:00:00Z. A future time schedules the change.");
const Category = z.enum(CATEGORIES).describe("new, improvement, fix or announcement.");
const RuleValue = z.union([z.string().max(AUDIENCE_LIMITS.value), z.number(), z.boolean()]);
const AudienceInput = z.object({
  match: z.enum(["all", "any"]).default("all").describe("all: a user must match every rule; any: at least one."),
  rules: z.array(z.object({
    attribute: z.string().max(40).describe("An attribute name the host app sends, e.g. plan, role, locale, seats, signed_up_at."),
    op: z.enum(OPS).describe("is, is_not, one_of, not_one_of, contains, not_contains, gt, gte, lt, lte (numbers or ISO dates), exists, missing. A user who doesn't send the attribute matches only missing."),
    value: z.union([RuleValue, z.array(RuleValue).max(AUDIENCE_LIMITS.values)]).optional().describe("A list for one_of and not_one_of; none for exists and missing. Text compares without case."),
  })).max(AUDIENCE_LIMITS.rules).describe("An empty list means everyone."),
}).describe("Who sees it. null: everyone.");

const ThemeInput = z.object({
  accentColor: z.string().optional().describe("#rrggbb"),
  backgroundColor: z.string().optional().describe("#rrggbb"),
  textColor: z.string().optional().describe("#rrggbb"),
  darkBackgroundColor: z.string().optional().describe("#rrggbb"),
  darkTextColor: z.string().optional().describe("#rrggbb"),
  fontFamily: z.string().optional().describe("A CSS font-family list using fonts the host page already has."),
  borderRadius: z.number().int().optional().describe("0–24 pixels."),
  position: z.enum(POSITIONS).optional(),
  colorScheme: z.enum(SCHEMES).optional(),
  zIndex: z.number().int().optional(),
  unreadStyle: z.enum(UNREAD_STYLES).optional().describe("Launcher and badge: count (the number of unread updates) or dot."),
  unreadColor: z.string().optional().describe("#rrggbb for the unread dot or number, or \"\" for the default (accent on the badge, white on the launcher)."),
  unreadSize: z.enum(UNREAD_SIZES).optional().describe("Size of the unread dot or number."),
  unreadRing: z.enum(UNREAD_RINGS).optional().describe("Badge: show or hide the outline around the unread indicator."),
  unreadRingColor: z.string().optional().describe("#rrggbb for the badge's outline, or \"\" for the widget's background colour."),
  unreadCorner: z.enum(UNREAD_CORNERS).optional().describe("Badge: which corner of the host element the indicator sits on."),
  unreadOffsetX: z.number().int().optional().describe("Badge: move the indicator right (negative: left), -24 to 24 pixels."),
  unreadOffsetY: z.number().int().optional().describe("Badge: move the indicator down (negative: up), -24 to 24 pixels."),
  catNewColor: z.string().optional().describe("#rrggbb for the New category pill, or \"\" to use the accent colour."),
  catImprovementColor: z.string().optional().describe("#rrggbb for the Improved category pill."),
  catFixColor: z.string().optional().describe("#rrggbb for the Fixed category pill."),
  catAnnouncementColor: z.string().optional().describe("#rrggbb for the Announcement category pill."),
  categoryStyle: z.enum(CATEGORY_STYLES).optional().describe("Category pills: soft (tinted), solid, outline, or text (coloured text only)."),
  categoryShape: z.enum(CATEGORY_SHAPES).optional().describe("Category pill corners: round, rounded or square."),
  categoryCase: z.enum(CATEGORY_CASES).optional().describe("Category pill text: upper (capitals) or as-written."),
}).describe("Theme values to change; others keep their current value.");

const LabelsInput = z.object(
  Object.fromEntries(Object.keys(LabelsSchema.shape).map((k) => [k, z.string().max(60).optional()])) as Record<keyof typeof LabelsSchema.shape, z.ZodOptional<z.ZodString>>,
).describe("Widget texts to change (60 characters max each); others keep their current value.");

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function statusOf(e: Pick<Entry, "status" | "published_at">, now = Date.now()): "draft" | "scheduled" | "published" {
  if (e.status === "draft") return "draft";
  return (e.published_at ?? 0) > now ? "scheduled" : "published";
}

export function buildMcpServer(c: McpContext): McpServer {
  return build(c).server;
}

/** The tools this caller may use, by name, for the REST API. */
export function buildOperations(c: McpContext): Map<string, Operation> {
  return build(c).ops;
}

function build(c: McpContext): { server: McpServer; ops: Map<string, Operation> } {
  // Every tool finds its project through these two, so a limited token can't reach past its own.
  const reaches = (id: number) => c.projectIds === null || c.projectIds.includes(id);
  const projects = () => c.projects.list().filter((p) => reaches(p.id));
  const instructions = INSTRUCTIONS + (c.access === "draft" ? DRAFT_ONLY : "") + (c.projectIds ? limitedTo(projects().map((p) => p.slug)) : "");
  const server = new McpServer({ name: "changelog-alert", title: "Changelog Alert", version: "0.1.2" }, { instructions });
  const ops = new Map<string, Operation>();
  const done = () => ({ server, ops });
  const dashboard = (path: string) => `${c.dashboardUrl}${path}`;

  const project = (ref: string): Project => {
    const p = /^\d{1,12}$/.test(ref) ? c.projects.byId(Number(ref)) : c.projects.bySlug(ref.trim().toLowerCase());
    // The same answer for a project out of reach, so its existence doesn't show.
    if (!p || !reaches(p.id)) throw new ToolError(`No project "${ref}". Call list_projects to see the projects.`, 404);
    return p;
  };
  const change = (p: Project, id: number): Entry => {
    const e = c.entries.byId(p.id, id);
    if (!e) throw new ToolError(`Project ${p.slug} has no change ${id}. Call list_changes to see its changes.`, 404);
    return e;
  };

  const projectSummary = (p: Project & { entryCount?: number; publishedCount?: number }) => ({
    id: p.id, slug: p.slug, name: p.name,
    ...(p.entryCount !== undefined ? { changes: p.entryCount, published: p.publishedCount } : {}),
    dashboard_url: dashboard(`/projects/${p.id}`),
  });
  /** The project's other languages this change has no translation in. */
  const missingIn = (p: Project, translated: string[]) => p.languages.filter((l) => !translated.includes(l));
  const changeSummary = (p: Project, e: Entry & { seen_count?: number; opened_count?: number; clicked_count?: number; translated?: string }) => ({
    id: e.id, title: e.title, summary: e.summary, category: e.category, status: statusOf(e),
    ...(p.languages.length && e.translated !== undefined && missingIn(p, e.translated ? e.translated.split(",") : []).length
      ? { missing_translations: missingIn(p, e.translated ? e.translated.split(",") : []) } : {}),
    publish_at: iso(e.published_at), updated_at: iso(e.updated_at),
    ...(e.shown_again_at ? { shown_again_at: iso(e.shown_again_at) } : {}),
    ...(e.quiet ? { show_as_new: false } : {}),
    ...(e.pinned ? { pinned: true } : {}),
    ...(e.expires_at ? { ends_at: iso(e.expires_at) } : {}),
    ...(e.cta_url ? { button: { text: e.cta_label ?? "", link: e.cta_url } } : {}),
    ...(e.external_ref ? { external_ref: e.external_ref } : {}),
    ...(e.release ? { release: e.release } : {}),
    ...(e.audience ? { audience: (() => { const a = readAudience(e.audience); return a === "invalid" ? "unreadable: shown to no one" : audienceForApi(a); })() } : {}),
    ...(e.seen_count !== undefined ? { seen_by: e.seen_count, opened_by: e.opened_count } : {}),
    ...(e.clicked_count !== undefined && e.cta_url ? { clicked_by: e.clicked_count } : {}),
    dashboard_url: dashboard(`/projects/${p.id}/entries/${e.id}`),
  });
  const changeDetail = (p: Project, e: Entry) => {
    const ts = c.entries.translations(p.id, e.id);
    return {
      ...changeSummary(p, { ...e, translated: Object.keys(ts).join(",") }), body_markdown: e.body_md, project: p.slug, created_at: iso(e.created_at),
      ...(p.languages.length || Object.keys(ts).length ? {
        language: p.language,
        translations: Object.fromEntries(Object.entries(ts).map(([l, t]) => [l, {
          title: t.title, summary: t.summary, body_markdown: t.body_md, ...(t.cta_label ? { button_text: t.cta_label } : {}),
          ...(p.languages.includes(l) ? {} : { not_shown: "This language isn't one of the project's any more." }),
        }])),
      } : {}),
    };
  };
  /**
   * Checks and saves translations given to create_change or update_change,
   * merged with the saved ones. Throws before anything is stored.
   */
  const translationChanges = (p: Project, entryId: number | null, given: Record<string, z.infer<typeof TranslationInputSchema> | null> | undefined) => {
    if (!given) return () => {};
    const saved = entryId === null ? {} : c.entries.translations(p.id, entryId);
    const errors: string[] = [];
    const out: Record<string, ReturnType<typeof translationInput> | null> = {};
    for (const [tag, t] of Object.entries(given)) {
      const l = normalizeLocale(tag);
      if (!l || !p.languages.includes(l)) {
        errors.push(`${p.slug} has no language "${tag}"${p.languages.length ? ` (its languages: ${p.languages.join(", ")})` : ""}. Add it with update_project's languages first, if the user wants it.`);
        continue;
      }
      if (t === null) { out[l] = null; continue; }
      const cur = saved[l];
      const fields = cleanTranslation({
        title: t.title ?? cur?.title, summary: t.summary ?? cur?.summary, body_md: t.body_markdown ?? cur?.body_md, cta_label: t.button_text ?? cur?.cta_label ?? "",
      });
      if (!fields) { out[l] = null; continue; }
      errors.push(...translationProblems(l, fields));
      out[l] = translationInput(fields);
    }
    if (errors.length) fail(errors);
    return (id: number) => c.entries.setTranslations(p.id, id, out);
  };
  const projectDetail = (p: Project) => ({
    ...projectSummary(p),
    widget: {
      public_key: p.publicKey,
      script_url: `${c.publicUrl}/widget.js`,
      embed_instructions_url: dashboard(`/projects/${p.id}/embed`),
      allowed_origins: p.allowedOrigins,
      require_identity: p.requireIdentity,
    },
    theme: p.theme, labels: p.labels, custom_css: p.customCss,
    language: p.language, languages: p.languages,
    ...(Object.keys(p.labelTranslations).length ? { label_translations: p.labelTranslations } : {}),
    public_page: p.publicPage ? { url: dashboard(`/changelog/${p.slug}`), rss: dashboard(`/changelog/${p.slug}/rss.xml`) } : null,
    stats: c.entries.projectStats(p.id),
    settings_url: dashboard(`/projects/${p.id}/settings`),
  });

  /**
   * What clients are told about a tool, so they know when to ask the user
   * first. Every tool sets all four: app directories reject missing ones.
   * - destructiveHint: it overwrites or removes something, or reaches people in
   *   a way that can't be taken back. That it can be undone isn't enough for false.
   * - openWorldHint: it can change what the public sees (widgets, public page,
   *   RSS, webhooks), rather than only this account's own data.
   */
  type Annotations = { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  const READ: Annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  /** Registers a tool whose handler returns JSON, turning ToolError into an error result. */
  const tool = <S extends z.ZodRawShape>(name: string, title: string, description: string, shape: S, annotations: Annotations, run: (args: z.infer<z.ZodObject<S>>) => unknown) => {
    ops.set(name, { shape, run: run as Operation["run"] });
    server.registerTool(name, { title, description, inputSchema: shape, annotations: { title, ...annotations } }, (async (args: z.infer<z.ZodObject<S>>): Promise<CallToolResult> => {
      try {
        const out = run(args);
        c.onToolCall?.(name, true);
        return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
      } catch (err) {
        c.onToolCall?.(name, false);
        if (err instanceof ToolError) return { isError: true, content: [{ type: "text", text: err.message }] };
        throw err;
      }
    }) as never);
  };
  const fail = (errors: string[]) => { throw new ToolError(errors.join("\n")); };

  /* ------------------------------------------------------------- read -- */

  tool("list_projects", "List projects", "Lists every project (changelog) with its id, slug and number of changes.", {}, READ,
    () => ({ projects: projects().map(projectSummary) }));

  tool("get_project", "Get project", "A project's widget settings (allowed origins, theme, texts, languages, custom CSS), embed details and read statistics.",
    { project: ProjectRef }, READ,
    ({ project: ref }) => projectDetail(project(ref)));

  tool("list_changes", "List changes", "Lists a project's changes, newest first, with status (draft, scheduled or published) and how many users have seen and opened each.",
    {
      project: ProjectRef,
      status: z.enum(["all", "draft", "scheduled", "published"]).default("all").describe("Only changes with this status."),
      external_ref: ExternalRef.optional().describe("Only the change with this external_ref, e.g. a pull request's URL."),
      release: ReleaseName.optional().describe("Only changes of this release."),
      limit: z.number().int().min(1).max(200).default(50),
    },
    READ,
    ({ project: ref, status, external_ref, release, limit }) => {
      const p = project(ref);
      const all = c.entries.listForAdmin(p.id).filter((e) => (status === "all" || statusOf(e) === status)
        && (external_ref === undefined || e.external_ref === external_ref) && (release === undefined || e.release === release));
      return { project: p.slug, total: all.length, changes: all.slice(0, limit).map((e) => changeSummary(p, e)) };
    });

  tool("list_collections", "List collections", "Lists collections: widgets that show several projects' changes in one list. Each has its own key; manage them in the dashboard.", {}, READ,
    () => {
      const slugs = new Map(projects().map((p) => [p.id, p.slug]));
      // A limited token sees a collection only when it reaches everything in it.
      const visible = c.collections.list().filter((x) => c.projectIds === null || (x.projectIds.length > 0 && x.projectIds.every(reaches)));
      return {
        collections: visible.map((x) => ({
          id: x.id, slug: x.slug, name: x.name, projects: x.projectIds.map((id) => slugs.get(id)).filter(Boolean),
          public_key: x.publicKey, public_page: x.publicPage ? { url: dashboard(`/changelog/${x.slug}`), rss: dashboard(`/changelog/${x.slug}/rss.xml`) } : null,
          dashboard_url: dashboard(`/collections/${x.id}`),
        })),
      };
    });

  tool("get_change", "Get change", "One change in full, including its Markdown description and its translations.",
    { project: ProjectRef, change_id: ChangeId }, READ,
    ({ project: ref, change_id }) => { const p = project(ref); return changeDetail(p, change(p, change_id)); });

  /**
   * REST only (GET /projects/:project/export): the dashboard's export file,
   * every change with its translations. Too big for a model's context, so
   * it's no MCP tool.
   */
  ops.set("export_changes", {
    shape: { project: ProjectRef },
    run: ({ project: ref }) => {
      const p = project(String(ref));
      return exportFile(p, c.entries.listForAdmin(p.id), Date.now(), (id) => c.entries.translations(p.id, id));
    },
  });

  if (c.access === "read") return done();
  const draftOnly = c.access === "draft";

  /* ------------------------------------------------------------ write -- */

  /** Button, pin and end date: the same for create_change and update_change. */
  const EXTRAS = {
    pinned: z.boolean().optional().describe("true: listed first, before newer changes."),
    ends_at: When.nullable().optional().describe("When it stops showing in widgets, the public page and RSS (for time-limited news). null clears it."),
    button_text: z.string().max(LIMITS.ctaLabel).nullable().optional().describe(`Text of a button shown with the change, ${LIMITS.ctaLabel} characters max; empty uses the project's default ("Learn more").`),
    button_link: z.string().max(LIMITS.ctaUrl).nullable().optional().describe("Where the button goes: https://… or a path in the host app such as /settings. null removes the button."),
    audience: AudienceInput.nullable().optional(),
  };
  /** Checks and resolves them against the change's current values. */
  const extras = (a: { ends_at?: string | null; button_text?: string | null; button_link?: string | null; audience?: unknown },
    cur: { cta_label: string | null; cta_url: string | null; expires_at: number | null; audience?: string | null }, publishedAt: number) => {
    const cta_url = a.button_link === undefined ? cur.cta_url ?? "" : (a.button_link ?? "").trim();
    const cta_label = a.button_text === undefined ? (a.button_link === null ? "" : cur.cta_label ?? "") : plainText(a.button_text ?? "");
    const expires_at = a.ends_at === undefined ? cur.expires_at : a.ends_at === null ? null : Date.parse(a.ends_at);
    const errors = extraProblems({ ctaLabel: cta_label, ctaUrl: cta_url, publishedAt, expiresAt: expires_at });
    let audience: Audience | null | undefined;
    if (a.audience !== undefined) {
      const parsed = parseAudience(a.audience);
      errors.push(...parsed.errors);
      audience = parsed.audience;
      // A new or changed audience needs a plan that has them; one already saved can stay.
      const refused = parsed.audience && audienceJson(parsed.audience) !== (cur.audience ?? null) ? c.limits?.refuse("audiences") : undefined;
      if (refused) errors.push(refused);
    }
    if (errors.length) fail(errors);
    return { cta_label: cta_url ? cta_label || null : null, cta_url: cta_url || null, expires_at, audience };
  };

  tool("create_change", "Create change", "Writes a new change for a project. It's a draft unless publish is true.",
    {
      project: ProjectRef,
      title: z.string().max(LIMITS.title).describe(`Headline, ${LIMITS.title} characters max.`),
      summary: z.string().max(LIMITS.summary).default("").describe(`One or two sentences shown in the list, ${LIMITS.summary} characters max.`),
      body_markdown: z.string().max(LIMITS.body).default("").describe("Full description in Markdown, shown when the user expands the change."),
      category: Category.default("new"),
      publish: z.boolean().default(false).describe("Publish now (or at publish_at). Leave false to save a draft."),
      publish_at: When.optional(),
      show_as_new: z.boolean().default(true).describe("false for a past change added after the fact: it's listed at its date (use a past publish_at) but never counts as unread or pops up as new."),
      ...EXTRAS,
      translations: TranslationsInput.optional(),
      external_ref: ExternalRef.optional().describe("Where it comes from: the pull request or issue URL, or another id. If a change of this project already has it, that change is returned (already_existed: true) and nothing is created."),
      release: ReleaseName.optional(),
    },
    { readOnlyHint: false, destructiveHint: !draftOnly, idempotentHint: false, openWorldHint: !draftOnly },
    (a) => {
      const p = project(a.project);
      if (draftOnly && (a.publish || a.publish_at)) throw new ToolError("This connection can only save drafts: leave publish and publish_at out. A person publishes it from the dashboard.", 403);
      if (a.external_ref) {
        const existing = c.entries.byExternalRef(p.id, a.external_ref);
        if (existing) return { ...changeDetail(p, existing), already_existed: true };
      }
      const title = plainText(a.title), summary = plainText(a.summary), body_md = a.body_markdown.replace(/\r\n/g, "\n");
      const errors = entryProblems(title, summary, body_md);
      if (errors.length) fail(errors);
      const published_at = a.publish_at ? Date.parse(a.publish_at) : a.publish ? Date.now() : null;
      const x = extras(a, { cta_label: null, cta_url: null, expires_at: null }, published_at ?? Date.now());
      const saveTranslations = translationChanges(p, null, a.translations);
      const id = c.entries.create(p.id, c.admin.id, {
        title, summary, body_md, body_html: renderMarkdown(body_md), category: a.category,
        status: a.publish ? "published" : "draft", published_at, quiet: !a.show_as_new, pinned: a.pinned ?? false, ...x,
        external_ref: a.external_ref ?? null, release: a.release ?? null,
      });
      saveTranslations(id);
      return changeDetail(p, change(p, id));
    });

  tool("update_change", "Edit change", draftOnly
    ? "Edits a draft's text, translations, category, button, pin, end date, audience, reference or release. This connection can't edit published or scheduled changes."
    : "Edits a change's text, translations, category, button, pin, end date, audience, reference, release or whether it shows as new. Its status doesn't change: use publish_change or unpublish_change for that. A published change is updated in users' widgets straight away.",
    {
      project: ProjectRef,
      change_id: ChangeId,
      title: z.string().max(LIMITS.title).optional(),
      summary: z.string().max(LIMITS.summary).optional(),
      body_markdown: z.string().max(LIMITS.body).optional(),
      category: Category.optional(),
      show_as_new: z.boolean().optional().describe("false: never shown as new. true: shows as new to users who haven't seen it."),
      ...EXTRAS,
      translations: TranslationsInput.optional(),
      external_ref: ExternalRef.nullable().optional().describe("Where it comes from, unique in the project. null clears it."),
      release: ReleaseName.nullable().optional().describe("The release it ships in. null clears it."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: !draftOnly },
    (a) => {
      const p = project(a.project);
      const e = change(p, a.change_id);
      if (draftOnly && e.status !== "draft") throw new ToolError(`Change ${e.id} is ${statusOf(e)}: this connection can only edit drafts.`, 403);
      if (a.external_ref) {
        const other = c.entries.byExternalRef(p.id, a.external_ref);
        if (other && other.id !== e.id) throw new ToolError(`Change ${other.id} already has this external_ref.`, 409);
      }
      const title = a.title === undefined ? e.title : plainText(a.title);
      const summary = a.summary === undefined ? e.summary : plainText(a.summary);
      const body_md = a.body_markdown === undefined ? e.body_md : a.body_markdown.replace(/\r\n/g, "\n");
      const errors = entryProblems(title, summary, body_md);
      if (errors.length) fail(errors);
      const x = extras(a, e, e.published_at ?? Date.now());
      const saveTranslations = translationChanges(p, e.id, a.translations);
      c.entries.update(p.id, e.id, {
        title, summary, body_md, body_html: renderMarkdown(body_md), category: a.category ?? e.category,
        status: e.status, published_at: e.published_at, quiet: a.show_as_new === undefined ? undefined : !a.show_as_new,
        pinned: a.pinned, ...x, external_ref: a.external_ref, release: a.release,
      });
      saveTranslations(e.id);
      return changeDetail(p, change(p, e.id));
    });

  // Draft tokens stop here: everything below publishes, removes or changes what users see.
  if (draftOnly) return done();

  tool("publish_change", "Publish change", "Publishes a change so it appears in users' widgets, now or at publish_at.",
    { project: ProjectRef, change_id: ChangeId, publish_at: When.optional() },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    (a) => {
      const p = project(a.project);
      const e = change(p, a.change_id);
      const published_at = a.publish_at ? Date.parse(a.publish_at) : e.status === "published" ? e.published_at : Date.now();
      c.entries.update(p.id, e.id, { ...e, audience: undefined, status: "published", published_at });
      return changeDetail(p, change(p, e.id));
    });

  tool("publish_release", "Publish release", "Publishes every draft of a release at once, for when that release is deployed. Drafts dated in the past keep their date; the others go live now. Published changes are left as they are, so calling it again does nothing more.",
    { project: ProjectRef, release: ReleaseName },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    (a) => {
      const p = project(a.project);
      const published = c.entries.publishRelease(p.id, a.release);
      const rest = c.entries.listForAdmin(p.id).filter((e) => e.release === a.release && !published.some((x) => x.id === e.id));
      return {
        project: p.slug, release: a.release,
        published: published.map((e) => ({ id: e.id, title: e.title })),
        ...(rest.length ? { already_published: rest.map((e) => ({ id: e.id, title: e.title, status: statusOf(e) })) } : {}),
      };
    });

  tool("unpublish_change", "Unpublish change", "Turns a published or scheduled change back into a draft, removing it from users' widgets.",
    { project: ProjectRef, change_id: ChangeId },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    (a) => {
      const p = project(a.project);
      const e = change(p, a.change_id);
      c.entries.update(p.id, e.id, { ...e, audience: undefined, status: "draft" });
      return changeDetail(p, change(p, e.id));
    });

  tool("show_change_again", "Show change again", "Makes a published change unread for every user again, including those who already saw it, so their widgets show it as new. A change with show_as_new false is announced this way. Seen and opened counts are kept. Only when the user asks for it.",
    { project: ProjectRef, change_id: ChangeId },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    (a) => {
      const p = project(a.project);
      const e = change(p, a.change_id);
      if (!c.entries.showAgain(p.id, e.id)) throw new ToolError("Only a published change that is already live can be shown again. Publish it first.");
      return changeDetail(p, change(p, e.id));
    });

  tool("delete_change", "Delete change", "Deletes a change and its read statistics for good. Prefer unpublish_change if it may be needed again.",
    { project: ProjectRef, change_id: ChangeId },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    (a) => {
      const p = project(a.project);
      const e = change(p, a.change_id);
      c.entries.delete(p.id, e.id);
      return { deleted: { id: e.id, title: e.title }, project: p.slug };
    });

  // A new project would be out of a limited token's reach.
  if (c.projectIds === null) tool("create_project", "Create project", "Creates a project (a separate changelog with its own widget). Add allowed origins with update_project before embedding it.",
    { name: z.string().max(80), slug: z.string().max(48).describe("2–48 lowercase letters, digits or hyphens; used to refer to the project.") },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    (a) => {
      const name = NameSchema.safeParse(a.name), slug = SlugSchema.safeParse(a.slug);
      const errors = [...(name.success ? [] : [name.error.issues[0]!.message]), ...(slug.success ? [] : [slug.error.issues[0]!.message])];
      if (slug.success && c.projects.slugTaken(slug.data)) errors.push("That slug is already used by another project or collection.");
      const refused = c.limits?.refuse("project.create");
      if (refused) errors.push(refused);
      if (errors.length || !name.success || !slug.success) return fail(errors);
      return projectDetail(c.projects.byId(c.projects.create(name.data, slug.data))!);
    });

  tool("update_project", "Update project settings", "Changes a project's name, slug, allowed origins, identity requirement, public page, theme, widget texts, languages or custom CSS. Only the fields given change.",
    {
      project: ProjectRef,
      name: z.string().max(80).optional(),
      slug: z.string().max(48).optional(),
      allowed_origins: z.array(z.string().max(300)).max(LIMITS.origins).optional()
        .describe("Replaces the list of sites that may load the widget, e.g. [\"https://app.example.com\", \"https://*.example.com\"]."),
      require_identity: z.boolean().optional().describe("Only accept users identified with a server-signed hash."),
      public_page: z.boolean().optional().describe("A public changelog page and RSS feed of the live changes, readable by anyone with the link. Only turn it on when the user asks."),
      theme: ThemeInput.optional(),
      labels: LabelsInput.optional(),
      custom_css: z.string().optional().describe("Replaces the custom CSS applied inside the widget. url(), @import and @font-face are refused."),
      language: LanguageTag.optional().describe("The language the changes are written in, e.g. en, es or pt-BR. Widget texts still at the old language's defaults switch to the new one's."),
      languages: z.array(LanguageTag).max(MAX_LANGUAGES).optional().describe("Replaces the project's other languages: each can have a translation of every change and its own widget texts. Removing one hides its translations (they're kept)."),
      label_translations: z.record(LanguageTag, LabelsInput.nullable()).optional().describe("Widget texts per other language, changing only the ones given from the built-in ones (empty text: back to built in); null: all built in."),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    (a) => {
      const p = project(a.project);
      const errors: string[] = [];
      const name = NameSchema.safeParse(a.name ?? p.name);
      if (!name.success) errors.push(name.error.issues[0]!.message);
      const slug = SlugSchema.safeParse(a.slug ?? p.slug);
      if (!slug.success) errors.push(slug.error.issues[0]!.message);
      else if (c.projects.slugTaken(slug.data, p.id)) errors.push("That slug is already used by another project or collection.");
      const origins = a.allowed_origins ? parseOrigins(a.allowed_origins.map((s) => s.trim()).filter(Boolean)) : { origins: p.allowedOrigins, errors: [] };
      errors.push(...origins.errors);
      const theme = ThemeSchema.safeParse({ ...p.theme, ...a.theme });
      if (!theme.success) for (const i of theme.error.issues) errors.push(`theme.${i.path.join(".")}: ${i.message}`);
      const labels = LabelsSchema.safeParse({ ...p.labels, ...a.labels });
      if (!labels.success) for (const i of labels.error.issues) errors.push(`labels.${i.path.join(".")}: ${i.message}`);
      const langs = parseLanguages(a.language ?? p.language, a.languages ?? p.languages);
      errors.push(...langs.errors);
      if (langs.languages.some((l) => !p.languages.includes(l))) {
        const refused = c.limits?.refuse("languages");
        if (refused) errors.push(`languages: ${refused}`);
      }
      const labelTranslations: Record<string, Partial<typeof p.labels>> = {};
      for (const [l, texts] of Object.entries({ ...p.labelTranslations, ...normalizedKeys(a.label_translations ?? {}) })) {
        if (texts === null) continue;
        if (!langs.languages.includes(l)) {
          if (a.label_translations && Object.keys(normalizedKeys(a.label_translations)).includes(l)) errors.push(`label_translations: ${l} isn't one of the project's languages (${langs.languages.join(", ") || "none"}).`);
          continue;
        }
        const merged = Object.fromEntries(Object.entries({ ...p.labelTranslations[l], ...texts }).map(([k, v]) => [k, typeof v === "string" ? v.trim() : v]).filter(([, v]) => v !== ""));
        const ok = LabelTextsSchema.safeParse(merged);
        if (!ok.success) for (const i of ok.error.issues) errors.push(`label_translations.${l}.${i.path.join(".")}: ${i.message}`);
        else if (Object.keys(ok.data).length) labelTranslations[l] = ok.data as Partial<typeof p.labels>;
      }
      const css = validateCustomCss(a.custom_css ?? p.customCss);
      if (!css.ok) errors.push(...css.errors.map((e) => `custom_css: ${e}`));
      else if (css.css !== p.customCss && css.css.trim()) {
        const refused = c.limits?.refuse("customCss");
        if (refused) errors.push(`custom_css: ${refused}`);
      }
      if (errors.length || !name.success || !slug.success || !theme.success || !labels.success || !css.ok) return fail(errors);
      c.projects.update(p.id, {
        name: name.data, slug: slug.data, requireIdentity: a.require_identity ?? p.requireIdentity,
        allowedOrigins: origins.origins, theme: theme.data, labels: relabel(labels.data, p.language, langs.language), customCss: css.css, publicPage: a.public_page,
        language: langs.language, languages: langs.languages, labelTranslations,
      });
      return projectDetail(c.projects.byId(p.id)!);
    });

  return done();
}
