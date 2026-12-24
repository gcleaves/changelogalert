# Getting started

From nothing to your first update showing in your app, in about ten minutes. The [README](../README.md) has the full reference; this guide is the short path through it.

You need:
- **A workspace.** On [changelogalert.com](https://changelogalert.com), sign up and your workspace is at `https://changelogalert.com/<workspace>/`. On your own server, follow the [Quick start](../README.md#quick-start) first.
- **An app you can add a `<script>` tag to,** and its address, such as `https://app.example.com` or `http://localhost:3000`.

## 1. Create a project

A project is one changelog, usually one per app. Each has its own updates, look and key.

**Projects → New project.** Give it a name; the slug (used in its public page's address) is filled in for you. **Create project.**

The project has three tabs: **Changelog** (your updates), **Settings & style** and **Embed**. Until someone has seen an update, **Changelog** lists the steps that are left.

## 2. Publish your first update

**Changelog → New update:**
- **Title:** what changed, in a few words.
- **Summary:** one or two sentences, shown in the alert. Plain text.
- **Category:** New, Improved, Fixed or Announcement.
- **Description:** the details, in Markdown, shown when someone expands the update. Optional.
- **Publish.** Or **Save draft** to finish later, or give it a future publish date to schedule it.

To see it as your users will, open **Settings & style**: the live preview shows your published updates in each kind of widget. Nobody else sees them until the widget is in your app.

## 3. Allow your app's address

The widget only loads on sites you allow, so nothing appears until you do this.

**Settings & style → Security → Allowed origins:** add your app's address, one per line and without a path: `https://app.example.com`. Add `http://localhost:3000` too if you want to try it while developing, or `https://*.example.com` for every subdomain. **Save.**

## 4. Put the widget in your app

**Embed** has a ready snippet for each kind of widget, with your server and project key filled in. Choose one:

| You want | Choose | Notes |
|---|---|---|
| A "What's new" button in a corner, with an unread count | **Launcher** | Nothing else to add. The simplest start |
| An unread count on a button or menu item you already have | **Badge** | Give it your element, such as `#whats-new` |
| New updates to pop up on their own, then get out of the way | **Toast** or **Banner** | Give them a "What's new" element too, so past updates stay within reach once everything is seen |
| A full changelog page inside your app | **Inline** | Give it a container, such as `#changelog` |

**Using a coding assistant?** **Copy prompt**, at the top of the tab, gives Claude Code, Cursor or another assistant what it needs to do this step and step 5 in your app's repository. It holds your public key, never the identity secret.

Copy the snippet into your app's HTML, before `</body>` or in your layout template, and deploy or reload. You can use several at once: a toast for news and an inline feed on your `/changelog` page, for example.

The project key in the snippet (`pk_…`) is public: it's meant to be in your pages. The identity secret (`sk_…`, under **Settings & style → Keys**) is not: keep it on your server.

If your app sends a Content-Security-Policy, add the widget's server to it: see [Your CSP](../README.md#your-csp).

The widget shows your update as unread. Open it, and it counts as seen. The update's page in the dashboard shows how many people have seen it, opened it and clicked its button.

Open widgets check for new updates every five minutes and when the tab comes back into focus, so your users see new updates without reloading.

## 5. Tell it who your users are

Out of the box, each browser is an anonymous visitor: what someone has read is remembered in that browser only. If your app has logins, pass the signed-in user so their read state follows them across devices.

Your **server** signs the user's id with the project's identity secret, and the page passes both to the widget:

```js
// On your server (Node; the Embed tab has Python, PHP, Ruby and Go)
import { createHmac } from "node:crypto";
const hash = createHmac("sha256", process.env.CHANGELOG_IDENTITY_SECRET).update(String(user.id)).digest("hex");
```

```html
<!-- In the page: add these to the snippet's <script> tag -->
data-user-id="<the user's id>" data-user-hash="<hash>"
```

Then turn on **Settings & style → Security → Require identity verification**, so nobody can read or change another user's read state by guessing their id. See [Identity verification](../README.md#identity-verification-recommended-for-apps-with-logins) for the details, and the [JavaScript API](../README.md#javascript-api) for single-page apps.

## What next

- **Look:** colours, font, position, the unread indicator and category pills under **Settings & style → Theme**, with a live preview. Every label is editable under **Text**, to match your app's wording or language. See [Styling](../README.md#styling).
- **Other languages:** **Settings & style → Languages**, then translate each update under **Translations**. See [Languages](../README.md#languages).
- **A public changelog page and RSS feed:** **Settings & style → Public page**. Off until you turn it on.
- **Tell your team:** **Settings & style → Notifications** sends each new update to Slack, Microsoft Teams, Discord or any webhook.
- **Updates for some users only:** send attributes such as the user's plan, and give an update an **Audience**. See [Showing updates to some users](../README.md#showing-updates-to-some-users).
- **Older improvements** without alerting anyone: give an update a past date and tick **Don't show as new**.
- **Several apps in one list:** **Projects → Collections**.
- **Write updates from Claude or another AI assistant:** connect it to your workspace's MCP endpoint. See [docs/mcp.md](mcp.md).
- **Draft updates from CI, publish them on deploy, or export them:** use the REST API with an API token. See [docs/api.md](api.md).
- **More admins,** or signing in with Google, Microsoft or your own provider: see the [tenant admin guide](tenant-admins.md).

## If the widget doesn't show

Open your browser's developer console on your app's page. The widget explains most problems itself, in a warning that starts with `[ChangelogAlert]`:
- **"… is not in this project's allowed origins", or a CORS error:** add the page's address to **Allowed origins**. Check `http` against `https`, the port, and `www`.
- **"No project or collection has the key …":** copy the snippet from the Embed tab again.
- **"… requires identity verification" or "The user hash doesn't match":** verification is on, but the page sends no user or a wrong hash. Make the hash with this project's identity secret, over exactly the id the page sends.
- **A Content-Security-Policy error:** add the widget's server to your CSP ([Your CSP](../README.md#your-csp)).
- **Nothing to show:** the toast and banner hide once everything is seen, and the badge's element must exist on the page. Try the launcher, or publish a new update.
