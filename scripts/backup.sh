#!/usr/bin/env bash
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
# Writes one archive with the database (held mail and the queue included), .env and secrets/. Usage: sudo scripts/backup.sh [folder] [days to keep]
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
DEST="${1:-$ROOT/backups}"
KEEP_DAYS="${2:-7}"
[[ $EUID -eq 0 ]] || { echo "Run this with sudo." >&2; exit 1; }
[[ "$KEEP_DAYS" =~ ^[0-9]+$ ]] || { echo "Days to keep must be a number." >&2; exit 2; }

umask 077
[[ -n "$(cd "$ROOT" && docker compose ps -q db 2>/dev/null)" ]] || { echo "The bundled database is not running. For your own PostgreSQL, use its backup tools, and copy .env and secrets/." >&2; exit 1; }
install -d -m 0700 "$DEST"
# On the same disk as the result, which can be larger than /tmp.
work="$(mktemp -d -p "$DEST")"
compose() { docker compose --project-directory "$ROOT" "$@"; }
trap 'rm -rf "$work"' EXIT
compose exec -T db pg_dump -U postgres -Fc algomail >"$work/algomail.dump"
# An unreadable dump must not count as a backup.
compose exec -T db pg_restore --list <"$work/algomail.dump" >/dev/null
cp -a "$ROOT/.env" "$ROOT/secrets" "$work/"
file="$DEST/algomail-enterprise-$(date +%Y-%m-%d-%H%M%S).tar"
tar -C "$work" -cf "$file.part" algomail.dump .env secrets
mv "$file.part" "$file"
find "$DEST" -maxdepth 1 -name 'algomail-enterprise-*.tar' -mtime "+$KEEP_DAYS" -delete
echo "$file ($(du -h "$file" | cut -f1)). It contains keys and private mail: store copies encrypted."
