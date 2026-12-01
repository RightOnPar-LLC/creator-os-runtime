#!/bin/bash
# Iterative ldd check for FreeSWITCH in the ubuntu:24.04 container.
# Usage: fs-ldd.sh <lib1> <lib2> ... (sonames under /usr/lib/x86_64-linux-gnu)
# Mounts the freeswitch tree + /usr/local/lib + each named lib, then
# reports every still-missing library for the binary, fs_cli, and all
# 44 modules. Repeat with the newly found names until the output is
# empty (ldd hides transitive deps behind missing libs, so one pass
# never shows the full set).
set -u
ARGS=(
  -v /usr/local/freeswitch:/usr/local/freeswitch:ro
  -v /usr/local/lib:/usr/local/lib:ro
  -e LD_LIBRARY_PATH=/usr/local/lib:/usr/local/freeswitch/lib
)
for lib in "$@"; do
  ARGS+=(-v "/usr/lib/x86_64-linux-gnu/$lib:/usr/lib/x86_64-linux-gnu/$lib:ro")
done
docker run --rm --user 1000:1000 "${ARGS[@]}" ubuntu:24.04 bash -c '
  echo "== binary =="
  ldd /usr/local/freeswitch/bin/freeswitch 2>&1 | grep -i "not found" || true
  echo "== fs_cli =="
  ldd /usr/local/freeswitch/bin/fs_cli 2>&1 | grep -i "not found" || true
  echo "== mods =="
  for f in /usr/local/freeswitch/lib/freeswitch/mod/*.so; do
    ldd "$f" 2>&1 | grep -i "not found" || true
  done | sort -u
  echo "== done =="
'
