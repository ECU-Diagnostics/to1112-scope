#!/bin/sh
# Build the console payload that uploads tmcd3.lua to the scope via heredoc and starts it.
# Only GENERATES pl_tmcd3.txt; sending it to the console is done by hand (manually).
# Layout (same as ~/to1112/pl_tmcd2.txt):
#   ^C, background watchdog petter during the upload, heredoc to /tmp/d3.lua,
#   kill the petter, start the daemon (it pets /dev/watchdog itself).
set -e
cd "$(dirname "$0")"
SRC=${1:-tmcd3.lua}
OUT=${2:-pl_tmcd3.txt}
# UI modules are uploaded first as /tmp/uiphys.lua and /tmp/ui.lua (package.path has /tmp/?.lua);
# tmcd3 loads "ui" with pcall(require,"ui"). Set UI=0 to upload the daemon only.
UIFILES="uiphys.lua ui.lua"
[ "${UI:-1}" = 1 ] || UIFILES=""
STRIPDIR=$(mktemp -d)
trap 'rm -rf "$STRIPDIR"' EXIT
prep() {   # prep SRC DEST: checks + strip
  if LC_ALL=C grep -nP '[^\x00-\x7F]' "$1"; then echo "non-ASCII in $1" >&2; exit 1; fi
  if grep -qx 'LUAEOF' "$1"; then echo "heredoc marker inside $1" >&2; exit 1; fi
  if command -v luac >/dev/null; then luac -p "$1"; fi
  # Shrink the console transfer: drop full-line comments, blank lines and indentation
  # (safe: no multi-line strings except ffi.cdef blocks, which have no "--" lines).
  # Set STRIP=0 to upload verbatim.
  if [ "${STRIP:-1}" = 1 ]; then
    sed -e 's/^[ ]*//' -e '/^--/d' -e '/^$/d' "$1" > "$2"
  else
    cp "$1" "$2"
  fi
  if command -v luac >/dev/null; then luac -p "$2"; fi
}
prep "$SRC" "$STRIPDIR/d3.lua"
for f in $UIFILES; do prep "$f" "$STRIPDIR/$f"; done
{
  printf '\003\r'
  printf '{ while :; do printf k; sleep 0.2; done; } >/dev/watchdog & KA=$!\r'
  for f in $UIFILES; do
    printf "cat > /tmp/%s <<'LUAEOF'\r" "$f"
    sed 's/$/\r/' "$STRIPDIR/$f" | tr -d '\n'
    printf 'LUAEOF\r'
  done
  printf "cat > /tmp/d3.lua <<'LUAEOF'\r"
  sed 's/$/\r/' "$STRIPDIR/d3.lua" | tr -d '\n'
  printf 'LUAEOF\r'
  printf 'kill $KA; sleep 0.4; lua /tmp/d3.lua\r'
} > "$OUT"
echo "wrote $OUT ($(wc -c < "$OUT") bytes; daemon $(wc -l < "$STRIPDIR/d3.lua") lines, ui files: ${UIFILES:-none})"
