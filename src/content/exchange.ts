import { z } from "zod";
import { CATEGORIES, type Category } from "./style.js";
import { plainText } from "./markdown.js";
import { entryProblems, extraProblems, MAX_EXTERNAL_REF, RELEASE_RE, RELEASE_RULE } from "./validate.js";
import type { Entry, Translation, TranslationInput } from "../repo/entries.js";
import { normalizeLocale } from "./i18n.js";
import { cleanTranslation, translationInput, translationProblems } from "./translations.js";
import { audienceForApi, parseAudience, readAudience, type Audience } from "./audience.js";

/**
 * The file format for exporting and importing a project's updates. It holds
 * the text and dates only: no ids, read statistics or rendered HTML (imports
 * render the Markdown again, so a file can't carry HTML past the sanitizer).
 */
export const EXPORT_FORMAT = "changelog-alert/updates";
export const EXPORT_VERSION = 1;
/** The most updates one import takes. */
export const MAX_IMPORT = 1000;
/** Request size for an import, file included. */
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

export interface ExportedUpdate {
  title: string;
  summary: string;
  body_markdown: string;
  category: Category;
  status: "draft" | "published";
  /** ISO 8601, or null for a draft that was never given a date. */
  published_at: string | null;
  /** Present and true for an update that never shows as new. */
  quiet?: true;
  pinned?: true;
  /** ISO 8601: no longer shown from then. */
  ends_at?: string;
  cta?: { label: string; url: string };
  /** Who it's for: rules on the host app's user attributes. Absent: everyone. */
  audience?: ReturnType<typeof audienceForApi>;
  /** By language tag. Empty summary or description: the original's. */
  translations?: Record<string, ExportedTranslation>;
  /** Where it came from, such as a pull request's URL. */
  external_ref?: string;
  /** The release it ships in. */
  release?: string;
}

export interface ExportedTranslation { title: string; summary: string; body_markdown: string; button_text?: string }

export interface ExportFile {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  exported_at: string;
  project: { name: string; slug: string };
  updates: ExportedUpdate[];
}

export function exportFile(project: { name: string; slug: string }, entries: Entry[], now = Date.now(),
  translations: (entryId: number) => Record<string, Translation> = () => ({})): ExportFile {
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exported_at: new Date(now).toISOString(),
    project: { name: project.name, slug: project.slug },
    updates: entries.map((e) => ({
      title: e.title,
      summary: e.summary,
      body_markdown: e.body_md,
      category: e.category,
      status: e.status,
      published_at: e.published_at === null ? null : new Date(e.published_at).toISOString(),
      ...(e.quiet ? { quiet: true as const } : {}),
      ...(e.pinned ? { pinned: true as const } : {}),
      ...(e.expires_at ? { ends_at: new Date(e.expires_at).toISOString() } : {}),
      ...(e.cta_url ? { cta: { label: e.cta_label ?? "", url: e.cta_url } } : {}),
      ...audienceField(e.audience),
      ...(e.external_ref ? { external_ref: e.external_ref } : {}),
      ...(e.release ? { release: e.release } : {}),
      ...translationsField(translations(e.id)),
    })),
  };
}

function translationsField(ts: Record<string, Translation>): { translations?: Record<string, ExportedTranslation> } {
  const entries = Object.entries(ts);
  if (!entries.length) return {};
  return { translations: Object.fromEntries(entries.map(([l, t]) => [l, {
    title: t.title, summary: t.summary, body_markdown: t.body_md, ...(t.cta_label ? { button_text: t.cta_label } : {}),
  }])) };
}

/** Unreadable rules are exported as matching no one, never as everyone. */
function audienceField(json: string | null): { audience?: ReturnType<typeof audienceForApi> } {
  const a = readAudience(json);
  if (a === null) return {};
  return { audience: a === "invalid" ? { match: "all", rules: [{ attribute: "unreadable_audience", op: "exists" }] } : audienceForApi(a) };
}

/** A download name like "demo-app-updates-2026-12-14.json" (the slug is already [a-z0-9-]). */
export function exportFileName(slug: string, now = Date.now()): string {
  return `${slug}-updates-${new Date(now).toISOString().slice(0, 10)}.json`;
}

const UpdateSchema = z.object({
  title: z.string().max(10_000),
  summary: z.string().max(10_000).default(""),
  body_markdown: z.string().max(100_000).default(""),
  category: z.enum(CATEGORIES).default("new"),
  status: z.enum(["draft", "published"]).default("draft"),
  published_at: z.iso.datetime({ offset: true }).nullable().default(null),
  quiet: z.boolean().default(false),
  pinned: z.boolean().default(false),
  ends_at: z.iso.datetime({ offset: true }).nullable().default(null),
  cta: z.object({ label: z.string().max(1000).default(""), url: z.string().max(10_000) }).nullable().default(null),
  audience: z.unknown().optional(),
  external_ref: z.string().trim().max(MAX_EXTERNAL_REF).nullable().default(null),
  release: z.string().trim().max(60).nullable().default(null),
  translations: z.record(z.string().max(35), z.object({
    title: z.string().max(10_000).default(""),
    summary: z.string().max(10_000).default(""),
    body_markdown: z.string().max(100_000).default(""),
    button_text: z.string().max(1000).default(""),
  })).optional(),
});

const FileSchema = z.object({
  format: z.literal(EXPORT_FORMAT),
  version: z.literal(EXPORT_VERSION),
  updates: z.array(z.unknown()),
});

/** Why a file as a whole can't be imported, if it can't. */
function fileProblem(raw: unknown): string | null {
  const file = FileSchema.safeParse(raw);
  if (!file.success) {
    const v = (raw as { format?: unknown; version?: unknown } | null)?.version;
    const ours = (raw as { format?: unknown } | null)?.format === EXPORT_FORMAT;
    return ours && typeof v === "number" && v > EXPORT_VERSION
      ? "This export file is from a newer version of Changelog Alert."
      : "This isn't a Changelog Alert export file.";
  }
  if (file.data.updates.length === 0) return "The file holds no updates.";
  if (file.data.updates.length > MAX_IMPORT) return `An import takes at most ${MAX_IMPORT} updates; this file holds ${file.data.updates.length}.`;
  return null;
}

/** An update ready to store: text cleaned the same way as the editor's. */
export interface ImportedUpdate {
  title: string; summary: string; body_md: string; category: Category;
  status: "draft" | "published"; published_at: number | null; quiet: boolean;
  pinned: boolean; expires_at: number | null; cta_label: string | null; cta_url: string | null;
  audience: Audience | null;
  external_ref: string | null;
  release: string | null;
  /** By language tag; kept even for languages the project doesn't have (yet). */
  translations: Record<string, TranslationInput>;
}

/**
 * Checks a whole file before anything is stored: any problem refuses it all.
 * Errors name the update by its position and title.
 */
export function parseImport(raw: unknown): { updates: ImportedUpdate[]; errors: string[] } {
  const problem = fileProblem(raw);
  if (problem) return { updates: [], errors: [problem] };
  const updates: ImportedUpdate[] = [];
  const errors: string[] = [];
  (raw as { updates: unknown[] }).updates.forEach((item, i) => {
    const u = UpdateSchema.safeParse(item);
    const t = (item as { title?: unknown } | null)?.title;
    const name = `Update ${i + 1}${typeof t === "string" && t.trim() ? ` ("${plainText(t).slice(0, 60)}")` : ""}`;
    if (!u.success) {
      const issue = u.error.issues[0]!;
      errors.push(issue.path.length ? `${name}: ${issue.path.join(".")} is not valid (${issue.message}).` : `${name} is not an update.`);
      return;
    }
    const title = plainText(u.data.title);
    const summary = plainText(u.data.summary);
    const body_md = u.data.body_markdown.replace(/\r\n/g, "\n");
    for (const p of entryProblems(title, summary, body_md)) errors.push(`${name}: ${p}`);
    const published_at = u.data.published_at === null ? null : Date.parse(u.data.published_at);
    const expires_at = u.data.ends_at === null ? null : Date.parse(u.data.ends_at);
    const cta_label = plainText(u.data.cta?.label ?? ""), cta_url = (u.data.cta?.url ?? "").trim();
    for (const p of extraProblems({ ctaLabel: cta_label, ctaUrl: cta_url, publishedAt: published_at, expiresAt: expires_at })) errors.push(`${name}: ${p}`);
    if (u.data.release && !RELEASE_RE.test(u.data.release)) errors.push(`${name}: ${RELEASE_RULE}`);
    const audience = parseAudience(u.data.audience);
    for (const p of audience.errors) errors.push(`${name}: ${p}`);
    const translations: Record<string, TranslationInput> = {};
    for (const [tag, raw] of Object.entries(u.data.translations ?? {})) {
      const l = normalizeLocale(tag);
      if (!l) { errors.push(`${name}: "${tag.slice(0, 35)}" isn't a language tag.`); continue; }
      const t = cleanTranslation({ title: raw.title, summary: raw.summary, body_md: raw.body_markdown, cta_label: raw.button_text });
      if (!t) continue;
      const problems = translationProblems(l, t);
      for (const p of problems) errors.push(`${name}: ${p}`);
      if (!problems.length) translations[l] = translationInput(t);
    }
    updates.push({
      title, summary, body_md, category: u.data.category, status: u.data.status, quiet: u.data.quiet,
      pinned: u.data.pinned, expires_at, cta_label: cta_url ? cta_label || null : null, cta_url: cta_url || null,
      published_at, audience: audience.audience, translations,
      external_ref: u.data.external_ref || null, release: u.data.release || null,
    });
  });
  return errors.length ? { updates: [], errors } : { updates, errors };
}
