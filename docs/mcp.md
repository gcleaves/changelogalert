# Connecting AI assistants (MCP)

Changelog Alert has a [Model Context Protocol](https://modelcontextprotocol.io) endpoint for each tenant at `https://<your server>/<tenant>/mcp`. The account page shows the exact URL. Claude (claude.ai, Claude Desktop, Claude Code) and other MCP clients can use it to draft, publish and edit changes, and adjust project settings, acting as the admin who connected them.

The endpoint is part of the server: nothing extra to run or deploy.

## What an assistant can do

| Tool | What it does |
| --- | --- |
| `list_projects` | Every project with its id, slug and number of changes |
| `get_project` | A project's widget settings, languages, embed details and read statistics |
| `list_changes` | A project's changes with status (draft, scheduled, published), seen/opened counts and `missing_translations`; `external_ref` or `release` find a pull request's change or a release's |
| `get_change` | One change in full, with its Markdown description and translations |
| `list_collections` | Collections (several projects' changes in one widget) with their projects, key and public page. Collections are managed in the dashboard |
| `create_change` | Writes a change; a draft unless `publish` is true; `publish_at` schedules it (or, in the past, backdates it); `show_as_new: false` adds a past change without alerting anyone; `button_text` / `button_link` add a button, `pinned` lists it first, `ends_at` stops showing it at a date; `audience` shows it only to users whose attributes match (`{ match: "all" \| "any", rules: [{ attribute, op, value }] }`); `translations` adds it in the project's other languages (`{ "es": { title, summary, body_markdown, button_text } }`); `external_ref` records where it came from (a pull request's URL: a second `create_change` with the same one returns the first change with `already_existed: true` instead of a duplicate); `release` names the release it ships in |
| `update_change` | Edits title, summary, description, translations, category, button, `pinned`, `ends_at`, `audience`, `external_ref`, `release` or `show_as_new` without changing the status (`null` clears the button, end date or audience, or a language's translation; fields left out of a translation are kept) |
| `publish_change` / `unpublish_change` | Puts a change in users' widgets, or takes it out |
| `publish_release` | Publishes a release's drafts together, for when it's deployed; drafts dated in the past keep their date. Calling it again does nothing more |
| `show_change_again` | Makes a published change unread for every user again (announcing one with `show_as_new: false`); seen and opened counts are kept |
| `delete_change` | Deletes a change and its statistics (marked destructive, so clients ask first) |
| `create_project` / `update_project` | Creates a project; changes name, slug, allowed origins, identity requirement, public page, theme, texts, `language`, `languages`, `label_translations` (widget texts per other language) or custom CSS. Webhooks are set in the dashboard only |

Deleting projects, rotating keys, seeing the identity secret and managing admins are deliberately left out: they stay in the dashboard.

### Access to some projects only

An API token can be limited to some projects when you create it (**Projects → Only some**). It then works as if the others didn't exist: `list_projects` leaves them out, and using one's id or slug answers that there's no such project. `list_collections` shows only collections made up entirely of its projects, and `create_project` isn't offered. If all its projects are deleted, the token reaches nothing. Give one to an agent or CI job that works on a single product. A token's projects can't be changed later: create a new one and revoke the old one. Sign-ins with a provider reach every project.

### Drafts-only access, for agents

An API token with **Drafts only** access is offered the read tools plus `create_change` and `update_change`, and those only write drafts: `publish` and `publish_at` are refused, and published or scheduled changes can't be edited. Publishing, deleting and project settings aren't offered at all, and the server's instructions tell the assistant so. Give one to an AI agent that fixes issues or builds features: it drafts each change as it goes, with the pull request as `external_ref`, and a person publishes. Sign-ins with Keycloak or the tenant's provider act fully as the admin.

The same operations are available without an MCP client, over a small REST API, which can also export a project's changes: see [api.md](api.md).

Everything an assistant writes goes through the same checks as the dashboard: Markdown is rendered and sanitized the same way, custom CSS is refused if it loads remote resources, and allowed origins and theme values are validated.

## Ways to sign in

- **The server's Keycloak (OAuth).** For the default tenant while it signs in with the server's Keycloak. The client sends you to Keycloak, and access follows your Keycloak role: remove the role and the assistant is locked out at its next token refresh (5 minutes with Keycloak's defaults). Best for claude.ai and Claude Desktop connectors. Needs one more Keycloak client; see below.
- **The tenant's own provider (OAuth).** For a tenant that signs in with its own Google, Keycloak or other OpenID Connect provider, once a tenant admin lists the assistant's client under **Admins → Sign-in settings → AI assistants (MCP)**. Access follows the tenant's membership rules, as for the dashboard. See [Tenants with their own provider](#tenants-with-their-own-provider). Microsoft Entra tenants use API tokens for now.
- **API tokens.** Create one under **Account → AI assistants (MCP)** in the dashboard and send it as `Authorization: Bearer <token>`. Simplest for Claude Code, scripts and CI. Tokens are read only, drafts only (see above) or read & write, for all projects or [only some](#access-to-some-projects-only), expire after 30, 90 or 365 days, and are stored only as a hash. A token keeps working until it expires or is revoked, even if your Keycloak role is removed; removing the admin in the dashboard revokes all their tokens. Set `API_TOKENS=false` to turn tokens off.

### Claude Code with an API token

The dashboard shows the exact command after you create a token:

```bash
claude mcp add --transport http changelog-alert https://changelog.example.com/acme/mcp --header "Authorization: Bearer cla_..."
```

### Keycloak setup

1. In the Keycloak admin console, in the same realm as the dashboard client, **Clients → Create client**:
   - **Client ID:** `changelog-alert-mcp` (any name; it goes in `MCP_OAUTH_CLIENTS`).
   - **Client authentication:** Off (a public client: MCP clients can't keep a secret).
   - **Authentication flow:** Standard flow only.
   - **Valid redirect URIs:** `https://claude.ai/api/mcp/auth_callback` for claude.ai and Claude Desktop, and `http://localhost:33418/callback` for Claude Code (pick any free port and use it below).
   - **Advanced → Proof Key for Code Exchange Code Challenge Method:** `S256`.
2. Leave **Client scopes → changelog-alert-mcp-dedicated → Scope → Full scope allowed** on (the default). That lets the `changelog-admin` role of the `changelog-alert` client into this client's tokens. Keycloak then also names `changelog-alert` in the token's audience, which the server checks. If your realm turns full scope off, add the `changelog-alert` client's `changelog-admin` role to that dedicated scope instead.
3. Add the client to `deploy/.env` and restart:

   ```bash
   MCP_OAUTH_CLIENTS=changelog-alert-mcp
   ```

   The startup log shows `MCP endpoints: https://.../<tenant>/mcp (API tokens + Keycloak clients changelog-alert-mcp)`. The server's Keycloak signs in on the default tenant's endpoint (`DEFAULT_TENANT_SLUG`) only; other tenants use API tokens or [their own provider](#tenants-with-their-own-provider).

No new role is needed: the assistant gets in with the same `changelog-admin` role as the dashboard.

**claude.ai and Claude Desktop:** **Settings → Connectors → Add custom connector**. Enter the MCP URL, open **Advanced settings**, and set **OAuth Client ID** to `changelog-alert-mcp` (leave the secret empty). Claude sends you to Keycloak to sign in.

**Claude Code:**

```bash
claude mcp add --transport http --client-id changelog-alert-mcp --callback-port 33418 changelog-alert https://changelog.example.com/acme/mcp
```

Then run `/mcp` in Claude Code and choose **Authenticate**.

### Tenants with their own provider

A tenant admin sets this up; nothing changes on the server.

1. At the tenant's provider, register a client for the assistant, used only for this server: not the dashboard's client (refused), and not one shared with other MCP servers, which could otherwise replay its tokens here (Google's tokens name no audience; Keycloak's name whatever its Audience mapper adds). For Claude, the redirect URIs are `https://claude.ai/api/mcp/auth_callback` (claude.ai and Claude Desktop) and `http://localhost:33418/callback` (Claude Code).
2. In the dashboard, **Admins → Sign-in settings → AI assistants (MCP)**: enter that client's id and save (it needs a sign-in within 15 minutes). The tenant's `/.well-known/oauth-protected-resource/<tenant>/mcp` then names the provider, so assistants know where to send people.
3. In Claude, add the connector with the tenant's MCP URL, and under **Advanced settings** enter that client's id (and its secret, if it has one). Google has no dynamic client registration, so the id is always needed.

What the server checks:

- **Keycloak and other providers with JWT access tokens:** the token is signed by the provider's published keys (fetched through the same guarded fetch as sign-in), from its issuer, unexpired, an access token (an ID token, recognised by its `nonce` or Keycloak's `typ: ID`, is refused), issued to a listed client (`azp` or `client_id`), and names the dashboard's client id or the tenant's `/mcp` URL in `aud`. With Keycloak, add an **Audience** mapper for the dashboard client to the assistant client's scope. If the token has no email (or lacks the claim the membership rules look at), the provider's userinfo endpoint supplies it.
- **Google:** its access tokens are opaque. The server asks Google's `tokeninfo` endpoint which client the token was issued to and when it expires, and accepts it only for a listed client: userinfo alone would accept any app's Google token. Userinfo then adds the Workspace domain (`hd`) and name.
- **Other providers with opaque tokens** aren't supported: use API tokens.
- Then the tenant's membership rules apply exactly as at sign-in: linked or invited admins, allowed domains and claims with verified emails, the required claim, the Workspace domain, and disabled admins are refused. A checked token is remembered for at most 5 minutes (or until it expires), and only while its client is still listed; the membership rules run on every request. An email and whether it's verified always come from the same place (the token, or userinfo when the token has no email). When the provider can't be reached, requests get a 503 and the server waits 30 seconds before trying it again.
- Switching the tenant to another provider, back to passwords or to the server's Keycloak clears its list of assistant clients.

## How it's protected

- Every request carries its own bearer token; the endpoint never reads the dashboard's cookies, so another website can't use your dashboard session through it. Requests with a browser `Origin` from another site are refused, and no CORS headers are sent.
- Keycloak tokens must be access tokens (`typ: Bearer`) signed by the realm's published keys, unexpired, issued to a client listed in `MCP_OAUTH_CLIENTS` (`azp`), naming this app's client in `aud`, and carrying the admin role on this app's client. `OIDC_ALLOWED_EMAIL_DOMAINS` applies too. ID tokens and tokens issued to other clients are refused.
- Someone signing in through Keycloak becomes the same admin as when they sign in to the dashboard (matched on the Keycloak subject), so changes are attributed to them.
- Failed sign-ins are limited to 30 per 15 minutes per IP address; each admin is limited to 240 requests a minute.
- Each tool call is logged with the admin and how they signed in: `[mcp] alice@example.com (keycloak) publish_change`.
- The server tells clients where to sign in through [OAuth protected-resource metadata](https://www.rfc-editor.org/rfc/rfc9728) at `/.well-known/oauth-protected-resource/<tenant>/mcp`. It's published for the default tenant when `MCP_OAUTH_CLIENTS` is set, and for tenants on their own provider once they list an assistant client; for the others there's none and only API tokens work.

## Troubleshooting

- **401 "The access token is not meant for this server":** the token's `aud` doesn't include your `OIDC_CLIENT_ID`. Check step 2 above, or add an **Audience** mapper for `changelog-alert` to the MCP client's dedicated scope.
- **401 "This Keycloak client may not use the MCP endpoint":** the client the assistant signed in with isn't in `MCP_OAUTH_CLIENTS`.
- **403 mentioning the role:** the person lacks the `changelog-admin` role on the `changelog-alert` client. They must sign out of Keycloak (or wait for the session to end) to try another account.
- **claude.ai can't connect at all:** Cloudflare's Bot Fight Mode or a WAF rule may be challenging requests from Anthropic's servers. Add a rule that skips them for the `/<tenant>/mcp` and `/.well-known/oauth-protected-resource` paths.
