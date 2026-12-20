#!/bin/sh
# Drop root at start (Unraid convention: PUID/PGID, default 99/100).
set -e
PUID="${PUID:-99}"
PGID="${PGID:-100}"

if [ "$(id -u)" = "0" ]; then
  for d in ${DATA_DIR:-/data}; do
    mkdir -p "$d"
    # Check every file, not only the folder: data written by older root
    # images can sit inside a folder that already has the right owner.
    # find stops at the first mismatch, so an up-to-date folder costs little.
    if [ -n "$(find "$d" \( ! -user "$PUID" -o ! -group "$PGID" \) -print -quit)" ]; then
      chown -R "$PUID:$PGID" "$d"
    fi
  done
  exec gosu "$PUID:$PGID" "$@"
fi
exec "$@"
