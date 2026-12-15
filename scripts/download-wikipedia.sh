#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
ZIM_DIR="$PROJECT_DIR/zim"
mkdir -p "$ZIM_DIR"

# Shared progress + error log helpers (see scripts/lib/download-log.sh).
# shellcheck source=lib/download-log.sh
source "$SCRIPT_DIR/lib/download-log.sh"
# shellcheck source=lib/kiwix-resolve.sh
source "$SCRIPT_DIR/lib/kiwix-resolve.sh"
export KRULL_DOWNLOAD_KIND=wikipedia

echo "Wikipedia ZIM Downloader for Krull AI"
echo ""

# Default to mini if no argument
EDITION="${1:-mini}"

case "$EDITION" in
    mini)
        # Kiwix no longer publishes the ~5 MB top-100 mini edition. The
        # smallest general English Wikipedia left is "top" in the mini
        # flavour: the most-read articles, intro sections only.
        FILE="wikipedia_en_top_mini_2026-09.zim"
        DESC="Wikipedia Mini (most-read articles, intros only, ~283 MB)"
        SIZE_BYTES=296858160
        ;;
    nopic)
        FILE="wikipedia_en_all_nopic_2026-06.zim"
        DESC="Wikipedia Full - No Images (~49 GB)"
        SIZE_BYTES=52690706555
        ;;
    medicine)
        FILE="wikipedia_en_medicine_maxi_2026-10.zim"
        DESC="Wikipedia Medicine (~1.7 GB)"
        SIZE_BYTES=1864210320
        ;;
    full)
        FILE="wikipedia_en_all_maxi_2026-08.zim"
        DESC="Wikipedia Full with Images (~119 GB)"
        SIZE_BYTES=127418087648
        ;;
    *)
        echo "Usage: $0 [mini|nopic|medicine|full]"
        echo ""
        echo "  mini     - Most-read articles, intros only (~283 MB)"
        echo "  nopic    - All articles, no images (~49 GB)"
        echo "  medicine - Medical articles with images (~1.7 GB)"
        echo "  full     - Everything with images (~119 GB)"
        exit 1
        ;;
esac

# Upstream drift (see lib/kiwix-resolve.sh): keep a same-edition-or-newer
# copy already on disk, else fall back to the newest dated edition when
# the pinned file is gone from download.kiwix.org.
if [ ! -f "$ZIM_DIR/$FILE" ]; then
    LOCAL_ED=$(kiwix_local_edition "$ZIM_DIR" "$FILE")
    if [ -n "$LOCAL_ED" ]; then
        FILE="$LOCAL_ED"
    elif [ "$(kiwix_url_status "https://download.kiwix.org/zim/wikipedia/$FILE")" = "404" ]; then
        NEWEST=$(kiwix_newest_edition "wikipedia/$FILE")
        if [ -n "$NEWEST" ]; then
            echo "[~] $FILE is no longer on download.kiwix.org; using newest edition $(basename "$NEWEST")"
            FILE=$(basename "$NEWEST")
        fi
    fi
fi

echo "Downloading: $DESC"
echo "File: $FILE"
echo "Destination: $ZIM_DIR/"
echo ""

if [ -f "$ZIM_DIR/$FILE" ]; then
    if [ -t 0 ]; then
        echo "File already exists. Resume download? (y/n)"
        read -r REPLY
        if [ "$REPLY" != "y" ]; then
            echo "Cancelled."
            exit 0
        fi
    else
        # Non-interactive (the library's queue, or a resume after a
        # restart): stdin is closed, so `read` failed under `set -e` and
        # the job died before curl ran. Resume instead, as download-maps.sh
        # does; dl_run_curl wipes the partial itself if upstream changed.
        echo "[*] Existing file detected; resuming it"
    fi
fi

# Declare the download in state.json so the library page can track it.
# The trap fires on any exit path (Ctrl-C, set -e abort, natural exit)
# and mirrors the actual exit code into the state file.
dl_state_begin wikipedia "$EDITION" "$DESC"
dl_state_add "$ZIM_DIR/$FILE" "$SIZE_BYTES"
_dl_on_exit() {
    local ec=$?
    if [ "$ec" -ne 0 ]; then
        dl_state_end failed || true
    else
        dl_state_end done || true
    fi
}
trap _dl_on_exit EXIT

if ! dl_run_curl "$ZIM_DIR/$FILE" \
    "https://download.kiwix.org/zim/wikipedia/$FILE" \
    --progress-bar; then
    echo ""
    # Keep a partial file: the next run resumes it (dl_run_curl wipes it
    # first if the upstream file changed). Only an empty one goes.
    if [ -s "$ZIM_DIR/$FILE" ]; then
        echo "Download failed after retries; the partial file was kept and the next run resumes it."
    else
        rm -f "$ZIM_DIR/$FILE"
        echo "Download failed: the URL may be stale upstream."
    fi
    exit 1
fi

echo ""
echo "Download complete: $ZIM_DIR/$FILE"
echo ""
echo "Restart Kiwix to pick it up:"
echo "  docker restart krull-kiwix"
