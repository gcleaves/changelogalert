import express, { type Request, type Response, Router } from "express";
import { z } from "zod";
import type { DB } from "../db.js";
import type { Outbox } from "../email/mailer.js";
import { workspacesEmail } from "../email/messages.js";
import type { Tenant, TenantRepo } from "../repo/tenants.js";
import { clientIp } from "../security/clientIp.js";
import { lastWorkspaceCookie, parseCookies } from "../security/cookies.js";
import { adminHeaders } from "../security/headers.js";
import { ipBucket, RateLimiter } from "../security/rateLimit.js";
import { findWorkspaces } from "../security/workspaceFinder.js";
import { finderPage, type FinderPageOptions, workspaceSlug } from "../views/finder.js";

const EmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Conservative limits for "Email me my workspaces": anyone can ask, about any
 * address, so it must not become a way to send mail. Per IP (IPv6 by /64),
 * which decides the answer; per address, which is silent (the answer stays
 * the same, so it doesn't tell whether the address has workspaces); and the
 * outbox's server-wide budget ("finder", 20 an hour).
 */
export const FINDER_LIMITS = { ipPerHour: 3, ipPerDay: 10, addressPerHour: 1, addressPerDay: 3 } as const;

interface Deps {
  db: DB;
  tenants: TenantRepo;
  outbox: Outbox;
  publicUrl: string;
  selfOrigin: string;
  secure: boolean;
  /** Whether a tenant's admins sign in through a provider (so admins without a password can sign in). */
  viaProvider: (t: Tenant) => boolean;
}

/**
 * /login with several tenants: which workspace? Type its address, continue to
 * the one this browser last signed in to, or have the list emailed.
 */
export function finderRoutes(d: Deps): Router {
  const r = Router();
  const host = d.publicUrl.replace(/^https?:\/\//, "");
  const ipHourly = new RateLimiter(FINDER_LIMITS.ipPerHour, HOUR);
  const ipDaily = new RateLimiter(FINDER_LIMITS.ipPerDay, DAY);
  const addressHourly = new RateLimiter(FINDER_LIMITS.addressPerHour, HOUR);
  const addressDaily = new RateLimiter(FINDER_LIMITS.addressPerDay, DAY);

  const page = (req: Request, res: Response, o: Omit<FinderPageOptions, "host" | "emailEnabled"> = {}, status = 200) => {
    const id = Number(parseCookies(req)[lastWorkspaceCookie(d.secure)]);
    const last = Number.isSafeInteger(id) && id > 0 ? d.tenants.byId(id) : undefined;
    const remembered = last && last.disabled_at === null ? { slug: last.slug, name: last.name } : undefined;
    res.status(status).type("html").send(finderPage({ host, remembered, emailEnabled: d.outbox.enabled, ...o }));
  };

  r.get("/login", adminHeaders(d.secure), (req, res) => {
    const typed = typeof req.query.workspace === "string" ? req.query.workspace.slice(0, 200) : undefined;
    if (typed === undefined) return page(req, res);
    // Goes to the tenant's root, which signs in or opens the dashboard.
    const slug = workspaceSlug(typed);
    const t = slug ? d.tenants.active(slug) ?? (d.tenants.bySlug(slug) ? undefined : d.tenants.redirect(slug)) : undefined;
    if (t) return void res.redirect(303, `/${t.slug}/`);
    page(req, res, { value: typed, notFound: true }, 404);
  });

  // The answer is the same whether or not the address has workspaces, and the
  // lookup and email happen after the response, so neither text nor timing tells.
  r.post("/login", adminHeaders(d.secure), express.urlencoded({ extended: false, limit: "4kb", parameterLimit: 5 }), (req, res) => {
    if (!d.outbox.enabled) return void res.status(404).type("text/plain").send("Not found.");
    // No session here, so no CSRF token: only accept the form from our own pages.
    const site = req.get("Sec-Fetch-Site");
    const origin = req.get("Origin");
    if ((site && site !== "same-origin") || origin !== d.selfOrigin) {
      return void res.status(403).type("text/plain").send("Forbidden. Reload the page and try again.");
    }
    const raw = typeof req.body?.email === "string" ? req.body.email : "";
    const email = EmailSchema.safeParse(raw);
    if (!email.success) return page(req, res, { emailError: "Enter your email address.", email: raw.slice(0, 254) }, 400);
    const ipKey = `finder:${ipBucket(clientIp(req))}`;
    for (const limiter of [ipHourly, ipDaily]) {
      if (limiter.isBlocked(ipKey)) {
        res.setHeader("Retry-After", String(limiter.retryAfterSeconds(ipKey)));
        return page(req, res, { emailError: "Too many requests from your network. Try again later.", email: email.data }, 429);
      }
    }
    ipHourly.hit(ipKey);
    ipDaily.hit(ipKey);
    page(req, res, { sentTo: email.data });
    setImmediate(async () => {
      try {
        const found = findWorkspaces(d.db, email.data, d.viaProvider);
        if (found.length === 0) return; // nothing to say: never email an address that has no workspace
        const addressKey = `finder:${email.data}`;
        if (addressHourly.isBlocked(addressKey) || addressDaily.isBlocked(addressKey) || !d.outbox.available(0, "finder")) return;
        addressHourly.hit(addressKey);
        addressDaily.hit(addressKey);
        const workspaces = found.map(({ tenant, byDomain }) => ({ name: tenant.name, url: `${d.publicUrl}/${tenant.slug}/`, byDomain }));
        await d.outbox.send(0, workspacesEmail({ to: email.data, workspaces, finderUrl: `${d.publicUrl}/login` }), "finder");
      } catch (err) {
        console.error("[email] workspace finder failed:", err);
      }
    });
  });

  return r;
}
