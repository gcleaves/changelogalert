#!/usr/bin/env bash
# Restore a backup made by scripts/backup.sh into the stack in deploy/,
# REPLACING its database. Use it for disaster recovery and for moving to
# another server.
#
#   ./scripts/restore.sh backups/<stamp> [--yes]
#
# 1. Verify the checksums, show the manifest, refuse a backup from newer code.
# 2. If the stack already holds data, take a safety backup of it first.
# 3. Stop the app, put the database in place, and compare the row counts of
#    every table with the backup (aborts on any difference).
# 4. Start the app and wait for it to be healthy. It migrates an older
#    database forward on start.
#
# Targets another stack with the same Compose variables as backup.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

SVC=changelog-alert
usage() { echo "usage: $0 <backup-dir> [--yes]" >&2; exit 2; }
[[ $# -ge 1 ]] || usage
SRC="$(cd "$1" && pwd)" || usage
YES="${2:-}"

sha() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
manifest() { sed -n "s/^$1=//p" "$SRC/manifest.txt" 2>/dev/null; }
# A one-off container on the app's volume, so it works while the app is stopped.
run() { docker compose run --rm --no-deps -T "$@"; }
cli() { run "$SVC" node --no-warnings=ExperimentalWarning dist/src/cli/backup.js "$@"; }

# --- 1. check the backup ------------------------------------------------------
for f in changelog.db rowcounts.txt SHA256SUMS; do
  [[ -f $SRC/$f ]] || { echo "missing $SRC/$f" >&2; exit 1; }
done
(cd "$SRC" && sha -c SHA256SUMS)

echo "--- backup manifest"
cat "$SRC/manifest.txt" 2>/dev/null || echo "(no manifest)"
echo "---"

docker compose build -q "$SVC"
code_schema="$(cli schema | sed -n 's/^code=//p')"
backup_schema="$(manifest schema)"
if [[ -n $backup_schema && $backup_schema -gt $code_schema ]]; then
  echo "The backup's schema ($backup_schema) is newer than this code's ($code_schema). Deploy the code it came from first." >&2
  exit 1
fi
here="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
[[ "$(manifest code)" == "$here" ]] || echo "note: backup taken with code $(manifest code), this checkout is $here"
project="$(docker compose config | sed -n 's/^name: //p' | head -1)"
[[ "$(manifest project)" == "$project" ]] || echo "note: backup is from project '$(manifest project)', restoring into '$project'"

if [[ $YES != --yes ]]; then
  read -r -p "This REPLACES the database of '$project'. Type 'restore' to continue: " answer
  [[ $answer == restore ]] || { echo "aborted"; exit 1; }
fi

# --- 2. safety backup ---------------------------------------------------------
if [[ -n "$(docker compose ps -q --status running "$SVC")" ]]; then
  echo "taking a safety backup of the current data first"
  ./scripts/backup.sh
fi

# --- 3. replace the database --------------------------------------------------
docker compose stop "$SVC"
# Written under a temporary name and moved into place, with the old WAL files
# removed. $DATABASE_PATH expands inside the container, hence the single quotes.
# shellcheck disable=SC2016
run --entrypoint sh "$SVC" -c '
  set -e
  db="$DATABASE_PATH"
  cat > "$db.restore"
  rm -f "$db-wal" "$db-shm"
  mv "$db.restore" "$db"
' < "$SRC/changelog.db"

if ! diff <(cli counts) "$SRC/rowcounts.txt"; then
  echo "row counts differ from the backup (above); the app has NOT been started" >&2
  exit 1
fi
echo "row counts match the backup"

# --- 4. start -----------------------------------------------------------------
docker compose up -d "$SVC"
for _ in $(seq 1 40); do
  status="$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q "$SVC")" 2>/dev/null || true)"
  if [[ $status == healthy ]]; then echo "restored and healthy"; exit 0; fi
  sleep 3
done
echo "the app did not become healthy (last status: ${status:-unknown})" >&2
docker compose logs --tail 60 "$SVC" >&2
exit 1
