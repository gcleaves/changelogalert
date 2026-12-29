# Guide for tenant admins

Changelog Alert keeps each organization in its own **tenant**, at its own address: `https://changelog.example.com/<tenant>/`. A tenant has its own projects, admins, sign-in settings, API tokens and audit log, and nothing in it is visible to other tenants. This guide is for the admins of one tenant. The person who runs the server (the **server operator**) creates tenants; see [deploy.md](deploy.md).

For a first project and update, see [Getting started](getting-started.md); for the details of writing updates and embedding the widget, [Using the dashboard](../README.md#using-the-dashboard) and [Embedding](../README.md#embedding).

## Getting started

The server operator creates your tenant, and you get a one-time invite link, by email or from the operator. It works once, for 72 hours. Open it, choose a password (at least 10 characters), and you're the tenant's first admin.

Your tenant starts on email and password sign-in. You can keep that, or switch to your own sign-in provider (see below).

## Admins

**Admins** lists everyone who can use the dashboard. Everyone listed is a full admin: they can manage projects, other admins and sign-in settings.

- **With passwords:** **Add admin** creates an invite link. If the server can send email, it's emailed to them (untick **Email them the invite link** to get it yourself); otherwise you get it to send them yourself, privately. Anyone with the link can set the password. For someone who forgot their password, use **Email reset link** (or **Reset link** / **Show link**): it works once, for 72 hours, and signs them out everywhere when used. With email, people can also use **Forgot your password?** on the sign-in page themselves, and someone who has lost your workspace's address can ask for it with **Email me my workspaces** at `/login`.
- **Emails** come from the server, name your organization and the admin who sent them, and contain nothing else you type. Your organization can send at most 30 an hour (and 10 more from **Forgot your password?**).
- **With your own provider:** **Add admin** needs only their email. They sign in with the provider using that email, which the provider must have verified. If the server can send email, they get one saying where to sign in. People let in by a rule (see [Who gets in](#who-gets-in)) appear here after their first sign-in.
- **Disable** keeps someone out (dashboard, API tokens and AI assistants) until you enable them again. **Remove** deletes them and revokes their API tokens. Someone who joined by a rule can sign in again after being removed, so disable them instead.
- You can't disable or remove yourself, and a tenant always keeps at least one active admin.

Adding, disabling and removing admins, creating API tokens and changing sign-in settings ask you to sign in again if your last sign-in was more than 15 minutes ago.

**Audit log** (on the Admins page) lists sign-ins, failed sign-ins, changes to admins, sign-in settings and API tokens, and project creation, deletion and key rotation, with the IP address. Actions taken by the server operator are listed too, marked "(server operator)".

## Using your own sign-in provider

**Admins → Sign-in settings** lets your tenant sign in with Google, Microsoft Entra ID, Keycloak or any other OpenID Connect provider instead of passwords. It needs `ENCRYPTION_KEY` on the server; the page says so if it's missing.

Nothing changes until you activate new settings:

1. **Register the app at your provider** (provider steps below). The redirect URI to register is shown on the settings page: `https://changelog.example.com/<tenant>/login/oidc/callback`.
2. **Save as new settings.** The client secret is stored encrypted and never shown again.
3. **Test sign-in.** Sign in at the provider as yourself. This checks the settings and the rules for your own account, and signs nobody in. A test is good for 24 hours, and only for the exact settings tested: change anything and test again.
4. **Activate.** Everyone, including you, is signed out. From then on everyone signs in with the provider; passwords and invite links stop working. Existing admins are matched to their provider accounts by verified email the first time they sign in.

To go back, **Switch to email and password** under **Now**. You choose your own new password there; everyone is signed out, and the other admins need new invite links from the Admins page.

### Who gets in

Admins you add on the Admins page can always sign in, once the provider has verified their email. The settings can let more people with a verified email join as admins on their first sign-in:

- **Allowed email domains:** anyone with a verified email at these domains.
- **Claim:** anyone whose ID token, access token or userinfo has this value in this claim, for example `groups` containing an id, or `resource_access.changelog-alert.roles` containing `changelog-admin` in Keycloak. Dots reach nested claims.
- **Required:** refuse everyone without the claim, including admins you added. Use it to make your provider the only place access is granted.
- **Google Workspace domain** (Google only): only accounts of that Workspace can sign in at all.

These rules are checked at every sign-in, and on every request from an AI assistant that signed in with the provider. Disabled admins are always refused.

### Google

1. In the [Google Cloud console](https://console.cloud.google.com/), choose or create a project. Under **Google Auth Platform → Branding** (the OAuth consent screen), set the app name. For a Google Workspace, choose **Internal** as the audience so only your organization can use it.
2. **Clients → Create client:** type **Web application**. Under **Authorized redirect URIs**, add the redirect URI from the settings page.
3. In Sign-in settings, choose **Google**, and enter the client ID and secret.
4. Optional: enter your **Google Workspace domain** to refuse personal Google accounts, and add your domain under **Allowed email domains** so your colleagues can join without being added one by one.

Google doesn't sign people out of Google when they sign out of the dashboard.

### Microsoft Entra ID

1. In the [Entra admin center](https://entra.microsoft.com/), **App registrations → New registration**. Supported account types: **Accounts in this organizational directory only**. Redirect URI: platform **Web**, the redirect URI from the settings page.
2. **Certificates & secrets → New client secret.** Copy its **Value**. Note when it expires: sign-in stops working then, until you save a new secret here.
3. **Token configuration → Add optional claim → ID:** add `email` and `xms_edov`. Entra has no `email_verified`; `xms_edov` tells the server the email's domain is verified. Without it, nobody is matched by email.
4. Optional, to let a group in: **Token configuration → Add groups claim**, choose **Security groups**. In Sign-in settings, set the claim to `groups` and the value to the group's **Object ID**.
5. In Sign-in settings, choose **Microsoft Entra ID**, and enter the **Directory (tenant) ID** and **Application (client) ID** from the app's **Overview**, and the secret. Apps for "any Microsoft account" aren't supported.

AI assistants can't sign in with Entra yet: they use API tokens (see [AI assistants](#ai-assistants-mcp)).

### Keycloak

1. In your realm, **Clients → Create client**: OpenID Connect, a client ID such as `changelog-alert`, **Client authentication** on, **Standard flow** only.
2. **Valid redirect URIs:** the redirect URI from the settings page. **Valid post logout redirect URIs:** `https://changelog.example.com/<tenant>/login?signed_out=1`, so signing out of the dashboard also signs people out of Keycloak. **Advanced → Proof Key for Code Exchange:** `S256`.
3. Copy **Credentials → Client secret**.
4. In Sign-in settings, choose **Keycloak**, enter the realm URL as the issuer (`https://auth.example.com/realms/acme`), the client ID and the secret.
5. To grant access with a role: create a client role such as `changelog-admin` on the client, give it to people or a group, and set the claim to `resource_access.changelog-alert.roles` (with your client ID) and the value to `changelog-admin`. Tick **Required** if only role holders should get in.

### Other OpenID Connect providers

Any provider that publishes `/.well-known/openid-configuration` and supports the authorization code flow with PKCE. Enter the issuer exactly as its discovery document gives it. Everyone needs an `email` claim. Matching an existing admin by email, and joining through a domain or claim rule, also need `email_verified: true`.

### If nobody can sign in

If your provider breaks, or the client secret expires and nobody can sign in to fix it, ask the server operator for **break-glass**. It switches your tenant back to passwords, signs everyone out, and gives one admin a one-time link to set a password. It's recorded in your audit log. Then fix the provider settings and activate them again.

If the server operator renames your tenant, its address changes: register the new redirect URI (and post logout redirect URI) at your provider. Old addresses redirect for 30 days.

## AI assistants (MCP)

Claude and other AI assistants can write, publish and edit updates through your tenant's MCP endpoint, `https://changelog.example.com/<tenant>/mcp`. They act as the admin who connected them. The URL is on each admin's **Account** page. Details are in [mcp.md](mcp.md). The same tokens work with the [REST API](api.md), for CI, scripts and exports.

- **API tokens** work with any sign-in method. Each admin creates their own under **Account → AI assistants (MCP)**. A token is read only, drafts only (for AI agents and CI: they write drafts a person publishes) or read & write, for all projects or only some, expires after 30, 90 or 365 days, and keeps working until then, even if the admin loses access at your provider. Changing your password doesn't revoke your tokens, but the page then offers to revoke them all; a password reset link does revoke them. Disabling or removing the admin revokes theirs.
- **Signing in with your provider** (Google, Keycloak and other providers whose access tokens are JWTs; not Entra) lets an assistant send people to your provider instead:
  1. Register another client at your provider, used only for AI assistants on this server: not the dashboard's client, and not one shared with other services. For Claude, its redirect URIs are `https://claude.ai/api/mcp/auth_callback` (claude.ai and Claude Desktop) and `http://localhost:33418/callback` (Claude Code). With Keycloak, make it a public client and add an **Audience** mapper that puts the dashboard client's ID in the access token's `aud`.
  2. Enter its client ID under **Sign-in settings → AI assistants (MCP)** and save.
  3. In Claude, add a custom connector with the MCP URL, and under **Advanced settings** enter the assistant client's ID (and secret, if it has one).

  Access then follows your membership rules on every request. Switching provider or back to passwords clears the list.
