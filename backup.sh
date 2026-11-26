#!/usr/bin/env bash
# Encrypted PostgreSQL export -> release assets of the PRIVATE backup store repository. Needs: pg_dump 17, age, gh.
# Env: BACKUP_ENV (prod|staging), PROD_DATABASE_URL / STAGING_DATABASE_URL, AGE_RECIPIENTS (space-separated
# age public keys; every backup is decryptable by each), BACKUP_REPO (owner/name of the private store),
# GH_TOKEN (fine-grained token: contents read/write on BACKUP_REPO only), RETENTION_DAYS (default 30),
# BACKUP_RECEIPT (optional file: capture time and ciphertext SHA-256 of the verified backup, read by media-backup.mjs).
set -euo pipefail
if [[ "${BACKUP_ENV:-}" == "prod" ]]; then BACKUP_DATABASE_URL="${PROD_DATABASE_URL:-}"; else BACKUP_DATABASE_URL="${STAGING_DATABASE_URL:-}"; fi
if [[ -z "$BACKUP_DATABASE_URL" ]]; then
  echo "::error::No database URL secret for ${BACKUP_ENV:-?}."
  exit 1
fi

umask 077
# The runner image also ships an older default client; the server is PostgreSQL 17.
export PATH="/usr/lib/postgresql/17/bin:$PATH"

: "${BACKUP_ENV:?}" "${AGE_RECIPIENTS:?}" "${GH_TOKEN:?}" "${BACKUP_REPO:?}"
export GH_REPO="$BACKUP_REPO"
[[ "$BACKUP_ENV" =~ ^(prod|staging)$ ]] || { echo "BACKUP_ENV must be prod or staging"; exit 2; }
recipient_args=()
for recipient in $AGE_RECIPIENTS; do
  [[ "$recipient" =~ ^age1[a-z0-9]+$ ]] || { echo "AGE_RECIPIENTS must contain only age public keys"; exit 2; }
  recipient_args+=(-r "$recipient")
done
retention_days="${RETENTION_DAYS:-30}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
captured_at="${stamp:0:4}-${stamp:4:2}-${stamp:6:2}T${stamp:9:2}:${stamp:11:2}:${stamp:13:2}Z"
day="${stamp:0:8}"
tag="backup-${BACKUP_ENV}-${day}"
name="${BACKUP_ENV}-${stamp}.pgdump.age"

export PGSSLMODE=verify-full PGSSLROOTCERT="$PWD/supabase-root-2021.crt" PGCONNECT_TIMEOUT=20
pg_dump --dbname="$BACKUP_DATABASE_URL" --format=custom --compress=6 \
  --schema=auth --schema=public --schema=private --schema=request_guard --schema=storage --schema=supabase_migrations \
  --file="$work/dump.pgdump" 2>"$work/pg_dump.err" || { sed -E 's#(postgres(ql)?://)[^@ ]*@#\1***@#g' "$work/pg_dump.err" | tail -5; echo "pg_dump failed"; exit 1; }

entries="$(pg_restore --list "$work/dump.pgdump" | grep -c '^[0-9]')"
size="$(stat -c %s "$work/dump.pgdump")"
(( entries >= 500 && size >= 100000 )) || { echo "Dump implausibly small (entries=$entries bytes=$size)"; exit 1; }

# A per-run identity is added as one more recipient so this run can prove the stored archive decrypts. Its private
# key exists only in $work and is deleted on exit; the long-term recipients' private keys never reach the runner.
age-keygen -o "$work/verify.key" 2>/dev/null
age "${recipient_args[@]}" -r "$(age-keygen -y "$work/verify.key")" -o "$work/$name" "$work/dump.pgdump"
sha="$(sha256sum "$work/$name" | cut -d' ' -f1)"

gh release view "$tag" >/dev/null 2>&1 \
  || gh release create "$tag" --title "Encrypted ${BACKUP_ENV} backups ${day}" \
       --notes "age-encrypted pg_dump archives. Asset labels are ciphertext SHA-256." --latest=false
gh release upload "$tag" "$work/$name#$sha"

# Read the asset back and verify it before reporting success. An asset that fails is deleted, so the release gate
# (scripts/release-preflight.mjs --gate), which trusts every stored archive, never counts an unverified backup.
unverified() { gh release delete-asset "$tag" "$name" --yes >/dev/null 2>&1 || true; echo "$1"; exit 1; }
mkdir "$work/readback"
gh release download "$tag" --pattern "$name" --dir "$work/readback" || unverified "Readback failed"
[[ "$(sha256sum "$work/readback/$name" | cut -d' ' -f1)" == "$sha" ]] || unverified "Readback checksum mismatch"
# Every long-term recipient (plus the per-run identity) holds a key stanza, and the stored bytes decrypt to the dump.
stanzas="$(awk '/^---/{exit} /^-> X25519 /{n++} END{print n+0}' "$work/readback/$name")"
(( stanzas == ${#recipient_args[@]} / 2 + 1 )) || unverified "Recipient stanza count mismatch ($stanzas)"
age -d -i "$work/verify.key" -o "$work/restored.pgdump" "$work/readback/$name" || unverified "Stored archive does not decrypt"
cmp -s "$work/dump.pgdump" "$work/restored.pgdump" || unverified "Decrypted archive differs from the dump"
[[ "$(pg_restore --list "$work/restored.pgdump" | grep -c '^[0-9]')" == "$entries" ]] || unverified "Decrypted archive is not restorable"
rm -f "$work/verify.key" "$work/restored.pgdump"

# Retention: every backup from the last two days, the earliest backup of each older day, nothing older
# than RETENTION_DAYS. Only this environment's backup releases are touched.
now="$(date -u +%s)"
gh api --paginate "repos/$BACKUP_REPO/releases?per_page=100" \
  --jq ".[] | select(.tag_name | startswith(\"backup-${BACKUP_ENV}-\")) | \"\(.id) \(.tag_name)\"" |
  while read -r id release_tag; do
    release_day="${release_tag##*-}"
    age_days=$(( (now - $(date -u -d "$release_day" +%s)) / 86400 ))
    if (( age_days > retention_days )); then
      gh release delete "$release_tag" --yes --cleanup-tag
    elif (( age_days >= 2 )); then
      gh api --paginate "repos/$BACKUP_REPO/releases/$id/assets?per_page=100" --jq '.[] | "\(.name) \(.id)"' |
        sort | tail -n +2 | while read -r _ asset_id; do
          gh api -X DELETE "repos/$BACKUP_REPO/releases/assets/$asset_id"
        done
    fi
  done

echo "backup ok env=${BACKUP_ENV} release=${tag} asset=${name} entries=${entries} dump_bytes=${size} cipher_sha256=${sha}"
if [[ -n "${BACKUP_RECEIPT:-}" ]]; then
  printf '{"capturedAt":"%s","sha256":"%s"}\n' "$captured_at" "$sha" > "$BACKUP_RECEIPT"
fi
