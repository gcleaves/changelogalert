import { createHmac, randomUUID } from "node:crypto";
import type { DB } from "../db.js";
import { ProjectRepo, type Project, type WebhookStatus } from "../repo/projects.js";
import type { Tenant } from "../repo/tenants.js";
import type { Category, Labels } from "../content/style.js";

/**
 * Publish notifications. A periodic sweep finds updates that have gone live
 * since the last one (published now, or scheduled and their time has come),
 * claims each by setting notified_at, and posts it to the project's webhooks.
 * Updates that were live before this feature, imported ones and ones marked
 * "don't show as new" are never sent; nor are ones that have already ended.
 * Updates for an audience aren't sent while they have one: a channel isn't
 * that audience. Like quiet ones, they're sent if that's later removed.
 *
 * Webhook URLs come from tenant admins, so requests go through the guarded
 * fetch (https, public addresses only, no redirects, time-limited).
 */

export type WebhookKind = "slack" | "teams" | "discord" | "json";

export function webhookKind(url: string): WebhookKind {
  let u: URL;
  try { u = new URL(url); } catch { return "json"; }
  const host = u.hostname.toLowerCase();
  if (host === "hooks.slack.com") return "slack";
  if ((host === "discord.com" || host === "discordapp.com") && u.pathname.startsWith("/api/webhooks/")) return "discord";
  if (host.endsWith(".webhook.office.com") || host.endsWith(".logic.azure.com") || host.endsWith(".powerplatform.com") || host.endsWith(".powerautomate.com")) return "teams";
  return "json";
}

export interface NotifyEntry {
  id: number; title: string; summary: string; category: Category; published_at: number;
  body_md: string; body_html: string; cta_label: string | null; cta_url: string | null;
}

/** Slack mrkdwn: only &, < and > are special. */
const slackEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The request body for one webhook. `link` is the public page's permalink, if the project has one. */
export function webhookBody(kind: WebhookKind, p: Project, e: NotifyEntry, link: string | null): Record<string, unknown> {
  const category = p.labels[`cat_${e.category}` as keyof Labels] ?? e.category;
  const cta = e.cta_url && /^https?:\/\//i.test(e.cta_url) ? { text: e.cta_label || p.labels.learnMore, url: e.cta_url } : null;
  if (kind === "slack") {
    const title = link ? `<${link}|${slackEsc(e.title)}>` : slackEsc(e.title);
    return {
      text: `${p.name}: ${e.title}`,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: `*${title}*${e.summary ? `\n${slackEsc(e.summary)}` : ""}` } },
        ...(cta ? [{ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: cta.text.slice(0, 75) }, url: cta.url }] }] : []),
        { type: "context", elements: [{ type: "mrkdwn", text: slackEsc(`${category} · ${p.name}`) }] },
      ],
    };
  }
  if (kind === "discord") {
    return {
      allowed_mentions: { parse: [] },
      embeds: [{
        title: e.title.slice(0, 256), description: [e.summary, cta ? `[${cta.text}](${cta.url})` : ""].filter(Boolean).join("\n\n").slice(0, 4096),
        ...(link ? { url: link } : {}), footer: { text: `${category} · ${p.name}`.slice(0, 2048) }, timestamp: new Date(e.published_at).toISOString(),
      }],
    };
  }
  if (kind === "teams") {
    const actions = [
      ...(link ? [{ type: "Action.OpenUrl", title: p.labels.readMore, url: link }] : []),
      ...(cta ? [{ type: "Action.OpenUrl", title: cta.text, url: cta.url }] : []),
    ];
    return {
      type: "message",
      attachments: [{
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4",
          body: [
            { type: "TextBlock", text: e.title, weight: "Bolder", size: "Medium", wrap: true },
            ...(e.summary ? [{ type: "TextBlock", text: e.summary, wrap: true }] : []),
            { type: "TextBlock", text: `${category} · ${p.name}`, isSubtle: true, spacing: "Small", wrap: true },
          ],
          ...(actions.length ? { actions } : {}),
        },
      }],
    };
  }
  return {
    event: "update.published",
    project: { id: p.id, slug: p.slug, name: p.name },
    update: {
      id: e.id, title: e.title, summary: e.summary, category: e.category,
      published_at: new Date(e.published_at).toISOString(), url: link,
      body_markdown: e.body_md, body_html: e.body_html,
      button: e.cta_url ? { text: e.cta_label || p.labels.learnMore, link: e.cta_url } : null,
    },
  };
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, as in Stripe's scheme. */
export function signature(secret: string, body: string, nowMs = Date.now()): string {
  const t = Math.floor(nowMs / 1000);
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

/** Posts one update to every webhook of a project; never throws. */
export async function deliver(fetchFn: typeof fetch, p: Project, e: NotifyEntry, link: string | null, nowMs = Date.now()): Promise<WebhookStatus> {
  const results = await Promise.all(p.webhooks.map(async (url) => {
    let host = "?";
    try { host = new URL(url).host; } catch { /* reported below */ }
    const kind = webhookKind(url);
    const body = JSON.stringify(webhookBody(kind, p, e, link));
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "ChangelogAlert-Webhook/1" };
    if (kind === "json") {
      headers["x-changelog-event"] = "update.published";
      headers["x-changelog-delivery"] = randomUUID();
      if (p.webhookSecret) headers["x-changelog-signature"] = signature(p.webhookSecret, body, nowMs);
    }
    try {
      const res = await fetchFn(url, { method: "POST", headers, body, redirect: "manual" });
      return { host, ok: res.status >= 200 && res.status < 300, detail: `HTTP ${res.status}` };
    } catch (err) {
      return { host, ok: false, detail: (err as Error).message.slice(0, 200) };
    }
  }));
  return { at: nowMs, entryId: e.id, results };
}

interface DueRow extends NotifyEntry { project_id: number; tenant_id: number; expires_at: number | null; tenant_disabled: number }

export interface Notifier {
  /** One sweep: claims what has gone live and sends it. Resolves when every delivery has finished. */
  runOnce(now?: number): Promise<number>;
  /** A sample message to every webhook of a project. */
  sendTest(tenant: Tenant, project: Project): Promise<WebhookStatus>;
}

export function createNotifier(db: DB, deps: { fetch: typeof fetch; publicUrl: string; prefix: (t: Tenant) => string; tenantById: (id: number) => Tenant | undefined }): Notifier {
  const permalink = (t: Tenant, p: Project, id: number) => (p.publicPage ? `${deps.publicUrl}${deps.prefix(t)}/changelog/${p.slug}/${id}` : null);
  const claim = db.prepare("UPDATE entries SET notified_at = ? WHERE id = ? AND notified_at IS NULL");
  let running = false;

  return {
    async runOnce(now = Date.now()) {
      if (running) return 0;
      running = true;
      try {
        const due = db.prepare(`
          SELECT e.id, e.project_id, e.title, e.summary, e.category, e.published_at, e.body_md, e.body_html,
            e.cta_label, e.cta_url, e.expires_at, p.tenant_id, (t.disabled_at IS NOT NULL) AS tenant_disabled
          FROM entries e JOIN projects p ON p.id = e.project_id JOIN tenants t ON t.id = p.tenant_id
          WHERE e.status = 'published' AND e.published_at <= ? AND e.notified_at IS NULL AND e.quiet = 0 AND e.audience IS NULL
          ORDER BY e.published_at LIMIT 50`).all(now) as unknown as DueRow[];
        const sends: Promise<unknown>[] = [];
        for (const e of due) {
          if (Number(claim.run(now, e.id).changes) !== 1) continue;
          if (e.tenant_disabled || (e.expires_at !== null && e.expires_at <= now)) continue;
          const tenant = deps.tenantById(e.tenant_id);
          const projects = tenant && new ProjectRepo(db, tenant.id);
          const p = projects?.byId(e.project_id);
          if (!tenant || !projects || !p || p.webhooks.length === 0) continue;
          sends.push(deliver(deps.fetch, p, e, permalink(tenant, p, e.id), now).then((s) => projects.setWebhookStatus(p.id, s)));
        }
        await Promise.all(sends);
        return due.length;
      } finally {
        running = false;
      }
    },

    async sendTest(tenant, p) {
      const sample: NotifyEntry = {
        id: 0, title: "Test notification from Changelog Alert", summary: `Webhooks for ${p.name} work: published updates will appear here.`,
        category: "announcement", published_at: Date.now(), body_md: "", body_html: "", cta_label: null, cta_url: null,
      };
      const status = await deliver(deps.fetch, p, sample, p.publicPage ? `${deps.publicUrl}${deps.prefix(tenant)}/changelog/${p.slug}` : null);
      new ProjectRepo(db, tenant.id).setWebhookStatus(p.id, status);
      return status;
    },
  };
}
