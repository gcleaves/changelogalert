# Deploying to a VPS behind Cloudflare and Nginx Proxy Manager

The setup:

- **Cloudflare** proxies `changelog.example.com` to your VPS.
- **Nginx Proxy Manager (NPM)** forwards to the app's container (`changelog-alert` by default) over a shared Docker network.
- **No ports** are published on the host.
- **Keycloak** signs admins in to the dashboard. They need a client role on this app's client.
- **SQLite** in a Docker volume holds all the data, backed up nightly to S3 with restic.

The files are in [`deploy/`](../deploy): `docker-compose.yml`, `.env.example`, `backup.env.example` and `scripts/`. The examples use `changelog.example.com`; replace it with your domain.

## 1. Get the code onto the VPS

Do everything on the VPS as the `deploy` user, which must be in the `docker` group. The checkout lives in `/home/deploy/projects/changelog-alert`.

The repo is private, so the checkout fetches with a read-only deploy key. GitHub allows a deploy key on one repository only, so this repo gets its own key and an SSH host alias:

```bash
ssh-keygen -t ed25519 -N '' -f ~/.ssh/changelog-alert -C changelog-alert-deploy
```

```bash
printf 'Host github-changelog-alert\n  HostName github.com\n  User git\n  IdentityFile ~/.ssh/changelog-alert\n  IdentitiesOnly yes\n' >> ~/.ssh/config
```

Add `~/.ssh/changelog-alert.pub` to the repo under **Settings → Deploy keys** (read-only). Then clone through the alias:

```bash
mkdir -p ~/projects && git clone git@github-changelog-alert:<owner>/changelog-alert.git ~/projects/changelog-alert
```

## 2. Find the proxy's Docker network

NPM must share a Docker network with the app's container. To see the networks NPM's container is on:

```bash
docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' $(docker ps -qf "ancestor=jc21/nginx-proxy-manager")
```

Put that name in `PROXY_NETWORK` in step 3. If you already set one up for another app, reuse it.

## 3. Configure

```bash
cd ~/projects/changelog-alert/deploy && cp .env.example .env && chmod 600 .env
```

Fill in `.env`:

| Variable | Value |
|---|---|
| `COMPOSE_PROJECT_NAME`, `CONTAINER_NAME` | `changelog-alert`. NPM forwards to the container name. For a second instance on the same server, give both their own values: see [Several instances on one server](#several-instances-on-one-server). |
| `PROXY_NETWORK` | the network from step 2 |
| `PUBLIC_URL` | `https://changelog.example.com`, exactly as people type it. Dashboard forms are refused from any other address (for example `www.`). |
| `DEFAULT_TENANT_SLUG` | your organization's tenant, e.g. `acme`: the dashboard lives at `https://changelog.example.com/acme/`. Its admins sign in with the provider settings below, or with passwords without them. Can't be one of the reserved names (`api`, `assets`, `login`, `projects`, `mcp`, …). |
| `DEFAULT_TENANT_NAME` | optional: its display name |
| `SINGLE_TENANT` | `true` to serve only that tenant, at `https://changelog.example.com/` with no slug in any URL (see [Single or multi-tenant](#single-or-multi-tenant)) |
| `OIDC_ISSUER_URL` | optional: your realm, e.g. `https://auth.example.com/realms/acme`, or another provider's issuer (step 4). Leave the `OIDC_*` settings out to sign in with passwords |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | the client from step 4 |
| `OIDC_ROLES_CLAIM` | only for a provider other than Keycloak: the claim holding roles or groups, e.g. `roles` or `groups` |
| `OIDC_ADMIN_ROLE` | the role that grants dashboard access (default `changelog-admin`) |
| `OIDC_OPERATOR_ROLE` | optional: the role for the operator console at `/platform`, which creates and deletes tenants, e.g. `changelog-operator`. The console is off until it's set. Use a role of its own, not `OIDC_ADMIN_ROLE` |
| `OIDC_ALLOWED_EMAIL_DOMAINS` | optional: only verified emails in these domains may sign in |
| `DASHBOARD_CHANGELOG` | optional: `tenant/project` holding this app's own release notes, shown under **What's new** in the dashboard and, for anonymous visitors, on the landing page at `/` |
| `MCP_OAUTH_CLIENTS` | optional: the client at the server's provider that Claude signs in with, e.g. `changelog-alert-mcp`. See [mcp.md](mcp.md) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_TLS` | optional: email for invite and reset links. See [Email](#email). |
| `ENCRYPTION_KEY` | optional: `openssl rand -base64 32`. Lets tenants use their own sign-in provider (**Admins → Sign-in settings**) and encrypts the client secrets they store. Keep a copy outside the server: see [Backups](#backups). |

The compose file sets `TRUST_PROXY=true`, so rate limits see each visitor's real IP (from NPM's `X-Forwarded-For`, and Cloudflare's `CF-Connecting-IP` when the request came through Cloudflare). That's safe only because the container publishes no port: don't add a `ports:` mapping.

## 4. Sign-in provider (optional)

The server's own provider signs in the default tenant's admins and the operator console. It's optional: without the `OIDC_*` settings, admins sign in with email and password (create the first with `create-admin`, below), and you manage tenants with the [`tenant` command](#tenants-without-the-console). Keycloak is the default; for another provider, see [Another provider](#another-provider).

### Keycloak

Create a client in your realm:

- **Client type:** OpenID Connect. **Client ID:** the value of `OIDC_CLIENT_ID`, e.g. `changelog-alert`.
- **Client authentication:** on (confidential). **Authentication flow:** Standard flow only.
- **Valid redirect URIs:** `https://changelog.example.com/acme/login/oidc/callback` (with your `DEFAULT_TENANT_SLUG` in place of `acme`) and `https://changelog.example.com/platform/login/callback` (the operator console)
- **Valid post logout redirect URIs:** `https://changelog.example.com/acme/login?signed_out=1` and `https://changelog.example.com/platform?signed_out=1`
- With `SINGLE_TENANT=true`, instead: `https://changelog.example.com/login/oidc/callback` and `https://changelog.example.com/login?signed_out=1` (there's no console)
- **Web origin:** `https://changelog.example.com`
- **Advanced → Proof Key for Code Exchange:** `S256` (the app always uses PKCE; this makes Keycloak insist on it).

Copy **Credentials → Client secret** into `OIDC_CLIENT_SECRET`.

Then the role:

- **Roles → Create role** on **this client**: `changelog-admin` (or whatever you set in `OIDC_ADMIN_ROLE`).
- Give it to the people who should manage changelogs: **Users → (user) → Role mapping → Assign role → Filter by clients**, or give it to a group.

Keycloak puts client roles in the access token by default, which is where the app reads them, so no extra mapper is needed. (A *User Client Role* mapper that adds them to the ID token also works.)

How access works:

- There's no setup step. Whoever signs in holding the role becomes an admin and appears under **Admins**.
- Without the role, Keycloak signs the person in but the dashboard refuses them, with a message naming the role and client.
- The role is checked at every sign-in. Dashboard sessions last at most 24 hours (`SESSION_MAX_HOURS`), so removing the role in Keycloak locks someone out within a day. To lock them out at once, also remove them under **Admins**, which ends their sessions.
- **Sign out** ends the Keycloak session too.

### Another provider

Any OpenID Connect provider that can put roles or groups in its ID token works: Microsoft Entra ID, Okta, Auth0, Authentik, Zitadel and others. Register a web application with the same redirect and sign-out URIs as above, then set:

- `OIDC_ISSUER_URL`: the provider's issuer (the `issuer` in its `/.well-known/openid-configuration`), with `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`.
- `OIDC_ROLES_CLAIM`: the claim that holds roles or groups. `roles` for Entra app roles (define `changelog-admin` and `changelog-operator` app roles on the registration and assign them), `groups` for Okta (add a groups claim to the ID token), or your namespaced claim for Auth0 (added by an Action).
- `OIDC_ADMIN_ROLE` and `OIDC_OPERATOR_ROLE`: the values in that claim. With groups, use the group names, or the ids for providers that send ids (Entra does for groups).
- `OIDC_DISPLAY_NAME`: the button's label, such as `Microsoft` (default `single sign-on`).

Signing in again (for the console and for managing admins) asks the provider to show its sign-in screen (`prompt=login`, `max_age=0`). Google can't be used here: it sends no roles or groups. Tenants can still use Google for their own sign-in.

### Break-glass and the operator console

**Break-glass:** if the provider is down, set `PASSWORD_LOGIN=true` in `.env`, restart (`docker compose up -d`), and create a password admin:

```bash
docker compose exec changelog-alert node --no-warnings=ExperimentalWarning dist/src/cli/create-admin.js you@example.com
```

If that admin already exists, this resets their password, enables them if they were disabled and signs them out everywhere. If they have API tokens, it asks whether to revoke those too. A script can't answer, so without a terminal it revokes them; add `--keep-tokens` to keep them.

Turn `PASSWORD_LOGIN` off again afterwards.

**Operator console.** `https://changelog.example.com/platform` lists the tenants and creates, renames, disables and deletes them. Set `OIDC_OPERATOR_ROLE`, create that role like the admin role, and give it only to yourself (and anyone else who runs the server). The provider asks for your password every time you open the console. A new tenant's first admin gets a one-time invite link, shown once in the console: send it to them privately. They set a password and can then switch the tenant to its own sign-in provider: send them the [tenant admin guide](tenant-admins.md).

**Tenants with their own provider.** A tenant can replace the server's Keycloak (or passwords) with its own provider under **Admins → Sign-in settings**; the server's Keycloak then no longer signs anyone in to that tenant, and its MCP sign-in stops too (API tokens keep working). If a tenant's provider breaks and nobody can sign in, use **Break-glass** on the tenant's page in the operator console: it switches the tenant to passwords and gives you a one-time link for one of its admins. The default tenant gets a **Use the server's Keycloak again** button there afterwards. Without the console (Keycloak itself down), use the command line:

```bash
docker compose exec changelog-alert node --no-warnings=ExperimentalWarning dist/src/cli/sign-in-method.js --tenant acme password
docker compose exec changelog-alert node --no-warnings=ExperimentalWarning dist/src/cli/create-admin.js --tenant acme you@example.com
```

`sign-in-method --tenant acme default` returns the default tenant to the server's Keycloak. Both sign everyone in the tenant out and are recorded in its audit log.

### Tenants without the console

The `tenant` command does what the console does, from the server's shell, with or without a sign-in provider:

```bash
docker compose exec changelog-alert node --no-warnings=ExperimentalWarning dist/src/cli/tenants.js list
docker compose exec changelog-alert node --no-warnings=ExperimentalWarning dist/src/cli/tenants.js create acme boss@acme.example "Acme Inc"
```

`create` prints a one-time invite link for the first admin (72 hours): send it to them privately. The other commands are `rename <slug> <new slug> [new name]`, `disable <slug>`, `enable <slug>` and `delete <slug> --confirm <slug>`. Each is recorded in the tenant's audit log as done from the command line. Locally: `npm run tenant -- list`.

**Rotating `ENCRYPTION_KEY`:** move the old key to `ENCRYPTION_KEY_PREVIOUS` (comma-separated if there are several), set a new `ENCRYPTION_KEY` and restart. Old secrets still decrypt, and each is re-encrypted with the new key when its tenant next saves sign-in settings.

### Single or multi-tenant

The same code runs either way; `SINGLE_TENANT` picks.

- **`SINGLE_TENANT=true`:** one organization, served at the root: `https://changelog.example.com/projects`, `/mcp`, `/login/oidc/callback`, as before tenants existed. There's no operator console, so no one can add a tenant from the web. The tenant is `DEFAULT_TENANT_SLUG` (which then never appears in a URL), or the only one in the database.
- **Off (the default):** each tenant lives at `/<tenant>/`, and the operator console at `/platform` (with `OIDC_OPERATOR_ROLE`) or the [`tenant` command](#tenants-without-the-console) creates more.

Switching changes URLs, not data, so you can start single and turn it off later. After switching, update the Keycloak redirect URIs and MCP client addresses to the new form. Old URLs with the slug (`/acme/projects`) redirect to the root in single mode. If the database already holds several tenants, single mode needs `DEFAULT_TENANT_SLUG` to say which one to serve; the others are kept but can't be reached.

### Several instances on one server

You can run more than one instance on the same VPS and proxy network, for example a multi-tenant one and a single-tenant one, each from its own checkout with its own `.env`, domain and Keycloak client. Give each checkout its own `COMPOSE_PROJECT_NAME` and `CONTAINER_NAME`, and have NPM forward each domain to its own `CONTAINER_NAME`.

**Never forward to `changelog-alert` while two instances share the proxy network.** Docker also gives every container its compose service name, and that is `changelog-alert` in every checkout. So on the shared network, `changelog-alert` names all the instances at once, and NPM sends each request to one of them at random. Pages seem to work, but signing in fails or lands on the other instance's domain, because the steps of one sign-in reach different apps. Use a container name no other container has, such as `changelog-second`, and don't name it `changelog-alert`.

Changing `CONTAINER_NAME` of a running instance is safe: run `docker compose up -d` to recreate the container, then update NPM's Forward Hostname. Don't change `COMPOSE_PROJECT_NAME` of a running instance: the data volume is named after it (`<project>_data`), so a new name starts with an empty database.

To check which app answers a domain, request a page that only one of them serves several times. For example, a single-tenant instance answers `/login` with its sign-in page, while a multi-tenant one shows the workspace finder (**Which one are you signing in to?**) there. In the loop below, `/projects` redirects to `/login` on a single-tenant instance and to `/<tenant>/projects` on a multi-tenant one:

```bash
for i in 1 2 3 4 5 6; do curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' "https://changelog.example.com/projects?n=$i"; done
```

### Upgrading a server from before tenants

The first start of a version with tenants moves the existing projects, changes and admins into the tenant named by `DEFAULT_TENANT_SLUG`. Without that setting the server refuses to start and changes nothing.

To stay single-tenant, add `DEFAULT_TENANT_SLUG=acme` and `SINGLE_TENANT=true` to `.env` and deploy: URLs, the Keycloak client and MCP clients stay as they are. Everyone signs in again once.

To go multi-tenant, before deploying:

1. Add `DEFAULT_TENANT_SLUG=acme` to `.env`.
2. In Keycloak, change the client's redirect URI to `https://changelog.example.com/acme/login/oidc/callback` and the post logout redirect URI to `https://changelog.example.com/acme/login?signed_out=1`.
3. If `DASHBOARD_CHANGELOG` is set, a bare project slug keeps working (it means the default tenant).
4. Update MCP clients to `https://changelog.example.com/acme/mcp`. The old `/mcp` answers with an error naming the new address. API tokens keep working.

Everyone signs in again once. Old dashboard bookmarks (`/projects/...`) redirect to the tenant; `/` itself is a public page about the service, and `/login` asks which workspace to sign in to (it remembers the last one each browser signed in to), so share the tenant's own address (`/<tenant>/`) with its admins. Embedded widgets are unaffected: they find projects by public key.

### Email

Without email, inviting an admin or resetting a password gives the admin (or the operator) a one-time link to send by hand. With email, the dashboard and the console send it instead (a box on each form, ticked by default except for break-glass), the sign-in page gets **Forgot your password?**, and `/login` gets **Email me my workspaces**. Any SMTP service works: your mail provider, Amazon SES, Postmark, Mailgun, Brevo and so on.

```bash
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=changelog@example.com
SMTP_PASSWORD=...
SMTP_FROM=Changelog Alert <changelog@example.com>
```

- **`SMTP_TLS`:** `starttls` (the default on any port but 465) upgrades the connection and refuses to send if the server can't; `tls` (the default on port 465) uses TLS from the start; `none` sends in plain text, only for a relay on the server's own network.
- **`SMTP_FROM`** must be an address your SMTP service may send from. Set up SPF and DKIM for its domain, or the emails land in spam.
- The startup log shows `Email: <host>:<port> (<tls>), from <address>`, or that email is off. If sending fails, the page shows the link instead, with the error, and the server log has the SMTP error (never the link).
- Each tenant can send at most 30 emails an hour from admins and the console, so a tenant admin can't use the server to send mail in bulk, and 10 more from **Forgot your password?**, so strangers can't use up the first budget. Forgot-password is also limited to 5 requests per 15 minutes per IP address (per /64 for IPv6) and 3 emails an hour per admin, and answers the same way whether or not the email is an admin's. A link someone asks for themselves never replaces one an admin or the operator gave them.
- **Email me my workspaces** on `/login` (several tenants only) sends someone the addresses of the workspaces their email can sign in to: where they're an enabled admin who can sign in (not a pending invite), and tenants whose own provider admits their email domain. Disabled tenants are left out, nothing is sent to an address with no workspace, and the page answers the same either way. Its limits are conservative: 3 requests an hour and 10 a day per IP address (per /64), 1 email an hour and 3 a day per address, and 20 emails an hour for the whole server, a budget of its own that no tenant's depends on.
- `SMTP_TLS=none` with `SMTP_USER` and `SMTP_PASSWORD` is refused unless `SMTP_HOST` is `localhost`, `127.0.0.1` or `::1`: the password and the links would cross the network in plain text.

## 5. Cloudflare

- Add a **proxied** (orange cloud) `A` record for `changelog` pointing to the VPS.
- Set **SSL/TLS → Full (strict)**.
- **Caching:** the app sends its own `Cache-Control` headers: `widget.js` is cacheable for 5 minutes, everything else is `no-store`. Don't add a "Cache Everything" rule for this hostname.

## 6. Nginx Proxy Manager

**Proxy Hosts → Add Proxy Host:**

- **Details:**
  - Domain: `changelog.example.com`
  - Scheme: `http`, Forward Hostname: `changelog-alert` (your `CONTAINER_NAME`), Forward Port: `4000`
  - Turn on **Block Common Exploits**.
- **SSL:** request a Let's Encrypt certificate using the **DNS challenge** with a Cloudflare API token (permission *Zone → DNS → Edit*), or add a Cloudflare Origin Certificate as a custom certificate. Turn on **Force SSL** and **HTTP/2**.

## 7. Build and start

```bash
cd ~/projects/changelog-alert/deploy && docker compose up -d --build
```

```bash
docker compose logs -f changelog-alert
```

The log shows the Keycloak issuer, client, role and the redirect URI to register. Open `https://changelog.example.com` and sign in with an account that has the role.

The container runs as an unprivileged user with a read-only filesystem, no capabilities and only the data volume writable. The database schema migrates automatically on start.

## Automatic deployment

`.github/workflows/ci.yml` does two things:

- **Every push and pull request:** type-checks, runs the test suites (including Keycloak sign-in against a fake identity provider), builds, shellchecks the deploy scripts, and builds and starts the Docker image read-only until it's healthy.
- **After that passes on a push to `main`:** the `deploy` job connects to the VPS over SSH as the deploy user and runs, in the checkout:

  ```bash
  git fetch --prune origin && git reset --hard origin/main && cd deploy && docker compose up -d --build
  ```

  It fails if the new container isn't healthy within 2 minutes, and prints the last log lines. Deploys are queued, never run in parallel.

`deploy/.env`, `deploy/backup.env` and `deploy/backups/` are untracked, so the reset never touches them. Any edit to a tracked file on the VPS is discarded.

The deploy job is skipped until `DEPLOY_ENABLED` is `true` and `DEPLOY_HOST` is set. One-time setup:

1. **The VPS checkout fetches on its own.** As the deploy user, `git fetch` in `~/projects/changelog-alert` must work without a prompt: that's the deploy key and alias from step 1.
2. **GitHub can log in to the VPS.** `DEPLOY_SSH_KEY` is the private key whose public half is in the deploy user's `~/.ssh/authorized_keys`. You can reuse the key from your other projects (GitHub can't show a stored secret, so you need the original file).
3. **Repository settings.** From your machine, in this repo:

   ```bash
   gh variable set DEPLOY_HOST --body <VPS address>
   ```

   ```bash
   gh variable set DEPLOY_USER --body deploy
   ```

   ```bash
   gh variable set DEPLOY_PATH --body /home/deploy/projects/changelog-alert
   ```

   ```bash
   gh secret set DEPLOY_SSH_KEY < <private key file>
   ```

   ```bash
   gh variable set DEPLOY_ENABLED --body true
   ```

   The `production` environment is created on the first deploy.

To pause deploys (pushes to `main` still run the checks), delete the switch; set it again to resume:

```bash
gh variable delete DEPLOY_ENABLED
```

The first deploy needs `deploy/.env` to exist, so do steps 1–7 by hand once.

To run the same checks locally before every push: `git config core.hooksPath .githooks`.

## Backups

All the data is one SQLite database in the `data` volume: projects (including their identity secrets), updates, read state and admins. Three scripts in `deploy/scripts/` back it up to S3. Run them from the `deploy` folder.

| Script | What it does |
| --- | --- |
| `backup.sh` | Writes a local backup to `deploy/backups/<date-time>/`: a consistent copy of the database taken while the app runs (`VACUUM INTO`), integrity-checked, plus row counts per table, a manifest and checksums. Local copies are kept for 7 days. |
| `backup-offsite.sh` | Runs `backup.sh`, then sends an encrypted copy to S3 with [restic](https://restic.net) and applies retention. Use this one from cron. Also `snapshots`, `fetch [ID]` and `check`. |
| `restore.sh` | Replaces the database with a backup, after a checksum check and a safety backup of what's there, then checks every table's row count. |

Restic runs from its Docker image, so nothing is installed on the host. Any S3-compatible service works (AWS, Hetzner, Scaleway, Backblaze, OVH).

**Not in the backup:** `.env`, which holds the Keycloak client secret and `ENCRYPTION_KEY`. Keep a copy in your password manager, with the restic password. The database holds tenants' client secrets encrypted under `ENCRYPTION_KEY`: restored without that key, those tenants can't sign in until they're switched back to passwords with `sign-in-method` and set their provider up again.

### Set up off-site backups

1. **Create a private bucket** (or reuse your backup bucket with a new folder) and an access key that can use only that bucket. On AWS, give an IAM user this policy:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       { "Effect": "Allow", "Action": ["s3:ListBucket", "s3:GetBucketLocation"], "Resource": "arn:aws:s3:::my-backups" },
       { "Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], "Resource": "arn:aws:s3:::my-backups/*" }
     ]
   }
   ```

2. **Configure** `backup.env` next to `docker-compose.yml`:

   ```bash
   cd ~/projects/changelog-alert/deploy && cp backup.env.example backup.env && chmod 600 backup.env
   ```

   Fill in `RESTIC_REPOSITORY` (bucket and folder), the access key and `RESTIC_PASSWORD`:

   ```bash
   openssl rand -base64 32
   ```

   **Keep `RESTIC_PASSWORD` in your password manager, with `.env`.** Without it the S3 copy can't be read.

3. **Run it once by hand.** The first run creates the restic repository in the bucket:

   ```bash
   ./scripts/backup-offsite.sh
   ```

   ```bash
   ./scripts/backup-offsite.sh snapshots
   ```

4. **Schedule it** with `crontab -e`: nightly, plus a weekly check that reads back 10% of the S3 copy:

   ```
   45 3 * * * cd /home/deploy/projects/changelog-alert/deploy && ./scripts/backup-offsite.sh >> backups/backup.log 2>&1
   45 4 * * 0 cd /home/deploy/projects/changelog-alert/deploy && ./scripts/backup-offsite.sh check >> backups/backup.log 2>&1
   ```

**Retention:** local copies for 7 days (`BACKUP_KEEP_DAYS`). In S3, restic keeps 14 daily, 8 weekly and 12 monthly snapshots (`RESTIC_KEEP_*` in `backup.env`). Snapshots are tagged with `COMPOSE_PROJECT_NAME`.

### Restore

From a local backup:

```bash
./scripts/restore.sh backups/<date-time>
```

From S3, for example onto a new server set up with steps 1 to 7 and the original `.env` and `backup.env`:

```bash
./scripts/backup-offsite.sh fetch
```

```bash
./scripts/restore.sh backups/s3-latest-<date-time>
```

`fetch` takes a snapshot ID from `snapshots` instead of the latest. `restore.sh` asks you to type `restore` before it changes anything. Then it:

1. checks the checksums, and refuses a backup made by newer code than this checkout;
2. takes a safety backup of the current data, if the app is running;
3. stops the app, puts the database in place and checks every table has the same number of rows as the backup;
4. starts the app and waits for it to be healthy. An older database is migrated forward on start.

## Troubleshooting

- **502 from NPM:** the containers don't share a network, or the container name doesn't match. Check with `docker network inspect <PROXY_NETWORK>`.
- **Sign-in fails or sends you to another instance's domain** (with two instances on the server): NPM forwards to a name both containers answer to. See [Several instances on one server](#several-instances-on-one-server).
- **"Invalid parameter: redirect_uri" on Keycloak's page:** `PUBLIC_URL` and the client's redirect URI must match exactly, including `https`. The app logs the URI it uses at start.
- **"Forbidden: invalid or missing CSRF token" on every form:** you're on a different address from `PUBLIC_URL` (for example `www.`).
- **Signed in to Keycloak but refused by the dashboard:** the account lacks the client role on *this* client; the message names both. Realm roles and roles on other clients don't count.
- **Sign-in shows the wrong Keycloak account:** you're still signed in to Keycloak as someone else. Sign out of Keycloak (or the other app) and try again.
- **"Can't reach Keycloak right now":** the container can't reach `OIDC_ISSUER_URL`. Check with `docker compose exec changelog-alert sh -c 'wget -qO- "$OIDC_ISSUER_URL/.well-known/openid-configuration"'`.
- **A tenant's own provider "can't be reached":** the server only talks to tenants' providers over https, on public addresses, without following redirects, within 5 seconds. A provider on the server's private network (or one whose issuer URL redirects) is refused on purpose. Check the issuer URL the tenant entered against the provider's `/.well-known/openid-configuration`.
- **Nobody in a tenant can sign in** (its provider is down, or its client secret expired): **Break-glass** on the tenant's page in the operator console, as above.
- **Invite emails don't arrive:** check the startup log's `Email:` line and the `[email]` lines after a send. `EAUTH` is the user name or password; `ETLS` or `ESOCKET` usually means the wrong `SMTP_TLS` for the port (465 is `tls`, 587 is `starttls`); `ECONNECTION` means the container can't reach the host (outgoing port 25 is often blocked: use 587). If they're sent but not received, check SPF and DKIM for `SMTP_FROM`'s domain.
- **Widget returns 429 for everyone:** `TRUST_PROXY` isn't on, so all visitors share the proxy's IP. The compose file sets it.
