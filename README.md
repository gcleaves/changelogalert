<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.svg">
    <img src="docs/brand/logo-light.svg" alt="Changelog Alert" width="320">
  </picture>
</h1>

A self-hosted alternative to Beamer and Changerawr: write product updates in a dashboard and tell your users about them with an embeddable in-app widget.

Open source under the AGPL (the widget is MIT). Don't want to run a server? The hosted version at [changelogalert.com](https://changelogalert.com) is free for one project, with [paid plans](https://changelogalert.com/pricing) for more.

- **Multi-project.** One server hosts the changelogs for all your apps, each with its own key, allowed origins, theme, text and custom CSS.
- **Five widget variants.** Floating launcher, a badge on your own button, toast, top banner, and an inline feed for a `/changelog` page.
- **Seen and opened tracking per user.** The widget knows which updates each user has seen, shows unread counts, and records when someone expands an update. The dashboard shows seen and opened counts per update.
- **Summary first, then details.** Each update has a short summary for the alert and a full Markdown description the user can expand.
- **Drafts and scheduling.** Save drafts, publish now, or pick a future date to schedule.
- **Languages.** Translate each update and the widget's texts (built in for 15 languages); each user sees the language their app, page or browser asks for. See [Languages](#languages).
- **Tenants.** One server hosts several organizations, each at its own path (`/<tenant>/`) with its own projects, admins, audit log and sign-in. An operator console at `/platform`, or the `tenant` command, creates and manages them. See [docs/tenant-admins.md](docs/tenant-admins.md).
- **Sign-in your way.** Each tenant signs in with email and password, or its own Google, Microsoft Entra, Keycloak or other OpenID Connect provider, with rules for who may join. The server's own provider, if it has one, signs in the default tenant and the operators: Keycloak (a client role) or any OpenID Connect provider that puts roles or groups in its tokens. None is required: without one, admins sign in with email and password.
- **Built with security in mind.** Layered XSS defences, CSRF protection, a strict CSP, per-project CORS, HMAC identity verification and rate limiting. See [Security model](#security-model).
- **MCP server for AI assistants.** Claude and other MCP clients can draft, publish and edit changes and tune project settings at `/mcp`, signing in with the server's provider, the tenant's own provider or a dashboard API token. See [docs/mcp.md](docs/mcp.md).
- **Built for development workflows.** A REST API for CI and scripts, which can also export a project's updates ([docs/api.md](docs/api.md)), drafts-only API tokens for AI agents (they can draft but never publish), tokens limited to some projects, a reference on each update (the pull request it came from, so re-runs don't duplicate it) and releases: tag drafts with the release they ship in and publish them together when it's deployed.
- **Ready to deploy.** Docker Compose behind Nginx Proxy Manager and Cloudflare, nightly encrypted backups to S3 with restic, and CI that deploys to your VPS. See [docs/deploy.md](docs/deploy.md).

**New here?** [docs/getting-started.md](docs/getting-started.md) takes you from a new project to your first update in your app.

Stack: Node.js ≥ 22.13, Express 5, SQLite (`node:sqlite`, no native build), TypeScript, and a framework-free widget (about 30 KB minified) that renders in a Shadow DOM.

---

## Quick start

### With Docker

```bash
git clone https://github.com/gcleaves/changelogalert.git && cd changelogalert
```

```bash
docker compose up --build
```

1. The log prints a **one-time setup token**. Open `http://localhost:4000/acme/setup`, paste it and create the first admin. `acme` is the tenant that [`compose.yaml`](compose.yaml) creates; change `DEFAULT_TENANT_SLUG` there before the first start to pick your own.
2. **Projects → New project**, and publish a first update. Then under **Settings & style**, add your app's address to **Allowed origins**, such as `http://localhost:3000`.
3. **Embed:** copy the snippet into your app's page. The widget appears there.

This runs on localhost over plain http, to try it out. For a server with https, Keycloak sign-in and backups, see [Production](#production).

### From source

```bash
npm install
npm run dev          # builds assets, starts http://localhost:4000 with reload
```

Everything lives under a **tenant** (an organization with its own projects and admins), at `http://localhost:4000/<tenant>/`. `DEFAULT_TENANT_SLUG` names the first one, so the dev server is started as `DEFAULT_TENANT_SLUG=dev npm run dev`. On first start the server prints a **one-time setup token**. Open `http://localhost:4000/dev/setup`, paste the token and create the first admin. You can also use the CLI (`--tenant <slug>` picks another tenant):

```bash
DEFAULT_TENANT_SLUG=dev npm run create-admin -- you@example.com
```

### Try the widget with demo data

```bash
npm run seed         # demo admin, a "Demo App" project, 3 sample updates
npm run demo         # a fake customer app on http://localhost:5174
```

`seed` prints the demo project's key and a URL like `http://localhost:5174/?key=pk_…&variant=launcher`. The demo host is on a **different origin** and sends a **strict CSP** (no inline scripts or styles), like a hardened production app. Switch `variant=` between `launcher`, `badge`, `toast`, `banner` and `inline`. To test anonymous visitors from scratch, clear `localStorage` on the demo page.

The seed's sign-in details are at the top of `src/cli/seed.ts` (set `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` to override them). Only use them locally.

### Production

**[docs/deploy.md](docs/deploy.md)** walks through deploying to a VPS: Docker Compose behind Nginx Proxy Manager and Cloudflare, the sign-in provider (Keycloak or another, optional), nightly restic backups to S3 with a tested restore, and automatic deploys from CI.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4000` | Listen port |
| `DEFAULT_TENANT_SLUG` | — | The first tenant, created on a new database, and the tenant data from before tenants existed moves into. Required to upgrade such a database. Its admins are the ones who sign in with the Keycloak settings below; old URLs like `/projects` redirect to it (but `/` is the public landing page, and `/login` asks which workspace to sign in to) |
| `DEFAULT_TENANT_NAME` | the slug | Display name of that tenant |
| `SINGLE_TENANT` | `false` | Serve one tenant (`DEFAULT_TENANT_SLUG`, or the only one) at the root, with no `/<tenant>` in any URL, and no operator console. See [docs/deploy.md](docs/deploy.md#single-or-multi-tenant) |
| `PUBLIC_URL` | `http://localhost:$PORT` | External URL. Used in embed snippets, the Keycloak redirect URI and same-origin checks. Once it's `https://`, cookies become `Secure` with the `__Host-` prefix and HSTS is sent |
| `DATABASE_PATH` | `./data/changelog.db` | SQLite file (WAL mode); everything lives here |
| `TRUST_PROXY` | `false` | Behind a proxy on a private network: client IPs (for rate limits) from `X-Forwarded-For`, and from `CF-Connecting-IP` for requests that came through Cloudflare. Never with the port open to the internet |
| `SECURE_COOKIES` | on if `PUBLIC_URL` is https | Force `Secure` cookies on or off |
| `NOINDEX` | `false` | Keep search engines out, as for a staging copy: `robots.txt` disallows everything and every response sends `X-Robots-Tag: noindex`. Otherwise `robots.txt` points to `/sitemap.xml`, which lists the landing page and the default tenant's public changelogs |
| `OIDC_ISSUER_URL` | — | Optional: the server's own OpenID Connect provider, a Keycloak realm URL or another provider's issuer (https, or http on localhost). Turns on its sign-in for the default tenant and the operator console. Without it, admins sign in with email and password, and tenants are managed with the `tenant` command. Other tenants start on email + password and can set up their own provider (needs `ENCRYPTION_KEY`) |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | — | The client at that provider (confidential; leave the secret empty for a public client) |
| `OIDC_ROLES_CLAIM` | Keycloak's client roles | Where roles come from, for a provider other than Keycloak: a claim in the ID token (or the access token issued to this client) holding a list of roles or groups, or one. `roles` for Microsoft Entra app roles, `groups` for Okta, your namespaced claim for Auth0. Dots reach nested claims. By default, Keycloak's `resource_access.<OIDC_CLIENT_ID>.roles` |
| `OIDC_ADMIN_ROLE` | `changelog-admin` | Role needed to use the dashboard: a client role on `OIDC_CLIENT_ID` in Keycloak, or a value of `OIDC_ROLES_CLAIM` |
| `OIDC_OPERATOR_ROLE` | — (console off) | Role needed for the operator console at `/platform` (creating, renaming, disabling and deleting tenants), like `OIDC_ADMIN_ROLE`. Use a role of its own, not `OIDC_ADMIN_ROLE` |
| `OIDC_ALLOWED_EMAIL_DOMAINS` | any | Only verified emails in these domains (comma-separated) may sign in |
| `OIDC_DISPLAY_NAME` | `Keycloak` (`single sign-on` with `OIDC_ROLES_CLAIM`) | Label of the sign-in button |
| `PASSWORD_LOGIN` | on without `OIDC_ISSUER_URL`, off with it | Email + password sign-in for the default tenant |
| `SESSION_MAX_HOURS` | 24 with `OIDC_ISSUER_URL`, 168 without | Absolute dashboard session lifetime (idle timeout: 12 h) |
| `MCP_OAUTH_CLIENTS` | — | Clients at the server's provider (e.g. `changelog-alert-mcp`) whose access tokens the default tenant's `/<tenant>/mcp` accepts. See [docs/mcp.md](docs/mcp.md) |
| `API_TOKENS` | `true` | Admins may create API tokens for `/<tenant>/mcp` |
| `ENCRYPTION_KEY` | — | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts the client secrets of tenants' own sign-in providers; without it tenants can't set one up. Keep a copy with the backups' password |
| `ENCRYPTION_KEY_PREVIOUS` | — | Older keys (comma-separated), still accepted while rotating |
| `TENANT_OIDC_ALLOW_PRIVATE` | `false` | Development only: tenants' providers may use http and private addresses (e.g. a Keycloak on localhost). Refused when `PUBLIC_URL` is https |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_TLS` | — (email off) | Email for invite and reset links, **Forgot your password?** on the sign-in page, and **Email me my workspaces** on `/login`. Without them, links are shown to copy. See [docs/deploy.md](docs/deploy.md#email) |
| `DASHBOARD_CHANGELOG` | — | `tenant/project` (or just `project`, in the default tenant) whose updates the dashboard shows under **What's new**, so the app announces its own releases. The public landing page at `/` shows it too, to anonymous visitors (the project must not require identity verification) |

---

## Using the dashboard

1. **Projects → New project.** Each project gets a public key (`pk_…`, safe to embed) and an identity secret (`sk_…`, server-side only).
2. **Settings & style.**
   - *Allowed origins:* the sites that may load the widget, e.g. `https://app.example.com`, `http://localhost:3000` or `https://*.example.com`. The default is empty, so browsers are refused until you add one.
   - *Require identity verification:* see below.
   - *Theme:* colours (light and dark), font, radius, position, colour scheme, z-index, unread indicator (the launcher and badge show the number of unread updates or a plain dot, in your colour and size; on the badge, with or without a ring, in any corner of your element and nudged by a few pixels), and category pills (colours, style, shape, text case).
   - *Languages:* the language updates are written in, and other languages to translate them into (see [Languages](#languages)).
   - *Custom CSS* and *Text:* every label is configurable, per language.
   - *Public page:* a public changelog at `/<tenant>/changelog/<project>` (20 updates a page), a page per update to share (with Open Graph tags), and an RSS feed at `…/rss.xml`. It lists live updates only: no drafts, scheduled or ended ones. Off by default.
   - *Notifications:* up to 5 webhook URLs that get a message when an update goes live, published now or at its scheduled time. Slack, Microsoft Teams (Workflows webhooks) and Discord URLs get a message in their own format, linking to the public page when it's on; any other https URL gets JSON (`event: "update.published"`) signed with the project's signing secret in `X-Changelog-Signature: t=<unix time>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. Each update is sent once, and not retried; the settings page shows the last delivery and has a **Send a test message** button. Updates marked **Don't show as new**, imported ones and ones that were live before the webhook existed aren't sent.
   - The **live preview** applies edits as you type, before you save, and never records views.
3. **Changelog → New update.** Enter a title, a summary (plain text, ≤ 280 characters, shown in the alert), a category (New / Improved / Fixed / Announcement) and a Markdown description (shown when the user expands the update). Then publish, schedule or save a draft. Optionally add a **button** (text and link, to `https://…` or a page of your app such as `/settings`; clicks are counted in the Clicked column), **pin** it so it's listed first, or set **Stop showing after**, for time-limited news such as maintenance: from then it leaves the widget, the public page and RSS (it shows as Ended in the list). **Audience** limits an update to some users: rules on the attributes your app sends about each user, one per line, such as `plan is pro`, `role one of admin, owner` or `seats >= 10` (see [Showing updates to some users](#showing-updates-to-some-users)). **Show again** on a live update's page makes it unread for everyone, including people who already saw it, so the widgets announce it again; its seen and opened counts are kept. To add a past improvement without alerting anyone, give it a past publish date and tick **Don't show as new**: it's listed at its date but counts as already seen, so it never adds to the unread count or pops up in the toast or banner (**Announce now** on its page changes that). To act on several updates at once, tick them in the Changelog list (shift-click for a range) and choose **Publish**, **Set to draft**, **Show again**, **Don't show as new**, **Export** or **Delete**; updates an action doesn't apply to (say, drafts for Show again) are skipped and counted.

   **Export all** on the Changelog page downloads the project's updates as a JSON file (the bulk bar's **Export** takes only the ticked ones), and **Import** adds updates from such a file, from any project or server. A file holds each update's title, summary, Markdown, category, status, date, button, pin, end date and audience; ids and read statistics stay behind. An import checks the whole file first and stores nothing if any update is invalid. It comes in as drafts unless you untick that (a published update in it would otherwise show as new to every user), and skips updates with the same title and date as one already in the project. Up to 1,000 updates and 10 MB per file; the Markdown is rendered again on import. Scripts get the same file from the REST API (`GET /<tenant>/api/v1/projects/<project>/export`, see [docs/api.md](docs/api.md#exporting-a-project)), for backups. Exports and imports are recorded in the audit log.

   **Import** also takes the address of another changelog (Headway, WordPress, GitHub releases…) or its RSS or Atom feed, and turns the posts into drafts: title, text as Markdown, date, category and a link back as the reference. Posts already imported are skipped, and by default they're marked not to show as new. Feeds often hold only the latest posts. Images aren't copied: they load from the old service until you replace them. The server fetches the feed over https from public addresses only, 5 MB at most, following a few redirects.
4. **Embed.** Copy-paste snippets for each variant with your key already filled in. **Copy prompt** gives a coding assistant (Claude Code, Cursor…) what it needs to add the widget to your app: your public key, the allowed origins and links to these docs, never the identity secret.
5. **Collections** (top bar). A collection shows several projects' updates in one widget with one unread count, each update tagged with its project and a filter to show one project's. It has its own key (`ck_…`), allowed origins, identity secret and optional public page; its look comes from one of the projects you choose. Embed it like a project, with its key in `data-project` or `project`. Read state is shared with the projects' own widgets, and seen, opened and click counts stay with each update's project. Collection and project slugs share one namespace, as both name a public page.
6. **What's new.** Set `DASHBOARD_CHANGELOG` to `tenant/project` and the dashboard's top bar gets a **What's new** button (the `badge` widget) showing that project's updates. Each admin is identified with a signed hash, so read state follows them across devices. The project is looked up by slug, so rotating its key changes nothing.
7. **Admins.** Adding an admin creates a one-time invite link (72 hours); they choose their own password. With email set up (`SMTP_*`), it's emailed to them; otherwise you send it yourself. For someone who forgot theirs, create a reset link, or with email they use **Forgot your password?** on the sign-in page. **Disable** keeps a person out (sessions, API tokens, Keycloak and MCP sign-in) until you enable them again; **Remove** deletes them. You can't act on yourself, and a tenant always keeps one active admin. With Keycloak, everyone who has signed in with the role is listed. Managing admins and API tokens asks you to sign in again if your last sign-in was over 15 minutes ago. **Audit log** (on the Admins page) lists sign-ins and changes to admins, sign-in settings, tokens and project keys. **Sign-in settings** (also on the Admins page) let a tenant use its own Google, Microsoft Entra, Keycloak or other OpenID Connect provider instead of passwords, and choose who gets in besides the admins you add: verified emails at some domains, or people with a claim such as a group. New settings are saved as pending, tested by signing in with your own account, then activated, which signs everyone out. You can switch back to passwords at any time, and let AI assistants sign in with the provider. This needs `ENCRYPTION_KEY` on the server. **Account:** change your password (password admins), which also signs out your other sessions and offers to revoke your API tokens, and create API tokens for AI assistants and the REST API (see [docs/mcp.md](docs/mcp.md) and [docs/api.md](docs/api.md)). The [tenant admin guide](docs/tenant-admins.md) covers admins and sign-in settings step by step, with provider setup for Google, Entra and Keycloak.

---

## Embedding

### Script tag (simplest)

```html
<script src="https://changelog.example.com/widget.js" data-project="pk_…" data-variant="launcher" defer></script>
```

| Variant | What it does | Needs `data-target` |
|---|---|---|
| `launcher` | Corner button with an unread count; opens a side drawer | no |
| `badge` | Unread count or dot over **your own** element; opens a popover under it. Also sets `data-cla-unread="N"` on that element so you can style it yourself | yes, e.g. `#whats-new` |
| `toast` | Shows the newest unseen update in a corner; it expands in place. Dismissing marks it seen and shows the next unseen one; "+N" opens the full list | optional: an element that opens the full list |
| `banner` | Thin top bar with the newest unseen update and a "+N" count of the others. **View** opens a modal that pages through the unseen updates (previous/next or the arrow keys); **All updates** in the modal opens the full list | optional: an element that opens the full list, e.g. `#whats-new` |
| `inline` | Full feed rendered into a container (e.g. a `/changelog` page) | yes, e.g. `#changelog` |

Other attributes: `data-locale` (the language to show, such as `es`; see [Languages](#languages)), `data-position` (`bottom-right`, `bottom-left`, `top-right`, `top-left`), `data-unread-style` (`count` or `dot`, overriding the project's setting; `unreadStyle` in JavaScript), `data-color-scheme` (`light`, `dark` or `auto`, overriding the project's setting; `colorScheme` in JavaScript), `data-user-id` and `data-user-hash` (for server-rendered pages), `data-user-attributes` and `data-user-attributes-hash` (the user's attributes, as JSON text, and its signature; `data-attributes` for visitors you haven't identified), and `data-api` (server URL, if it differs from where `widget.js` is served).

### JavaScript API

```html
<script>
  window.ChangelogAlert = window.ChangelogAlert || function () {
    (window.ChangelogAlert.q = window.ChangelogAlert.q || []).push(arguments);
  };
  ChangelogAlert("init", {
    project: "pk_…",
    variant: "badge",
    target: "#whats-new",
    user: { id: currentUser.id, hash: currentUser.changelogHash }, // optional; see below
    onUnreadChange: (count) => updateMyNavBadge(count),
  });
</script>
<script src="https://changelog.example.com/widget.js" defer></script>
```

Once loaded, `ChangelogAlert.init(options)` returns an instance:

```js
const w = ChangelogAlert.init({ project: "pk_…", variant: "launcher" });
w.open(); w.close(); w.toggle();
w.unreadCount;              // number
w.markAllRead();
await w.refresh();          // re-fetch (also happens every 5 min and when the tab regains focus)
await w.identify({ id, hash }); // switch user after login; identify(null) to go anonymous
await w.setLocale("fr");    // show another of the project's languages; setLocale(null) to pick from the page again
w.setColorScheme("dark");   // follow your app's dark mode; setColorScheme(null) for the project's setting
const off = w.on("unread", (n) => {}); // events: ready, unread, open, close, entry:open, entry:click, error
w.destroy();
```

Toast and banner disappear once everything is seen. To keep past updates within reach, give them a `data-target` (a "What's new" link in your nav or help menu): clicking it opens the full list, and it gets `data-cla-unread="N"` like the badge's element. Or call `open()` from your own button.

Several widgets, and several projects, can live on one page. To show several projects in one list, use a [collection](#using-the-dashboard)'s key (`ck_…`) as `project`. In single-page apps the `badge` variant waits up to 30 s for its target to appear.

### Your CSP

If your app sends a Content-Security-Policy, add:

```
script-src https://changelog.example.com;
connect-src https://changelog.example.com;
img-src https:;
```

No `'unsafe-inline'` is needed: the widget styles itself with constructable stylesheets inside its shadow root.

---

## How "seen" tracking works

- **Anonymous visitors** get a random 128-bit id in `localStorage` (`cla_anon_id`). It is not linked to anything else. Read state follows that browser.
- **Identified users** (`user: { id, hash }`) keep their read state across devices.
- An update counts as **seen** once at least 60% of it has been on screen in an open panel or inline feed, when the user dismisses it in a toast or banner, or when it is shown in the banner's modal. It counts as **opened** when the user expands it or views it in the modal. **Mark all as read** marks everything seen. After **Show again**, only views from then on count as seen or opened. Updates marked **Don't show as new** count as seen for everyone, without adding to the statistics.
- Updates are batched and sent with `keepalive`, so nothing is lost when the user navigates away.
- The server records views only for **live, published entries of that project** (or of the collection's projects) **that this user may see**. Requests for drafts, scheduled entries, other projects' ids or updates for another audience are ignored.

### Identity verification (recommended for apps with logins)

Without verification, anyone who knows a user id could read or change that user's seen state. That is low impact, but it is avoidable. Turn on **Require identity verification** in the project's settings and have **your server** sign the user id:

```js
// Node
import { createHmac } from "node:crypto";
const hash = createHmac("sha256", process.env.CHANGELOG_IDENTITY_SECRET).update(String(user.id)).digest("hex");
```

```python
# Python
hash = hmac.new(secret.encode(), str(user.id).encode(), hashlib.sha256).hexdigest()
```

```php
$hash = hash_hmac('sha256', (string) $user->id, getenv('CHANGELOG_IDENTITY_SECRET'));
```

Render `{ id, hash }` into the page. When verification is required, anonymous and unsigned requests get a `401`. Rotating the secret in the dashboard invalidates all existing hashes immediately.

### Showing updates to some users

Send attributes about the user, and an update with an **audience** goes only to users whose attributes match its rules. Updates without one go to everyone.

```js
ChangelogAlert("init", {
  project: "pk_…",
  user: {
    id: currentUser.id,
    hash: currentUser.changelogHash,
    attributes: '{"plan":"pro","role":"admin","seats":12}', // the exact JSON text your server signed
    attributesHash: currentUser.changelogAttributesHash,
  },
});
```

- **Attributes:** up to 20, named with letters, digits, `_`, `.` or `-`; values are text (200 characters max), numbers, `true`/`false` or lists of text.
- **Rules**, one per line in the editor (or structured, through MCP): `is`, `is not`, `one of`, `not one of`, `contains`, `does not contain`, `>`, `>=`, `<`, `<=`, `exists` and `missing`. Text compares without case, numbers as numbers, and dates written like `2026-01-31` as dates. A list matches `is` or `one of` if any of its items does, and `contains` checks its items. A user who doesn't send an attribute matches only `missing`, so unknown users never see targeted updates. Choose whether a user must match all the rules or any of them.
- **Never public:** updates with an audience don't appear on the public page or in RSS, and aren't sent to webhooks (a channel isn't that audience). If you remove the audience from a live update later, it's sent then.
- **Signing.** Anyone can edit what their browser sends, so on its own an audience picks what's relevant to someone, not what's secret from them. With **Require identity verification** on, attributes must be signed: your server computes HMAC-SHA256 with the identity secret over the user id, a newline and the attributes' JSON text, and the widget passes that exact text, as a string, with `attributesHash`. Changed text, another user's id or a missing signature gets a `401`. Unsigned attributes work only when verification is off, and as a plain object too. For visitors you haven't identified, pass `attributes` next to `project`; these are never signed.

```js
// Node
const attributes = JSON.stringify({ plan: user.plan, role: user.role });
const attributesHash = createHmac("sha256", process.env.CHANGELOG_IDENTITY_SECRET)
  .update(`${user.id}\n${attributes}`).digest("hex");
```

The Embed tab has the same in Python, PHP, Ruby and Go. Attributes are checked on each request and never stored.

---

## Languages

A project's updates are written in its language (**Settings & style → Languages**; English by default). Add other languages, such as `es, fr, pt-BR`, and each update gets a translation block per language under **Translations**: a title, and optionally a summary, a description and button text. An empty summary or description shows the original's; empty button text shows the language's default.

The widget's texts come built in for English, Spanish, Catalan, French, German, Italian, Portuguese, Dutch, Polish, Swedish, Danish, Norwegian Bokmål, Finnish, Czech and Japanese. Under **Text**, each language lists them in grey: type over one to change it. For a language with no built-in texts, fill them in.

Which language each user sees, best first:

1. The `locale` option (`data-locale` on the script tag), if your app knows the user's language: `ChangelogAlert.init({ project: "pk_…", locale: "es" })`. Call `w.setLocale("fr")` when it changes.
2. The user's `locale` attribute, if your app sends [attributes](#showing-updates-to-some-users).
3. The page's `<html lang>`, then the browser's languages.

The first of these the project has wins (`es-MX` matches `es`; `pt` matches `pt-BR`); none: the project's own language. An update with no translation in that language shows as written. The widget shows dates in that language too.

The public page is in the project's language, with a link to each other language (`?lang=es`, also for RSS) and `hreflang` alternates for search engines. Webhook notifications are sent in the project's language. Exports include translations, and imports keep them. Taking a language off a project hides its translations without deleting them.

## Styling

Theme settings become CSS variables on `.cla-root` inside the widget's shadow root: `--cla-accent`, `--cla-bg`, `--cla-text`, `--cla-font`, `--cla-radius` and `--cla-z`. Derived values (`--cla-muted`, `--cla-border`, `--cla-subtle`, `--cla-accent-soft`) use `color-mix()`.

Category pills have their own settings under *Theme → Category pills*: a colour for each category (New follows the accent colour unless you give it one), a style (soft, solid, outline or coloured text only), a shape (round, rounded corners or square) and the text case (capitals or as written). Solid pills get white text, or near-black on colours too light for white. In CSS, the colours are `--cla-cat-{new|improvement|fix|announcement}`, and inside a pill `--cla-cat` is its category's colour and `--cla-cat-on` its solid text colour.

Custom CSS is applied after the theme, inside the shadow root. Your app's CSS can't break the widget, and the widget's CSS can't leak into your app. The main hooks:

```
.cla-launcher .cla-count         launcher button and its counter
.cla-dot                         badge dot
.cla-panel .cla-drawer .cla-popover .cla-head .cla-title
.cla-list .cla-entry .cla-unread .cla-meta .cla-cat .cla-cat-{new|improvement|fix|announcement}
.cla-entry-title .cla-summary .cla-toggle .cla-body
.cla-toast .cla-actions .cla-btn .cla-btn-primary
.cla-banner .cla-backdrop .cla-modal .cla-inline
```

```css
.cla-root { --cla-accent: #e11d48; }
.cla-panel { border: 2px solid var(--cla-accent); box-shadow: none; }
.cla-cat { border-radius: 4px; }
```

`url()`, `image-set()`, `@import` and `@font-face` are refused (see below). For a custom font, set the theme's *font family* to a font your app already loads.

---

## Security model

**XSS: three independent layers for entry content.**
1. Markdown is rendered with `markdown-it` with `html: false`, so raw HTML in the source becomes visible text. Its link validator refuses `javascript:`, `vbscript:` and `data:` URLs.
2. The output goes through `sanitize-html` with a tight allowlist: no `style`, `class` or event attributes. Links must be absolute http(s) or mailto and get `rel="noopener noreferrer nofollow" target="_blank"`. Images must be `https:`. Relative URLs are stripped, because they would resolve against the *host* page. The sanitized HTML is stored, so rendering never depends on sanitizing at read time.
3. In the browser, the widget parses entry HTML in an inert `DOMParser` document and **rebuilds it node by node** from an allowlist (`createElement` / `createTextNode`). It never assigns `innerHTML` on the host page. Titles, summaries, labels and dates are always set with `textContent`.

**Dashboard XSS.** Pages are server-rendered with an auto-escaping tagged template (`src/views/html.ts`), so every interpolation is escaped unless code explicitly marks it trusted. A strict CSP (`script-src 'self'`, no inline script or style, `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'self'`) makes any injected markup inert. Flash messages are chosen from a fixed list, so nothing from the URL is ever reflected.

**CSS injection.** Theme values are schema-validated (hex colours, a restricted font-family character set, bounded integers) and validated again in the widget. Custom CSS goes only to the CSS parser (`CSSStyleSheet.replaceSync`), never the HTML parser, and is scoped to the shadow root. Before saving, CSS escapes and comments are decoded, then anything that can fetch remote resources or run code (`url()`, `@import`, `@font-face`, `image-set()`, `expression()`, `-moz-binding`, `behavior`, script URLs, `<`) is refused. Even a compromised admin account can't use the stylesheet to track your users or exfiltrate page content.

**Authentication and sessions.** Passwords are hashed with scrypt (N=2¹⁵) and compared in constant time. Logins with an unknown email still run a dummy hash, so response timing doesn't reveal which accounts exist. Session ids are 256-bit random values; only their SHA-256 is stored. Cookies are `HttpOnly`, `SameSite=Strict`, and in production `Secure` with the `__Host-` prefix. Sessions expire after 12 h idle or 7 days, and a new id is issued at login, which prevents session fixation. Changing your password ends every session you have and gives the browser you did it in a new one, so a copied session cookie stops working; API tokens keep working, and the page says so and offers to revoke them all; removing an admin revokes theirs. Logins are rate limited per IP and per email (5 failures per 15 min). First-run setup requires a one-time token printed to the server log, so whoever reaches a fresh server first can't claim it.

**Admin management.** Invite and reset links carry 256-bit random tokens; only their SHA-256 is stored, each works once and expires after 72 hours, and a new link replaces the old one. The page that holds the token is `no-store` and sends no Referer to other sites. Using a reset link ends the person's sessions and revokes their API tokens. Resetting the password with `create-admin` ends their sessions too, and asks whether to revoke their API tokens (a script revokes them unless it passes `--keep-tokens`). Disabled admins are refused everywhere: dashboard sessions, password and Keycloak sign-in, API tokens and Keycloak tokens on MCP. Adding, disabling, removing or resetting admins, and creating or revoking API tokens, need a sign-in within the last 15 minutes; with Keycloak, that sign-in sends `max_age=0` and checks the ID token's `auth_time`, so Keycloak's own session can't stand in for typing credentials. The audit log keeps 400 days of events per tenant: who, what, when and from which IP. Failed sign-ins are recorded only for emails that exist.

**Tenants' own sign-in providers.** A tenant admin can point the tenant at any OpenID Connect provider, so the server fetches URLs a tenant chose (discovery, signing keys, token and userinfo endpoints). Those requests go through a guarded fetch: https only; every address the host name resolves to must be public (no loopback, private, link-local such as cloud metadata at 169.254.169.254, CGNAT, ULA, NAT64 or IPv4-mapped addresses), checked inside the connection's own DNS lookup so a name can't be re-pointed between the check and the connection; redirects are never followed; 5 seconds and 1 MB at most. Client secrets are encrypted with AES-256-GCM under `ENCRYPTION_KEY`, bound to their tenant, never shown again, and never logged. The discovery document's issuer must equal the configured one, and accounts are keyed on `<issuer> <sub>` within one tenant, so an account at one tenant's provider is never an admin of another tenant, even on the same provider. Invited admins are linked to a provider account only when the provider says the email is verified (Entra: the `xms_edov` claim). New settings change nothing until an admin has signed in with them as themselves and passed the membership rules; activating them signs everyone out, deletes passwords and invite links, and is audited. Changing sign-in settings needs a sign-in within 15 minutes, like managing admins. Sessions from a provider last at most 24 hours. If a provider breaks, an operator switches the tenant back to passwords (break-glass, in the operator console or with `sign-in-method` on the command line). API tokens belong to the admin, not to the sign-in: someone who loses access at the provider (or the required claim) keeps their tokens until they expire, so disable them on the Admins page to cut them off at once.

**Operator console.** `/platform` manages tenants: create one (with a one-time invite link for its first admin), rename its slug (old URLs redirect for 30 days and the old slug can't be given to another tenant meanwhile), disable it (its dashboard, MCP endpoint and widget feeds stop, its admins are signed out, nothing is deleted), delete it (type the slug), and break-glass. Operators sign in with the server's own provider and need `OIDC_OPERATOR_ROLE`; the console is off until it's set. Without a provider, the `tenant` command does the same from the server's shell (`list`, `create` with an invite link, `rename`, `disable`, `enable`, `delete`), recorded in the audit log as done from the command line. Anyone holding that role can do all of this to every tenant, so give it only to the people who run the server. Every console sign-in asks for credentials again (an SSO session alone isn't enough), the console has its own session cookie, which tenant URLs never accept, and its sessions last an hour idle and 8 hours at most; changes need a sign-in within 15 minutes. What operators do is recorded in the tenant's own audit log, marked as a server operator, so its admins see it too; it stays (as a platform event) if the tenant is deleted. Refused operator sign-ins are recorded too. Break-glass can also revoke every API token in the tenant.

**The server's own sign-in (optional).** Without `OIDC_ISSUER_URL`, nothing here applies: admins sign in with passwords. With it, Keycloak by default or any OpenID Connect provider with `OIDC_ROLES_CLAIM`: the authorization code flow with PKCE (S256), `state` and `nonce`, using `openid-client`; the ID token's signature, issuer, audience and expiry are verified. The round-trip values live in a 10-minute, single-use `HttpOnly` cookie. Access requires the configured role, read from the ID token or from the access token the provider issued to this client (its `iss` and `azp` are checked). With Keycloak that's a client role on this app's client; realm roles and other clients' roles don't count. With `OIDC_ROLES_CLAIM`, it's a value of that claim; signing in again sends `prompt=login` and `max_age=0`, and `auth_time` is checked when the provider sends it. Admins are matched on the token's subject, not their email; an existing password admin is linked only when Keycloak says the email is verified. Password sign-in and the setup step are off unless `PASSWORD_LOGIN=true`. Sessions with the provider last at most 24 h, and signing out also ends its session where it offers a sign-out endpoint.

**Tenants.** All tenants share one origin, so browsers send every tenant's cookies to every URL. Each tenant has its own cookie names (`__Host-cla_sid_<tenant id>`), and the server only accepts a session, CSRF token, API token or sign-in round trip in the tenant it was issued for. Repositories are built per request for the tenant in the URL, and every query is limited to that tenant, so a handler can't reach another tenant's rows even with another tenant's ids. Only the widget API works across tenants, because a project's public key identifies it on its own. The workspace finder at `/login` remembers the last tenant a browser signed in to in a cookie holding only its id (`__Host-cla_ws`, 400 days, kept after signing out); it's no credential, only which sign-in page to offer, and a browser that never signed in is shown no tenant. `test/tenancy.test.ts` checks all of this, and crawls the dashboard to check that every link stays inside its tenant. Keycloak configured in the environment signs in the default tenant only; otherwise anyone holding the role could become an admin of every tenant.

**MCP endpoint.** `/<tenant>/mcp` takes a bearer token on every request and never reads cookies, so another site can't ride a dashboard session through it. Cross-site browser requests are refused and no CORS headers are sent. API tokens are 256-bit random values; only their SHA-256 is stored. They are read only, drafts only (create and edit drafts, nothing else) or read & write, can be limited to some projects, they expire, and they're revoked with their admin. The REST API at `/<tenant>/api/v1` takes API tokens only, with the same rules. Keycloak tokens must be access tokens signed by the realm, issued to a client in `MCP_OAUTH_CLIENTS`, with this app's client in `aud` and the admin role. A tenant on its own provider can list assistant clients; their access tokens are checked the same way against that provider (Google's opaque tokens through Google's tokeninfo, which says which client a token belongs to), and the tenant's membership rules decide. Tools apply the dashboard's validation and sanitizing, and can't delete projects, rotate keys, reveal the identity secret or manage admins. Details in [docs/mcp.md](docs/mcp.md).

**CSRF.** Every state-changing dashboard request must pass three checks: `SameSite=Strict` cookies, a `Sec-Fetch-Site` / `Origin` / `Referer` same-origin check, and a session-bound synchronizer token. Before login, the login and setup forms use a double-submit cookie instead.

**Widget API.** Responses are JSON only (`default-src 'none'` CSP, `nosniff`, `no-store`). The API uses no cookies, so CSRF doesn't apply. CORS is per project: only listed origins are echoed back, and credentials are never allowed. Request bodies are capped at 8 KB and validated with zod, and every query uses prepared statements. Requests are rate limited per IP. Errors never include stack traces. Public keys are only identifiers: the identity secret is never sent to the browser, except to signed-in admins on the settings page.

**Segmentation and collections.** Audience rules are checked on the server against attributes sent with each request; attributes aren't stored. Rules that can't be read match no one, never everyone, and a user without an attribute matches only `missing`. Signed attributes are HMAC-SHA256 over the user id and the exact JSON text, so they can't be moved to another user or edited; projects that require identity verification refuse unsigned ones. Targeted updates are left out of the public page, RSS and webhooks, and views for updates a user can't see are refused. A collection's key (`ck_…`) has its own origins and identity secret (a project's secret doesn't sign for it), and its projects can only be the tenant's own: ids of other tenants' projects are ignored when saving.

**Public pages and webhooks.** The public changelog page runs no scripts (CSP `default-src 'none'` with a per-response style nonce), sets no cookies and can't be framed; it shows only live updates, and update HTML is the stored, sanitized HTML. Buttons link only to `http(s)` URLs or a path on the host app, checked on save and again in the widget; a link to another site opens in a new tab with `noopener noreferrer`, and the public page shows only absolute links. Webhook URLs must be https and go through the same guarded fetch as tenants' providers (public addresses only, no redirects, 5 s); Slack text is escaped and Discord messages allow no mentions, so an update can't ping `@channel` or `@everyone`; JSON is signed with a per-project secret you can rotate.

**Limits.** Rate limiting is in-memory, which suits a single instance. If you run several replicas, back `RateLimiter` with a shared store. Allowed origins guard against *browsers* on other sites; the public feed can still be read with a tool such as curl, so don't put anything confidential in published entries. Use drafts for anything not yet public.

---

## Development

```bash
npm run dev         # server with reload (re-run build:assets after widget/admin changes)
npm run build:assets
npm run typecheck
npm test            # XSS payloads (server + client sanitizer), CSS injection, CSRF, CORS, identity
                    # verification, seen tracking, sessions, rate limiting, setup, Keycloak sign-in
                    # against a fake identity provider, schema migration, proxy client IPs, MCP tools and tokens
```

```
src/
  app.ts, server.ts, config.ts, db.ts   app wiring, SQLite schema and migrations
  extensions.ts                         extension points: plan limits, extra routes and dashboard pages (none by default),
                                        loaded from an optional extensions/index.ts at the root (not in this repository)
  security/                             passwords, sessions/CSRF, cookies, headers, identity HMAC, rate limits,
                                        Keycloak/OIDC sign-in, tenants' own providers (settings, membership rules,
                                        guarded fetch, encrypted secrets), client IP behind proxies, MCP bearer tokens
  content/                              Markdown pipeline, theme/label schemas, custom-CSS and shared validation
  repo/                                 data access, scoped per tenant (tenants, admins, sessions, API tokens, invite links, audit log, projects, entries + views)
  routes/widgetApi.ts                   public widget API (feed, views)
  routes/admin.ts                       dashboard
  routes/platform.ts                    operator console (/platform): tenants, break-glass, audit log across tenants
  routes/mcp.ts, mcp/server.ts          MCP endpoint and its tools
  routes/restApi.ts                     REST API for CI and scripts (runs the MCP tools)
  views/                                auto-escaping templates and pages
  cli/                                  tenants (the `tenant` command), create-admin (also resets a password, which signs the person out and offers to revoke their API tokens, and re-enables), sign-in-method (break-glass), seed, backup (snapshot / row counts for the deploy scripts)
widget/src/                             embeddable widget (Shadow DOM, sanitizer, variants)
admin-assets/                           dashboard JS/CSS (CSP-safe, progressive enhancement)
scripts/demo-host.mjs, demo/            cross-origin, strict-CSP demo host app
test/                                   node:test suites, fake Keycloak
compose.yaml                            quick start on localhost (docker compose up --build)
deploy/                                 production compose, env examples, backup/restore scripts
docs/deploy.md                          VPS deployment, Keycloak, backups, CI
docs/mcp.md                             connecting Claude and other MCP clients
docs/api.md                             the REST API, with GitHub Actions examples
.github/workflows/ci.yml                tests, image check, deploy to the VPS
.github/workflows/release.yml           Docker image on ghcr.io and release notes for each vX.Y.Z tag
```

---

## Licence

Copyright (C) 2026 Geoffrey Cleaves.

- **The server, dashboard and everything else:** [GNU Affero General Public License v3.0 or later](LICENSE). If you run a modified copy as a service for others, you must offer them its source code.
- **The widget (`widget/`):** [MIT](widget/LICENSE). It runs inside your own app, so it has a permissive licence.

The name "Changelog Alert" and the logo aren't covered by these licences: see [TRADEMARKS.md](TRADEMARKS.md). To contribute, see [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

[![M8ven Score](https://m8ven.ai/badge/mcp/gcleaves-changelogalert-m4247a?v=061ed38da5dcebc670c3c8908af109ec)](https://m8ven.ai/mcp/gcleaves-changelogalert-m4247a?s=readme)
