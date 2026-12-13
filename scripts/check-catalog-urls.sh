#!/bin/bash
# HEAD every Kiwix URL the Library catalog points at and fail on any
# non-200. Catches pins that download.kiwix.org has rotated out.
#
# Usage: scripts/check-catalog-urls.sh [-v]
#   -v  print every URL with its status, not only the failures
# Exit 0 when every URL returns 200, 1 otherwise. Network required;
# writes nothing.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/kiwix-resolve.sh
source "$SCRIPT_DIR/lib/kiwix-resolve.sh"

VERBOSE=0
[ "${1:-}" = "-v" ] && VERBOSE=1

urls() {
    # Knowledge: the FILE field of every CATALOG entry.
    sed -n '/^CATALOG=($/,/^)$/p' "$SCRIPT_DIR/download-knowledge.sh" \
        | grep -E '^\s*"' \
        | awk -F'|' -v m="$KIWIX_MIRROR" '{ print m "/" $2 }'
    # Wikipedia editions.
    grep -oE 'FILE="[^"]+\.zim"' "$SCRIPT_DIR/download-wikipedia.sh" \
        | sed -E "s|FILE=\"(.*)\"|$KIWIX_MIRROR/wikipedia/\1|"
}

export -f kiwix_url_status
results=$(urls | xargs -P 8 -I{} bash -c 'printf "%s %s\n" "$(kiwix_url_status "$1")" "$1"' _ {})

total=$(printf '%s\n' "$results" | grep -c . || true)
bad=$(printf '%s\n' "$results" | grep -v '^200 ' || true)

if [ "$VERBOSE" -eq 1 ]; then
    printf '%s\n' "$results" | sort -k2
fi
if [ -n "$bad" ]; then
    echo "FAILED: $(printf '%s\n' "$bad" | grep -c .) of $total catalog URLs are not 200:"
    printf '%s\n' "$bad" | sort -k2
    exit 1
fi
echo "CATALOG URLS OK ($total checked, all 200)"
