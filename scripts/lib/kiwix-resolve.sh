#!/bin/bash
# Resolve Kiwix catalog pins against what download.kiwix.org publishes now.
#
# Kiwix keeps only the last few dated editions of each book
# (<book>_<YYYY-MM>.zim), so a pinned filename eventually returns 404.
# These helpers let the download scripts fall back to the newest edition
# of the same book instead of failing. Sourced by download-knowledge.sh,
# download-wikipedia.sh and check-catalog-urls.sh.

KIWIX_MIRROR="${KIWIX_MIRROR:-https://download.kiwix.org/zim}"

# kiwix_book_base <filename>
# Strips the trailing _YYYY-MM.zim. Prints nothing for an undated name.
kiwix_book_base() {
    local name="$1" base
    base="${name%_[0-9][0-9][0-9][0-9]-[0-9][0-9].zim}"
    [ "$base" != "$name" ] && printf '%s' "$base"
}

# kiwix_url_status <url>
# Prints the final HTTP status after redirects (000 when unreachable).
kiwix_url_status() {
    curl -sIL -o /dev/null -w '%{http_code}' --max-time 20 "$1" 2>/dev/null || true
}

_kiwix_regex_escape() {
    printf '%s' "$1" | sed 's/[][\.*^$+?(){}|]/\\&/g'
}

# kiwix_newest_edition <dir/filename.zim>
# Prints dir/<newest dated edition of the same book> from the mirror's
# directory listing, or nothing if the listing is unreachable or the
# book is no longer published.
kiwix_newest_edition() {
    local rel="$1" dir name base re listing
    dir=$(dirname "$rel")
    name=$(basename "$rel")
    base=$(kiwix_book_base "$name")
    [ -n "$base" ] || return 0
    listing=$(curl -sSL --max-time 60 "$KIWIX_MIRROR/$dir/" 2>/dev/null) || return 0
    re="href=\"$(_kiwix_regex_escape "$base")_[0-9]{4}-[0-9]{2}\.zim\""
    printf '%s' "$listing" \
        | grep -oE "$re" \
        | sed -E 's/^href="//; s/"$//' \
        | sort | tail -n 1 \
        | sed "s|^|$dir/|"
}

# kiwix_local_edition <zim_dir> <pinned filename>
# Prints the newest same-book file in <zim_dir> whose date is at least
# the pinned date (so an older installed edition never counts), or
# nothing.
kiwix_local_edition() {
    local dir="$1" name="$2" base pinned_date f d best=""
    base=$(kiwix_book_base "$name")
    [ -n "$base" ] || return 0
    pinned_date="${name#"$base"_}"
    pinned_date="${pinned_date%.zim}"
    for f in "$dir/$base"_[0-9][0-9][0-9][0-9]-[0-9][0-9].zim; do
        [ -f "$f" ] || continue
        f=$(basename "$f")
        d="${f#"$base"_}"
        d="${d%.zim}"
        if [[ ! "$d" < "$pinned_date" ]]; then
            best="$f"
        fi
    done
    printf '%s' "$best"
}
