# REST API

A small JSON API for CI, deploy scripts, backups and anything else that isn't an MCP client. It does the same jobs as the [MCP tools](mcp.md), with the same checks, so a draft made from a GitHub Action looks exactly like one made in the dashboard or by Claude. It can also export a project's changes, in the same file as the dashboard's **Export all**.

## Address and tokens

The API lives at `https://<server>/<tenant>/api/v1`, next to the tenant's dashboard (`https://<server>/api/v1` in single-tenant mode). On the hosted service that's `https://changelogalert.com/<your-organization>/api/v1`.

Every request sends an API token, created under **Account → AI assistants (MCP)** in the dashboard:

```
Authorization: Bearer cla_…
```

Each token has one of three levels of access:

| Access | Can |
| --- | --- |
| Read only | Read and export projects and changes |
| Drafts only | Also create drafts and edit drafts. Can't publish, edit what's published or scheduled, delete, or change projects. For AI agents and CI jobs that draft updates for a person to review |
| Read & write | Everything below, including publishing. For the deploy job that publishes a release |

A token can also be limited to some projects when you create it. The others then answer **404**, as if they didn't exist, and `GET /projects` leaves them out.

Tokens expire after 30, 90 or 365 days and stop working when their admin is disabled or removed. Sign-ins with Keycloak or another provider work on the MCP endpoint only; the REST API takes API tokens. Requests from browsers (with an `Origin` header) are refused.

## Routes

`:project` is a project's slug or id. Bodies are JSON (`Content-Type: application/json`), 256 KB at most.

| Method and path | Access | What it does |
| --- | --- | --- |
| `GET /projects` | read | Every project the token can use |
| `GET /projects/:project` | read | A project's settings, languages and statistics |
| `GET /projects/:project/changes` | read | Its changes, newest first. Query: `status` (`draft`, `scheduled`, `published`), `external_ref`, `release`, `limit` (1–200, default 50) |
| `POST /projects/:project/changes` | drafts | Creates a change (fields below). **201** when created; **200** with `already_existed: true` and the existing change when one already has the same `external_ref` |
| `GET /projects/:project/changes/:id` | read | One change, with its Markdown and translations |
| `GET /projects/:project/export` | read | Every change of the project, drafts included, as an [export file](#exporting-a-project) |
| `PATCH /projects/:project/changes/:id` | drafts | Edits it; fields left out are kept, `null` clears. With a drafts-only token, only drafts |
| `POST /projects/:project/changes/:id/publish` | write | Publishes it now, or at `publish_at` in the body |
| `POST /projects/:project/changes/:id/unpublish` | write | Back to draft |
| `DELETE /projects/:project/changes/:id` | write | Deletes it and its statistics |
| `POST /projects/:project/releases/:release/publish` | write | Publishes every draft of a release (drafts dated in the past keep their date). Returns `published` and `already_published`. Running it twice publishes nothing more |

### A change's fields

| Field | |
| --- | --- |
| `title` | Required when creating. 140 characters at most |
| `summary` | One or two sentences, plain text, 280 at most |
| `body_markdown` | The full description in Markdown |
| `category` | `new` (default), `improvement`, `fix` or `announcement` |
| `external_ref` | Where it came from: the pull request or issue URL, or any id up to 500 characters. Unique in the project, which is what makes re-runs safe |
| `release` | The release it ships in, e.g. `v2.4.0`: letters, digits, `.`, `-`, `_` and `+`, 60 at most |
| `publish`, `publish_at` | Publish now, or schedule (ISO 8601). Write access only |
| `show_as_new` | `false` lists it without alerting anyone |
| `pinned`, `ends_at`, `button_text`, `button_link`, `audience`, `translations` | As in [the MCP tools](mcp.md#what-an-assistant-can-do) |

### Exporting a project

`GET /projects/:project/export` answers with the file the dashboard's **Export all** downloads: every change, drafts and scheduled ones included, with its title, summary, Markdown, category, status, date, button, pin, end date, audience, reference, release and translations. Ids and read statistics aren't included. **Import** on a project's Changelog page takes the file, on this server or another one, so it doubles as a backup.

```json
{
  "format": "changelog-alert/updates",
  "version": 1,
  "exported_at": "2026-12-20T09:00:00.000Z",
  "project": { "name": "My app", "slug": "my-app" },
  "updates": [
    {
      "title": "Dark mode",
      "summary": "Easier on the eyes at night.",
      "body_markdown": "Turn it on in **Settings → Appearance**.",
      "category": "new",
      "status": "published",
      "published_at": "2026-12-18T10:00:00.000Z",
      "external_ref": "https://github.com/acme/my-app/pull/123",
      "release": "v2.4.0",
      "translations": { "es": { "title": "Modo oscuro", "summary": "", "body_markdown": "" } }
    }
  ]
}
```

Fields an update doesn't use are left out. Exports are recorded in the tenant's audit log, as in the dashboard.

### Errors

Errors are JSON: `{ "error": "…" }`, and for invalid fields `{ "error": "Some fields are invalid.", "details": [{ "field": "title", "message": "…" }] }`. Unknown fields are refused, so a typo doesn't pass silently.

| Status | Meaning |
| --- | --- |
| 401 | No token, or it's unknown, revoked or expired |
| 403 | The token's access doesn't allow this, or a browser sent it |
| 404 | No such project, change or route |
| 409 | Another change already has this `external_ref` (when editing) |
| 422 | Invalid fields |
| 429 | Too many requests (240 a minute per admin), or too many failed tokens from one address. See `Retry-After` |

## Examples

```bash
API=https://changelogalert.com/acme/api/v1/projects/my-app

# Draft an update for a merged pull request (safe to run twice).
curl --fail-with-body -sS -X POST "$API/changes" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title": "Export large files in seconds", "category": "improvement",
       "external_ref": "https://github.com/acme/my-app/pull/123", "release": "v2.4.0"}'

# Is there already an update for this pull request?
curl -sS -G "$API/changes" -H "Authorization: Bearer $TOKEN" \
  --data-urlencode "external_ref=https://github.com/acme/my-app/pull/123"

# After deploying v2.4.0, publish its updates.
curl --fail-with-body -sS -X POST "$API/releases/v2.4.0/publish" -H "Authorization: Bearer $PUBLISH_TOKEN"

# Save every update to a file (a read-only token is enough).
curl --fail-with-body -sS "$API/export" -H "Authorization: Bearer $READ_TOKEN" -o my-app-updates.json
```

### GitHub Actions: draft an update when a labelled pull request merges

Add a **Drafts only** token as the repository secret `CHANGELOG_ALERT_TOKEN`. A pull request labelled `changelog` gets a draft when it merges: its title, the text under a `## Changelog` heading in its description, its URL as the reference and its milestone (if any) as the release. Someone then rewrites it for users and publishes it, or the deploy job does (below).

```yaml
# .github/workflows/changelog-draft.yml
name: Changelog draft
on:
  pull_request:
    types: [closed]

jobs:
  draft:
    if: github.event.pull_request.merged && contains(github.event.pull_request.labels.*.name, 'changelog')
    runs-on: ubuntu-latest
    steps:
      - name: Draft the update
        env:
          TOKEN: ${{ secrets.CHANGELOG_ALERT_TOKEN }}
          API: https://changelogalert.com/acme/api/v1/projects/my-app
          # Passed as variables, never pasted into the script: a pull request's text can't run as code.
          TITLE: ${{ github.event.pull_request.title }}
          DESCRIPTION: ${{ github.event.pull_request.body }}
          URL: ${{ github.event.pull_request.html_url }}
          RELEASE: ${{ github.event.pull_request.milestone.title }}
        run: |
          NOTES=$(printf '%s\n' "$DESCRIPTION" | awk '/^## Changelog/{f=1; next} /^## /{f=0} f')
          OUT=$(jq -n --arg title "$TITLE" --arg body "$NOTES" --arg ref "$URL" --arg release "$RELEASE" \
            '{title: $title, body_markdown: $body, external_ref: $ref} + (if $release == "" then {} else {release: $release} end)' |
            curl --fail-with-body -sS -X POST "$API/changes" \
              -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" --data @-)
          # An agent may have drafted it already, while the pull request was open: now it's merged, put it in the release.
          if [ -n "$RELEASE" ] && [ "$(jq -r .already_existed <<<"$OUT")" = true ]; then
            jq -n --arg release "$RELEASE" '{release: $release}' |
              curl --fail-with-body -sS -X PATCH "$API/changes/$(jq -r .id <<<"$OUT")" \
                -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" --data @-
          fi
```

If an AI agent already drafted the update while the pull request was open (with the same reference), the workflow keeps that draft and adds the milestone as its release. Milestones must be valid release names (`v2.4.0`, not `Version 2.4`), or the request is refused with 422.

### GitHub Actions: publish a release's updates when it's deployed

In the workflow that deploys a tag, after the deploy step, with a **Read & write** token as `CHANGELOG_ALERT_PUBLISH_TOKEN`:

```yaml
      - name: Publish the release's changelog updates
        env:
          TOKEN: ${{ secrets.CHANGELOG_ALERT_PUBLISH_TOKEN }}
          API: https://changelogalert.com/acme/api/v1/projects/my-app
          RELEASE: ${{ github.ref_name }}
        run: |
          curl --fail-with-body -sS -X POST "$API/releases/$RELEASE/publish" -H "Authorization: Bearer $TOKEN"
```

Only drafts with that release are published, so updates nobody tagged, or that a reviewer took out of the release, stay drafts. If you'd rather a person approves every update, leave this step out and publish from the dashboard: the project's Changelog page offers **Publish v2.4.0** for each release with drafts waiting.
