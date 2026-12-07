#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
export CATALOG_DATA_DIR="${CATALOG_DATA_DIR:-$HOME/otra-vuelta-data}"
mkdir -p -- "$CATALOG_DATA_DIR"
CATALOG_DATA_DIR="$(cd -- "$CATALOG_DATA_DIR" && pwd)"

exec 9>"$CATALOG_DATA_DIR/refresh.lock"
if ! flock -n 9; then
  echo 'Ya hay una actualización del catálogo en curso.' >&2
  exit 1
fi

origin='https://data.metabrainz.org/pub/musicbrainz/data/fullexport'
snapshot="$(curl -fsSL --retry 3 --max-time 30 "$origin/LATEST" | tr -d '\r\n')"
if [[ ! "$snapshot" =~ ^[0-9]{8}-[0-9]{6}$ ]]; then
  echo 'MetaBrainz devolvió un identificador de publicación inesperado.' >&2
  exit 1
fi
if [[ -f "$CATALOG_DATA_DIR/musicbrainz.sqlite" && -f "$CATALOG_DATA_DIR/snapshot" ]] &&
   [[ "$(cat -- "$CATALOG_DATA_DIR/snapshot")" == "$snapshot" ]]; then
  echo "El catálogo ya contiene $snapshot."
  exit 0
fi

download="$CATALOG_DATA_DIR/download-$snapshot"
mkdir -p -- "$download"
curl -fsSL --retry 3 --max-time 30 "$origin/$snapshot/SHA256SUMS" -o "$download/SHA256SUMS"
curl -fL --retry 3 --continue-at - "$origin/$snapshot/mbdump.tar.bz2" -o "$download/mbdump.tar.bz2"
(
  cd -- "$download"
  awk '$2 == "*mbdump.tar.bz2" || $2 == "mbdump.tar.bz2"' SHA256SUMS | sha256sum --check --strict
)
python3 "$root/server/import-catalog.py" "$download/mbdump.tar.bz2" "$CATALOG_DATA_DIR/musicbrainz.sqlite"
printf '%s\n' "$snapshot" > "$CATALOG_DATA_DIR/snapshot"
if [[ "${CATALOG_IMPORT_ONLY:-0}" != 1 ]]; then
  if docker compose -f "$root/server/catalog.compose.yml" ps --status running --quiet catalog | grep -q .; then
    docker compose -f "$root/server/catalog.compose.yml" restart catalog
  fi
fi
rm -- "$download/mbdump.tar.bz2" "$download/SHA256SUMS"
rmdir -- "$download"
