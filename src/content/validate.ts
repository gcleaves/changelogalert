import { z } from "zod";
import { normalizeOrigin } from "../repo/projects.js";

/**
 * Validation shared by the dashboard and the MCP endpoint, so a change made
 * through either one passes the same checks.
 */

export const NameSchema = z.string().trim().min(1, "Name is required.").max(80);
export const SlugSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,47}$/, "Slug must be 2–48 lowercase letters, digits or hyphens.");

export const LIMITS = { title: 140, summary: 280, body: 50_000, origins: 50, ctaLabel: 40, ctaUrl: 2000, webhooks: 5 } as const;

/**
 * A call-to-action link: https:// or http://, or a path on the host app
 * ("/settings/billing"), which the widget opens relative to the page it's on.
 */
export function ctaUrlOk(url: string): boolean {
  if (url.length > LIMITS.ctaUrl || /[\s\\]/.test(url)) return false;
  if (/^\/(?![/\\])/.test(url)) return true;
  try {
    const u = new URL(url);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Webhook URLs, one per line: https only, no credentials in the URL, at most LIMITS.webhooks. */
export function parseWebhooks(lines: string[]): { urls: string[]; errors: string[] } {
  const urls: string[] = [];
  const errors: string[] = [];
  for (const line of lines) {
    let ok = line.length <= LIMITS.ctaUrl;
    try {
      const u = new URL(line);
      ok &&= u.protocol === "https:" && !u.username && !u.password;
    } catch {
      ok = false;
    }
    if (!ok) errors.push(`"${line.slice(0, 80)}" is not a valid webhook URL: it must start with https://.`);
    else if (!urls.includes(line)) urls.push(line);
  }
  if (urls.length > LIMITS.webhooks) errors.push(`At most ${LIMITS.webhooks} webhooks.`);
  return { urls, errors };
}

/** Problems with an update's button and end date, as messages for the author. */
export function extraProblems(o: { ctaLabel: string; ctaUrl: string; publishedAt: number | null; expiresAt: number | null }): string[] {
  const errors: string[] = [];
  if (o.ctaLabel.length > LIMITS.ctaLabel) errors.push(`Button text must be ${LIMITS.ctaLabel} characters or fewer.`);
  if (o.ctaUrl && !ctaUrlOk(o.ctaUrl)) errors.push("Button link must start with https://, http:// or / (a page in your app).");
  if (o.ctaLabel && !o.ctaUrl) errors.push("Add a link for the button, or clear its text.");
  if (o.expiresAt !== null && o.publishedAt !== null && o.expiresAt <= o.publishedAt) errors.push("“Stop showing after” must be later than the publish date.");
  return errors;
}

/** Problems with an update's text fields, as messages for the author. */
export function entryProblems(title: string, summary: string, body_md: string): string[] {
  const errors: string[] = [];
  if (!title) errors.push("Title is required.");
  if (title.length > LIMITS.title) errors.push(`Title must be ${LIMITS.title} characters or fewer.`);
  if (summary.length > LIMITS.summary) errors.push(`Summary must be ${LIMITS.summary} characters or fewer.`);
  if (body_md.length > LIMITS.body) errors.push("Description must be 50,000 characters or fewer.");
  return errors;
}

/** Normalises allowed-origin lines, dropping duplicates. */
export function parseOrigins(lines: string[]): { origins: string[]; errors: string[] } {
  const origins: string[] = [];
  const errors: string[] = [];
  for (const line of lines.slice(0, LIMITS.origins)) {
    const o = normalizeOrigin(line);
    if (o) { if (!origins.includes(o)) origins.push(o); } else errors.push(`"${line.slice(0, 100)}" is not a valid origin. Use an address without a path, such as https://app.example.com.`);
  }
  if (lines.length > LIMITS.origins) errors.push(`At most ${LIMITS.origins} allowed origins.`);
  return { origins, errors };
}

/** A release name, as given to updates and in the REST API's URLs: "v2.4.0", "2026-12-19". */
export const RELEASE_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,59}$/;
export const RELEASE_RULE = "A release is 1–60 letters, digits, dots, hyphens, underscores or plus signs, starting with a letter or digit, e.g. v2.4.0.";
/** Longest reference to where an update came from (a pull request's URL, say). */
export const MAX_EXTERNAL_REF = 500;
