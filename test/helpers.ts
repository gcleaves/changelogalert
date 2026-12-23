import request from "supertest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { hashPassword } from "../src/security/passwords.js";
import type { Mailer, MailMessage } from "../src/email/mailer.js";
import type { Extensions } from "../src/extensions.js";

export const ORIGIN = "http://localhost:4000";
/** The tenant tests run in: the dashboard lives under /org/. */
export const TENANT = "org";

/** The periodic notification sweep is off: tests run `notifier.runOnce()` themselves. */
export function testApp(env: Record<string, string> = {}, opts: { mailer?: Mailer | null; webhookFetch?: typeof fetch; feedFetch?: typeof fetch; extensions?: Extensions } = {}) {
  const config = { ...loadConfig({ PUBLIC_URL: ORIGIN, DATABASE_PATH: ":memory:", DEFAULT_TENANT_SLUG: TENANT, ...env } as NodeJS.ProcessEnv) };
  const db = openDatabase(":memory:", { defaultTenant: config.defaultTenant ?? undefined });
  const ctx = createApp(config, db, { notifyEveryMs: 0, ...opts });
  return { ...ctx, db, config };
}

export type TestApp = ReturnType<typeof testApp>;

export const PASSWORD = "correct horse battery";

/** Creates an admin and returns a logged-in supertest agent plus its CSRF token. */
export async function loggedIn(t: TestApp, email = "admin@example.com", tenant = TENANT, agent = request.agent(t.app)) {
  const repos = t.reposFor(t.tenants.bySlug(tenant)!);
  if (!repos.admins.byEmail(email)) repos.admins.create(email, await hashPassword(PASSWORD));
  const page = await agent.get(`/${tenant}/login`);
  const pre = formCsrfFrom(page.text);
  const res = await agent.post(`/${tenant}/login`).type("form").set("Origin", ORIGIN).send({ email, password: PASSWORD, _csrf: pre });
  if (res.status !== 303) throw new Error(`login failed: ${res.status}`);
  const projects = await agent.get(`/${tenant}/projects`);
  return { agent, csrf: csrfFrom(projects.text), cookies: ([] as string[]).concat(res.headers["set-cookie"] ?? []) };
}

/** The token a browser would submit: the form's hidden field, not the <meta> tag. */
export function formCsrfFrom(html: string): string {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  if (!m) throw new Error("no _csrf form field in page");
  return m[1]!;
}

export function csrfFrom(html: string): string {
  const m = /name="csrf-token" content="([^"]+)"/.exec(html);
  if (!m) throw new Error("no csrf token in page");
  return m[1]!;
}

export function makeProject(t: TestApp, origins: string[] = ["https://app.example.com"], requireIdentity = false) {
  const id = t.repos.projects.create("Acme", `acme-${Math.random().toString(36).slice(2, 8)}`);
  const p = t.repos.projects.byId(id)!;
  t.repos.projects.update(id, { ...p, allowedOrigins: origins, requireIdentity });
  return t.repos.projects.byId(id)!;
}

export function makeEntry(t: TestApp, projectId: number, over: Partial<{ title: string; status: "draft" | "published"; published_at: number | null; body_html: string; quiet: boolean }> = {}) {
  return t.repos.entries.create(projectId, null, {
    title: over.title ?? "Shiny feature",
    summary: "Short summary",
    body_md: "Body",
    body_html: over.body_html ?? "<p>Body</p>",
    category: "new",
    status: over.status ?? "published",
    published_at: over.published_at === undefined ? Date.now() - 1000 : over.published_at,
    quiet: over.quiet,
  });
}

/** A mailer that keeps what it's given; `fail` makes it throw like an unreachable SMTP server. */
export function fakeMailer() {
  const sent: MailMessage[] = [];
  const m = {
    describe: "fake",
    sent,
    fail: false,
    async send(msg: MailMessage) {
      if (m.fail) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNECTION" });
      sent.push(msg);
    },
  };
  return m;
}

/** The one-time link in an email's text. */
export const linkIn = (text: string) => /https?:\/\/\S+\/welcome\/[A-Za-z0-9_-]{43}/.exec(text)?.[0];
