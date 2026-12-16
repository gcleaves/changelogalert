#!/usr/bin/env bash
# Back up Changelog Alert into deploy/backups/<stamp>/. scripts/backup-offsite.sh
# runs this and then copies the result to S3; use that one from cron.
# Restore with scripts/restore.sh.
#
# Each backup holds:
#   changelog.db     a consistent copy of the SQLite database (VACUUM INTO, taken
#                    while the app runs), integrity-checked before it's kept
#   rowcounts.txt    rows per table, checked by restore.sh
#   manifest.txt     project, PUBLIC_URL, code version, schema version
#   SHA256SUMS       checked by restore.sh before it changes anything
#
# The database is everything: projects, entries, read state, admins and the
# projects' identity secrets. Not included: .env (holds OIDC_CLIENT_SECRET);
# keep a copy in your password manager with the restic password.
#
# Targets the stack in deploy/ (its .env and docker-compose.yml). For another
# stack, set the standard Compose variables (COMPOSE_PROJECT_NAME, COMPOSE_FILE).
#
# BACKUP_KEEP_DAYS (default 7): delete local backups older than this. 0 keeps all.
set -euo pipefail
cd "$(dirname "$0")/.."

SVC=changelog-alert
KEEP_DAYS="${BACKUP_KEEP_DAYS:-7}"
DEST="backups/$(date +%Y%m%d-%H%M%S)"
umask 077
mkdir -p "$DEST"

sha() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
cli() { docker compose exec -T "$SVC" node --no-warnings=ExperimentalWarning dist/src/cli/backup.js "$@"; }

# The copy is written next to the database (the container's root is read-only),
# streamed out through stdout so it belongs to whoever runs this script, then removed.
TMP=/app/data/.backup.db
trap 'docker compose exec -T "$SVC" rm -f "$TMP" >/dev/null 2>&1 || true' EXIT
cli snapshot "$TMP" > "$DEST/rowcounts.txt"
docker compose exec -T "$SVC" cat "$TMP" > "$DEST/changelog.db"

{
  echo "created=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "project=$(docker compose config | sed -n 's/^name: //p' | head -1)"
  echo "public_url=$(docker compose exec -T "$SVC" printenv PUBLIC_URL 2>/dev/null || echo unknown)"
  echo "code=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
  echo "schema=$(cli schema "$TMP" | sed -n 's/^database=//p')"
} > "$DEST/manifest.txt"

(cd "$DEST" && sha changelog.db rowcounts.txt > SHA256SUMS)

if [[ $KEEP_DAYS -gt 0 ]]; then
  find backups -mindepth 1 -maxdepth 1 -type d -name '20*' -mtime "+$KEEP_DAYS" -exec rm -rf {} +
fi
echo "backup written to $DEST"
