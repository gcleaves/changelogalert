#!/usr/bin/env bash
# Off-site backups to S3 (or any S3-compatible store) with restic.
#
#   ./scripts/backup-offsite.sh            local backup (backup.sh), then an
#                                          encrypted copy to S3, then retention
#   ./scripts/backup-offsite.sh snapshots  list what's in S3
#   ./scripts/backup-offsite.sh fetch [ID] download a snapshot (default: latest)
#                                          into backups/s3-<ID>-<stamp>/, ready
#                                          for ./scripts/restore.sh
#   ./scripts/backup-offsite.sh check      verify the S3 repository
#
# Settings come from deploy/backup.env (copy backup.env.example). Restic runs
# from its Docker image, so nothing needs installing on the host. The S3 copy is
# encrypted with RESTIC_PASSWORD: without it the backups can't be read, so keep
# it outside this server, in your password manager.
#
# Snapshots are tagged with the Compose project name (e.g. changelog-alert), so
# several stacks can share one repository.
#
# Retention in S3 (override in backup.env):
#   RESTIC_KEEP_DAILY=14  RESTIC_KEEP_WEEKLY=8  RESTIC_KEEP_MONTHLY=12
set -euo pipefail
cd "$(dirname "$0")/.."

ENV_FILE="${BACKUP_ENV_FILE:-backup.env}"
IMAGE="restic/restic:0.18.1"

[[ -f $ENV_FILE ]] || { echo "missing deploy/$ENV_FILE (cp backup.env.example backup.env)" >&2; exit 1; }
set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a
: "${RESTIC_REPOSITORY:?set in $ENV_FILE}" "${RESTIC_PASSWORD:?set in $ENV_FILE}"

PROJECT="$(docker compose config | sed -n 's/^name: //p' | head -1)"
[[ -n $PROJECT ]] || { echo "could not read the Compose project name" >&2; exit 1; }

# restic <docker-run-args...> -- <restic-args...>
restic() {
  local run=()
  while [[ $1 != -- ]]; do run+=("$1"); shift; done; shift
  docker run --rm -i --hostname "$PROJECT" \
    -e RESTIC_REPOSITORY -e RESTIC_PASSWORD -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY \
    -e AWS_DEFAULT_REGION -e RESTIC_CACHE_DIR=/cache -v "$PROJECT-restic-cache:/cache" \
    "${run[@]}" "$IMAGE" "$@"
}

case "${1:-backup}" in
  backup)
    out="$(./scripts/backup.sh)"; echo "$out"
    dest="$(sed -n 's/^backup written to //p' <<<"$out")"
    [[ -d $dest ]] || { echo "backup.sh did not report a backup folder" >&2; exit 1; }

    if ! restic -- cat config >/dev/null 2>&1; then
      echo "initialising restic repository $RESTIC_REPOSITORY"
      restic -- init
    fi
    # Always the same path inside the container, so every snapshot is one series.
    restic -v "$PWD/$dest:/changelog-alert-backup:ro" -- backup --host "$PROJECT" --tag changelog-alert /changelog-alert-backup
    restic -- forget --host "$PROJECT" --prune \
      --keep-daily "${RESTIC_KEEP_DAILY:-14}" --keep-weekly "${RESTIC_KEEP_WEEKLY:-8}" \
      --keep-monthly "${RESTIC_KEEP_MONTHLY:-12}"
    echo "off-site copy of $dest done"
    ;;
  snapshots)
    restic -- snapshots --host "$PROJECT"
    ;;
  fetch)
    id="${2:-latest}"
    dest="backups/s3-$id-$(date +%Y%m%d-%H%M%S)"
    umask 077
    mkdir -p "$dest"
    # As the calling user, so the restored files are readable by restore.sh.
    restic --user "$(id -u):$(id -g)" -v "$PWD/$dest:/restore" -- \
      restore "$id:/changelog-alert-backup" --host "$PROJECT" --target /restore --no-cache
    echo "fetched into deploy/$dest"
    echo "restore it with: ./scripts/restore.sh $dest"
    ;;
  check)
    restic -- check --read-data-subset=10%
    ;;
  *)
    echo "usage: $0 [backup|snapshots|fetch [ID]|check]" >&2; exit 2
    ;;
esac
