import { randomBytes } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { safeFooterLinks, type FooterLink } from "../extensions.js";
import type { FeedRepo } from "../repo/entries.js";
import type { TenantRepos } from "../repo/index.js";
import type { Tenant } from "../repo/tenants.js";
import { langQuery, publicEntryPage, publicListPage, rssFeed, type PageSource } from "../views/publicPage.js";
import { labelsFor, normalizeLocale, type Localization } from "../content/i18n.js";
import type { PublicEntry } from "../repo/entries.js";

const PER_PAGE = 20;
const RSS_ITEMS = 50;

interface Deps {
  feed: FeedRepo;
  publicUrl: string;
  prefix: (t: Tenant) => string;
  /** Footer links from the extensions, such as "Report abuse". */
  footerLinks?: (tenant: Tenant, pageUrl: string) => FooterLink[];
}

/**
 * A project's or collection's public changelog, when its settings turn it on:
 * <tenant>/changelog/<slug>, one page per update, and RSS. Only updates for
 * everyone: those with an audience are never public. Read-only, no
 * cookies and no scripts. Mounted before the dashboard's routes.
 */
export function publicPageRoutes({ feed, publicUrl, prefix, footerLinks }: Deps): Router {
  const r = Router();
  const footer = (res: Response, pageUrl: string) => safeFooterLinks(footerLinks?.((res.locals.repos as TenantRepos).tenant, pageUrl));

  /**
   * A project's page, or a collection's (with each update's project shown);
   * slugs don't overlap. In the language `?lang=` names, if the page has it;
   * an unknown, differently written or default language redirects to the
   * page's own address for it.
   */
  const load = (req: Request, res: Response): { p: PageSource; ids: number | number[]; base: string } | undefined => {
    const repos = res.locals.repos as TenantRepos;
    const slug = String(req.params.slug ?? "");
    const ok = /^[a-z0-9][a-z0-9-]{1,47}$/.test(slug);
    const p = ok ? repos.projects.bySlug(slug) : undefined;
    const c = ok && !p ? repos.collections.bySlug(slug) : undefined;
    const found: { name: string; theme: PageSource["theme"]; l: Localization; showProject?: boolean; ids: number | number[] } | undefined =
      p?.publicPage ? { name: p.name, theme: p.theme, l: p, ids: p.id }
      : c?.publicPage ? (() => { const st = repos.collections.style(c); return { name: c.name, theme: st.theme, l: st, showProject: true, ids: c.projectIds }; })()
      : undefined;
    if (!found) {
      res.status(404).type("text/plain").send("Not found.");
      return undefined;
    }
    const base = `${publicUrl}${prefix(repos.tenant)}/changelog/${slug}`;
    const locales = [found.l.language, ...found.l.languages];
    const raw = req.query.lang;
    let locale = found.l.language;
    if (raw !== undefined) {
      const asked = normalizeLocale(raw);
      locale = locales.find((l) => l === asked) ?? found.l.language;
      if (raw !== locale || locale === found.l.language) {
        const page = /^[1-9]\d{0,5}$/.test(String(req.query.page ?? "")) && req.query.page !== "1" ? `page=${String(req.query.page)}` : "";
        const q = [page, langQuery({ locale, locales }).slice(1)].filter(Boolean).join("&");
        res.redirect(301, `${base}${req.path.slice(`/changelog/${slug}`.length)}${q ? `?${q}` : ""}`);
        return undefined;
      }
    }
    return {
      p: { name: found.name, theme: found.theme, labels: labelsFor(found.l, locale), showProject: found.showProject, locale, locales },
      ids: found.ids, base,
    };
  };
  const withButton = (e: PublicEntry, label: string | null): PublicEntry => ({ ...e, cta_label: label });
  const translate = (found: { p: PageSource }, list: PublicEntry[]) => (found.p.locale === found.p.locales[0] ? list : feed.translate(list, [found.p.locale], withButton));

  /** Public, briefly cacheable, never framed; styles only through this response's nonce. */
  const headers = (res: Response, nonce = "") => {
    res.setHeader("Content-Security-Policy", [
      "default-src 'none'", nonce ? `style-src 'nonce-${nonce}'` : "", "img-src https: data:",
      "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
    ].filter(Boolean).join("; "));
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cache-Control", "public, max-age=60, no-transform");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  };

  r.get("/changelog/:slug/rss.xml", (req, res) => {
    const found = load(req, res);
    if (!found) return;
    headers(res);
    const { entries } = feed.publicList(found.ids, RSS_ITEMS, 0, { pinnedFirst: false });
    res.type("application/rss+xml; charset=utf-8").send(rssFeed({ project: found.p, base: found.base, entries: translate(found, entries) }));
  });

  r.get("/changelog/:slug", (req, res) => {
    const found = load(req, res);
    if (!found) return;
    const page = /^[1-9]\d{0,5}$/.test(String(req.query.page ?? "")) ? Number(req.query.page) : 1;
    const { entries, total } = feed.publicList(found.ids, PER_PAGE, (page - 1) * PER_PAGE);
    const pages = Math.max(1, Math.ceil(total / PER_PAGE));
    if (page > pages) return void res.redirect(302, `${found.base}${langQuery(found.p)}`);
    const nonce = randomBytes(16).toString("base64");
    headers(res, nonce);
    res.type("html").send(publicListPage({ project: found.p, base: found.base, nonce, entries: translate(found, entries), page, pages, footer: footer(res, found.base) }));
  });

  r.get("/changelog/:slug/:id", (req, res) => {
    const found = load(req, res);
    if (!found) return;
    const id = /^[1-9]\d{0,15}$/.test(String(req.params.id)) ? Number(req.params.id) : null;
    const live = id === null ? undefined : feed.publicEntry(found.ids, id);
    if (!live) return void res.status(404).type("text/plain").send("Not found.");
    const entry = translate(found, [live])[0]!;
    const nonce = randomBytes(16).toString("base64");
    headers(res, nonce);
    res.type("html").send(publicEntryPage({ project: found.p, base: found.base, nonce, entry, footer: footer(res, `${found.base}/${entry.id}`) }));
  });

  return r;
}
