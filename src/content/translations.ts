import { plainText, renderMarkdown } from "./markdown.js";
import { entryProblems, LIMITS } from "./validate.js";
import { languageName } from "./i18n.js";
import type { TranslationInput } from "../repo/entries.js";

/**
 * An update's translation as an author writes it, cleaned the same way in the
 * dashboard, the MCP endpoint and imports. Empty summary and description fall
 * back to the original's; empty button text to the language's default.
 */
export interface TranslationFields { title: string; summary: string; body_md: string; cta_label: string }

/** Cleans what was typed; null when every field is empty (no translation). */
export function cleanTranslation(raw: { title?: unknown; summary?: unknown; body_md?: unknown; cta_label?: unknown }): TranslationFields | null {
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const t = {
    title: plainText(text(raw.title)),
    summary: plainText(text(raw.summary)),
    body_md: text(raw.body_md).replace(/\r\n/g, "\n"),
    cta_label: plainText(text(raw.cta_label)),
  };
  return t.title || t.summary || t.body_md.trim() || t.cta_label ? t : null;
}

/** Problems with one translation, each naming its language. */
export function translationProblems(locale: string, t: TranslationFields): string[] {
  const name = languageName(locale);
  const errors = entryProblems(t.title, t.summary, t.body_md).map((e) => `${name}: ${e}`);
  if (t.cta_label.length > LIMITS.ctaLabel) errors.push(`${name}: Button text must be ${LIMITS.ctaLabel} characters or fewer.`);
  return errors;
}

/** Ready to store: the description rendered and sanitized. */
export function translationInput(t: TranslationFields): TranslationInput {
  return { title: t.title, summary: t.summary, body_md: t.body_md, body_html: t.body_md.trim() ? renderMarkdown(t.body_md) : "", cta_label: t.cta_label || null };
}
