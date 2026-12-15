# Shared progress-tracking helpers for download-*.sh scripts.
#
# Writes a manifest-based state file at data/downloads/state.json that any
# reader (the web UI, a CLI watcher, etc.) can poll to compute download
# progress by stat-ing the listed files on disk. No PID tracking, no IPC —
# just declared intent + live file sizes.
#
# Also appends curl failures (bad URLs, HTTP errors) to
# data/downloads/errors.jsonl so stale catalog entries can be triaged
# later.
#
# Usage (source from a download-*.sh script):
#
#     source "$(dirname "${BASH_SOURCE[0]}")/lib/download-log.sh"
#     dl_state_begin knowledge devdocs-python "Python stdlib docs"
#     dl_state_add "$ZIM_DIR/file.zim" "$(dl_parse_size '4 MB')"
#     dl_run_curl "$ZIM_DIR/file.zim" "https://..." --progress-bar
#     dl_state_end done
#
# Uses node (which is shipped inside the krull-home container and required
# by the host toolchain anyway) rather than python so the helper works
# unchanged whether it is invoked from the web UI (container) or from the
# `./krull download-*` CLI wrapper.
#
# Env vars:
#   KRULL_REPO           Repo root. Defaults to the parent of scripts/.
#   KRULL_DOWNLOAD_KIND  Optional kind label (knowledge|wikipedia|maps).
#   KRULL_DOWNLOAD_JOB_ID  Optional job id set by the backend installer;
#                        if unset a synthetic cli-<pid>-<epoch> is used so
#                        terminal-driven downloads still show up in the UI.

_dl_script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DL_REPO="${KRULL_REPO:-$(cd "$_dl_script_dir/../.." && pwd)}"
DL_STATE_DIR="$DL_REPO/data/downloads"
DL_STATE_FILE="$DL_STATE_DIR/state.json"
DL_ERRORS_FILE="$DL_STATE_DIR/errors.jsonl"

_dl_ensure_dir() {
    mkdir -p "$DL_STATE_DIR"
}

# dl_parse_size "100 MB" -> 104857600
dl_parse_size() {
    node -e '
const s = process.argv[1] || "";
const m = s.match(/^\s*~?\s*([\d.]+)\s*([KMGT]?)B?/i);
if (!m) { console.log(0); process.exit(0); }
const v = parseFloat(m[1]);
const u = (m[2] || "").toUpperCase();
const mult = u === "T" ? 1024**4 : u === "G" ? 1024**3 : u === "M" ? 1024**2 : u === "K" ? 1024 : 1;
console.log(Math.round(v * mult));
' "$1"
}

# dl_state_begin <kind> <key> <name>
# Open a new active entry with an empty manifest.
dl_state_begin() {
    _dl_ensure_dir
    local kind="$1" key="$2" name="$3"
    local job_id="${KRULL_DOWNLOAD_JOB_ID:-cli-$$-$(date +%s)}"
    DL_CURRENT_KIND="$kind"
    DL_CURRENT_KEY="$key"
    DL_CURRENT_JOB_ID="$job_id"
    export DL_CURRENT_KIND DL_CURRENT_KEY DL_CURRENT_JOB_ID
    node -e '
const fs = require("fs");
const path = require("path");
const [file, jobId, kind, key, name] = process.argv.slice(1);
let doc = { active: null, queue: [] };
try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) {}
const now = Date.now();
doc.active = {
    jobId, kind, key, name,
    phase: "downloading",
    startedAt: now, updatedAt: now,
    manifest: [],
};
const tmp = path.join(path.dirname(file), "." + path.basename(file) + "." + process.pid + ".tmp");
fs.writeFileSync(tmp, JSON.stringify(doc));
fs.renameSync(tmp, file);
' "$DL_STATE_FILE" "$job_id" "$kind" "$key" "$name"
}

# dl_state_add <path> <expected_bytes>
# Append one file to the active manifest. Call once per target file.
dl_state_add() {
    _dl_ensure_dir
    local file_path="$1" expected="${2:-0}"
    node -e '
const fs = require("fs");
const path = require("path");
const [file, filePath, expectedRaw] = process.argv.slice(1);
let doc;
try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { process.exit(0); }
if (!doc.active) process.exit(0);
const exp = parseInt(expectedRaw, 10) || 0;
(doc.active.manifest = doc.active.manifest || []).push({ path: filePath, expectedBytes: exp });
doc.active.updatedAt = Date.now();
const tmp = path.join(path.dirname(file), "." + path.basename(file) + "." + process.pid + ".tmp");
fs.writeFileSync(tmp, JSON.stringify(doc));
fs.renameSync(tmp, file);
' "$DL_STATE_FILE" "$file_path" "$expected"
}

# dl_state_note <field> <value> [<field> <value>...]
# Set a few display fields on the active entry: mirror (the host curl is
# fetching from), attempt / maxAttempts, message. A number value is
# stored as a number, an empty one removes the field. Only touches the
# entry this script opened, so a late write from a killed run never lands
# on the job that replaced it.
dl_state_note() {
    _dl_ensure_dir
    node -e '
const fs = require("fs");
const path = require("path");
const [file, jobId, ...pairs] = process.argv.slice(1);
let doc;
try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { process.exit(0); }
if (!doc.active || doc.active.jobId !== jobId) process.exit(0);
for (let i = 0; i + 1 < pairs.length; i += 2) {
    const [k, v] = [pairs[i], pairs[i + 1]];
    if (v === "") delete doc.active[k];
    else doc.active[k] = /^\d+$/.test(v) ? parseInt(v, 10) : v;
}
doc.active.updatedAt = Date.now();
const tmp = path.join(path.dirname(file), "." + path.basename(file) + "." + process.pid + ".tmp");
fs.writeFileSync(tmp, JSON.stringify(doc));
fs.renameSync(tmp, file);
' "$DL_STATE_FILE" "${DL_CURRENT_JOB_ID:-}" "$@" || true
}

# dl_state_end [status]   status: done|failed  (default: done)
# Clears the active slot. Does not touch the queue — the backend
# manages the queue for krull-home-driven jobs, and for CLI-driven
# jobs there is no queue.
dl_state_end() {
    _dl_ensure_dir
    local status="${1:-done}"
    node -e '
const fs = require("fs");
const path = require("path");
const [file] = process.argv.slice(1);
let doc;
try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { process.exit(0); }
doc.active = null;
const tmp = path.join(path.dirname(file), "." + path.basename(file) + "." + process.pid + ".tmp");
fs.writeFileSync(tmp, JSON.stringify(doc));
fs.renameSync(tmp, file);
' "$DL_STATE_FILE" "$status"
    unset DL_CURRENT_KIND DL_CURRENT_KEY DL_CURRENT_JOB_ID
}

# dl_log_error <kind> <key> <file> <url> <http_status> <curl_exit> <reason>
# Append a single JSONL entry to data/downloads/errors.jsonl.
dl_log_error() {
    _dl_ensure_dir
    local kind="$1" key="$2" file="$3" url="$4" status="$5" code="$6" reason="$7"
    node -e '
const fs = require("fs");
const [file, kind, key, srcFile, url, statusRaw, codeRaw, reason] = process.argv.slice(1);
const httpStatus = /^\d+$/.test(statusRaw) ? parseInt(statusRaw, 10) : null;
const curlExit = /^-?\d+$/.test(codeRaw) ? parseInt(codeRaw, 10) : null;
const entry = {
    timestamp: new Date().toISOString(),
    kind, key, file: srcFile, url,
    httpStatus, curlExit, reason,
    source: "script",
};
fs.appendFileSync(file, JSON.stringify(entry) + "\n");
' "$DL_ERRORS_FILE" "$kind" "$key" "$file" "$url" "$status" "$code" "$reason"
}

# --- Internals: HEAD probe + sidecar reconcilation -----------------------
#
# curl -C - is dumb: it sends `Range: bytes=N-` and blindly appends the
# response to our partial. If the upstream file has been replaced with a
# new edition (different ETag, different size, different bytes at offset
# N) curl happily stitches the new bytes onto our old prefix, producing
# a corrupted hybrid. Worse, it exits 0 so we think everything's fine.
#
# To detect upstream drift we probe with `curl -sIL` before each resume
# and store the remote ETag, Last-Modified, and Content-Length in a
# sidecar file ($FILE.meta) alongside the partial. On the next resume
# we compare the sidecar to the current server headers and if they
# disagree we wipe the partial and start over.

_dl_parse_header() {
    # $1 = header blob, $2 = lowercase header name.
    # Prints the LAST matching value (handles 3xx header chains correctly).
    local blob="$1" name="$2"
    printf '%s' "$blob" | awk -v n="$name" '
        BEGIN { IGNORECASE = 1; val = "" }
        tolower($0) ~ "^" n ":" {
            sub(/^[^:]*:[ \t]*/, "")
            sub(/[\r\n]+$/, "")
            val = $0
        }
        END { print val }
    '
}

_dl_save_meta() {
    # $1 = sidecar path, $2 = url, $3 = header blob (may be empty)
    local meta="$1" url="$2" blob="$3"
    local etag lm length
    etag=$(_dl_parse_header "$blob" "etag")
    lm=$(_dl_parse_header "$blob" "last-modified")
    length=$(_dl_parse_header "$blob" "content-length")
    {
        printf 'url=%s\n' "$url"
        [ -n "$etag" ] && printf 'etag=%s\n' "$etag"
        [ -n "$lm" ] && printf 'last-modified=%s\n' "$lm"
        [ -n "$length" ] && printf 'content-length=%s\n' "$length"
    } > "$meta"
}

_dl_read_meta_field() {
    # $1 = sidecar path, $2 = field name. Prints value or empty.
    local meta="$1" name="$2"
    [ -f "$meta" ] || { printf ''; return; }
    awk -F= -v n="$name" '$1 == n { sub(/^[^=]*=/, ""); print; exit }' "$meta"
}

# _dl_probe_and_reconcile <out_path> <url>
# Inspects the local partial file against current remote headers and
# deletes it (+ its sidecar) if the upstream has drifted. Silent if the
# network is unreachable — in that case curl -C - will take its chances.
_dl_probe_and_reconcile() {
    local out="$1" url="$2"
    local meta="$out.meta"

    local blob
    blob=$(curl -sIL --max-time 15 "$url" 2>/dev/null || true)
    if [ -z "$blob" ]; then
        # Probe failed — don't touch the file, let curl -C - decide.
        return 0
    fi

    # No partial yet (fresh download). Drop any stale sidecar from a
    # previous aborted attempt and seed a new one with the current
    # remote Content-Length / ETag / Last-Modified so the krull-home
    # progress endpoint can read the authoritative total from byte
    # zero, instead of relying on the catalog estimate string for the
    # entire first run.
    if [ ! -s "$out" ]; then
        rm -f "$meta" "$out.aria2"
        _dl_save_meta "$meta" "$url" "$blob"
        return 0
    fi

    local remote_etag remote_lm remote_length local_size
    remote_etag=$(_dl_parse_header "$blob" "etag")
    remote_lm=$(_dl_parse_header "$blob" "last-modified")
    remote_length=$(_dl_parse_header "$blob" "content-length")
    local_size=$(stat -c%s "$out" 2>/dev/null || stat -f%z "$out" 2>/dev/null || echo 0)

    # Case 1: local partial is larger than what the server now has.
    # Either the file was replaced by a smaller one or shrunk. Wipe.
    if [ -n "$remote_length" ] && [ "$local_size" -gt "$remote_length" ]; then
        echo "[!] Local partial ($local_size B) exceeds remote ($remote_length B); wiping stale file." >&2
        rm -f "$out" "$meta" "$out.aria2"
        return 0
    fi

    # Case 2: sidecar recorded an ETag/Last-Modified and either has
    # changed -> upstream edition changed -> wipe and restart.
    if [ -f "$meta" ]; then
        local saved_etag saved_lm
        saved_etag=$(_dl_read_meta_field "$meta" "etag")
        saved_lm=$(_dl_read_meta_field "$meta" "last-modified")
        if [ -n "$saved_etag" ] && [ -n "$remote_etag" ] && [ "$saved_etag" != "$remote_etag" ]; then
            echo "[!] Upstream ETag changed; wiping stale partial and restarting." >&2
            rm -f "$out" "$meta" "$out.aria2"
            # Save new baseline for the fresh download.
            _dl_save_meta "$meta" "$url" "$blob"
            return 0
        fi
        if [ -n "$saved_lm" ] && [ -n "$remote_lm" ] && [ "$saved_lm" != "$remote_lm" ]; then
            echo "[!] Upstream Last-Modified changed; wiping stale partial and restarting." >&2
            rm -f "$out" "$meta" "$out.aria2"
            _dl_save_meta "$meta" "$url" "$blob"
            return 0
        fi
    fi

    # Safe to resume. Refresh/initialize the sidecar so future runs
    # have a baseline to compare against.
    _dl_save_meta "$meta" "$url" "$blob"
}

# dl_pick_mirror <url>: for a download.kiwix.org/zim/ file, prints the
# fastest of the mirrors its .meta4 lists; anything else, or any failure,
# prints <url> unchanged. Kiwix's redirector hands out one mirror per
# region, and the one it picks can be far slower than the rest (measured:
# dumps.wikimedia.org 4.8 MB/s against ftpmirror.your.org 43.6 MB/s for the
# same file). The ranking is _dl_rank_mirrors. DL_NO_MIRROR_PICK=1 turns
# it off. With aria2c present, big Kiwix files use all the fast mirrors at
# once instead (_dl_run_aria2) and this only serves the curl fallback.
dl_pick_mirror() {
    local url="$1"
    [ "${DL_NO_MIRROR_PICK:-}" = 1 ] && { echo "$url"; return 0; }
    local meta4 size best
    meta4=$(_dl_kiwix_meta4 "$url") || { echo "$url"; return 0; }
    size=$(_dl_meta4_field "$meta4" size)
    [ -n "$size" ] && [ "$size" -gt 100000000 ] || { echo "$url"; return 0; }
    best=$(_dl_rank_mirrors "$size" $(_dl_meta4_field "$meta4" urls) | head -1)
    echo "${best#* }" | grep . || echo "$url"
}

# _dl_kiwix_meta4 <url>: prints the .meta4 (metalink) of a
# download.kiwix.org/zim/ file; fails for any other URL or a failed fetch.
_dl_kiwix_meta4() {
    case "$1" in
        https://download.kiwix.org/zim/*) ;;
        *) return 1 ;;
    esac
    curl -fsL --max-time 30 "$1.meta4" 2>/dev/null
}

# _dl_meta4_field <meta4> size|sha256|urls: one value out of a metalink.
_dl_meta4_field() {
    case "$2" in
        size) printf '%s' "$1" | sed -n 's:.*<size>\([0-9]*\)</size>.*:\1:p' | head -1 ;;
        sha256) printf '%s' "$1" | sed -n 's:.*<hash type="sha-256">\([0-9a-f]*\)</hash>.*:\1:p' | head -1 ;;
        urls) printf '%s' "$1" | sed -n 's#.*<url[^>]*>\(https://[^<]*\)</url>.*#\1#p' ;;
    esac
}

# _dl_rank_mirrors <size> <mirror_url>...: prints "<bytes/s> <url>" for
# each mirror, fastest first. Every mirror is sampled at once for
# DL_MIRROR_PROBE_SECONDS from the middle of the file, and one that does
# not answer 206 with the canonical size is left out, so a mirror holding
# another build is never used.
_dl_rank_mirrors() {
    local size="$1" tmp m i=0 speed code total pids=(); shift
    tmp=$(mktemp -d) || return 0
    # Sample 8 MB windows from the middle; -w prints speed, status and the
    # total size from Content-Range.
    for m in "$@"; do
        i=$((i + 1))
        ( curl -s -o /dev/null --connect-timeout 5 --max-time "${DL_MIRROR_PROBE_SECONDS:-6}" \
            -r "$((size / 2))-$((size / 2 + 8388607))" \
            -w '%{speed_download} %{http_code} %header{content-range}\n' "$m" 2>/dev/null \
            | sed "s|^|$m |" > "$tmp/$i" ) &
        pids+=($!)
    done
    # Only these: a bare `wait` also waits on the caller's own background
    # jobs, which a command substitution inherits.
    wait "${pids[@]}"
    for m in "$tmp"/*; do
        [ -s "$m" ] || continue
        read -r m speed code total < "$m"
        [ "$code" = 206 ] && [ "${total##*/}" = "$size" ] || continue
        echo "${speed%.*} $m"
    done | sort -rn
    rm -rf "$tmp"
}

# _dl_sha256 <file>: the file's SHA-256 in hex, or nothing when neither
# sha256sum (Linux, busybox) nor shasum (macOS) is installed.
_dl_sha256() {
    local sum
    if command -v sha256sum >/dev/null 2>&1; then
        sum=$(sha256sum "$1")
    elif command -v shasum >/dev/null 2>&1; then
        sum=$(shasum -a 256 "$1")
    fi
    printf '%s' "${sum%% *}"
}

# _dl_run_aria2 <out_path> <url>
# Downloads a big download.kiwix.org/zim/ file from several mirrors at
# once with aria2c: up to 16 ranges in parallel, 4 connections per mirror.
# One mirror tops out well below the line (measured on one file: your.org
# 30 MB/s, driftle.ss 12.7 MB/s, dumps.wikimedia.org 1.4 MB/s, and
# Kiwix's redirector sent us to the slowest). The mirrors come from the
# file's .meta4, ranked by _dl_rank_mirrors; one under a tenth of the
# fastest is left out, since aria2 waits on whatever range it handed it.
# The finished file is checked against the .meta4 SHA-256; on a mismatch
# it is deleted and downloaded once more.
#
# The file is written in place with holes (--file-allocation=none) and a
# <out>.aria2 control file records which pieces are done. readStateWith
# Progress in krull-home reads that file for the byte count, since the
# size on disk runs ahead of the data. A partial curl left behind (no
# control file) is resumed from its end. A killed aria2c leaves the
# control file from its last save (every 2 s), so the next run resumes.
#
# Returns 100 when aria2 does not apply (DL_NO_ARIA2=1, no aria2c, not a
# Kiwix URL, no .meta4, file under DL_ARIA2_MIN_BYTES, no usable mirror):
# the caller downloads with curl. Otherwise returns aria2c's exit code.
_dl_run_aria2() {
    local out="$1" url="$2"
    [ "${DL_NO_ARIA2:-}" = 1 ] && return 100
    command -v aria2c >/dev/null 2>&1 || return 100
    local meta4 size sha
    meta4=$(_dl_kiwix_meta4 "$url") || return 100
    size=$(_dl_meta4_field "$meta4" size)
    sha=$(_dl_meta4_field "$meta4" sha256)
    [ -n "$size" ] && [ "$size" -ge "${DL_ARIA2_MIN_BYTES:-104857600}" ] || return 100

    local attempt=1 max_attempts="${DL_MAX_ATTEMPTS:-20}" rc=0 wiped=0
    local ranked best_speed label line got
    local -a srcs
    while :; do
        # Rank again on every attempt, so a mirror that went bad drops out.
        ranked=$(_dl_rank_mirrors "$size" $(_dl_meta4_field "$meta4" urls))
        srcs=()
        best_speed="${ranked%% *}"
        while read -r line; do
            [ -n "$line" ] || continue
            [ "${line%% *}" -ge "$((best_speed / 10))" ] && srcs+=("${line#* }")
        done <<< "$ranked"
        if [ "${#srcs[@]}" -eq 0 ]; then
            # Nothing answered the probe. On the first try let curl and the
            # redirector have a go; later, count it as a failed attempt.
            [ "$attempt" -eq 1 ] && [ ! -f "$out.aria2" ] && return 100
            rc=6
        else
            label="${srcs[0]#*://}"; label="${label%%/*}"
            [ "${#srcs[@]}" -gt 1 ] && label="$label +$(( ${#srcs[@]} - 1 )) more"
            echo "[*] Parallel download from ${#srcs[@]} mirror(s): $label" >&2
            if [ "$attempt" -eq 1 ]; then
                dl_state_note mirror "$label" attempt "$attempt" maxAttempts "$max_attempts"
            elif [ "$rc" -eq 32 ]; then
                dl_state_note mirror "$label" attempt "$attempt" maxAttempts "$max_attempts" \
                    message "Downloading again after a checksum mismatch"
            else
                dl_state_note mirror "$label" attempt "$attempt" maxAttempts "$max_attempts" \
                    message "Resumed after a stall (attempt $attempt/$max_attempts)"
            fi
            # --lowest-speed-limit drops a connection slower than that after
            # its first 10 s, --timeout one that goes quiet; aria2 then
            # moves the range to another connection.
            aria2c --continue=true --allow-overwrite=false --auto-file-renaming=false \
                --file-allocation=none --auto-save-interval=2 \
                --split=16 --max-connection-per-server=4 --min-split-size=1M \
                --uri-selector=adaptive --lowest-speed-limit=20K \
                --connect-timeout=30 --timeout="${DL_STALL_SECONDS:-120}" \
                --max-tries=5 --retry-wait=5 --async-dns=false \
                --summary-interval=0 --console-log-level=warn --download-result=hide \
                --dir="$(dirname "$out")" --out="$(basename "$out")" \
                "${srcs[@]}" && rc=0 || rc=$?
            # The SHA-256 check is ours, not aria2c's --checksum: on a big
            # file it reads for minutes without a byte of progress, and
            # `verifying` keeps the Library page from calling that a stall.
            if [ "$rc" -eq 0 ] && [ -n "$sha" ]; then
                echo "[*] Checking the SHA-256 of $(basename "$out")..." >&2
                dl_state_note verifying 1 message "Checking the finished file against its SHA-256"
                got=$(_dl_sha256 "$out")
                dl_state_note verifying "" message ""
                if [ -z "$got" ]; then
                    echo "[!] No sha256sum or shasum here; the SHA-256 was not checked." >&2
                elif [ "$got" != "$sha" ]; then
                    rc=32
                fi
            fi
        fi
        # aria2c exit codes, and 32 for a SHA-256 mismatch (aria2c's own
        # code for one). Retried: 1 unknown, 2 timeout, 5 too slow,
        # 6 network, 19 DNS, 22 bad HTTP response, 29 server busy.
        # 7 is a Ctrl-C (control file saved): stop.
        case "$rc" in
            0) break ;;
            32)
                # A bad partial, e.g. a curl run that stitched two editions.
                # Start over once; a second mismatch means the .meta4 is off.
                [ "$wiped" -eq 0 ] || break
                echo "[!] Checksum mismatch; deleting the file and downloading it again." >&2
                dl_state_note message "Checksum mismatch, downloading again"
                rm -f "$out" "$out.aria2"
                wiped=1
                ;;
            1|2|5|6|19|22|29) ;;
            *) break ;;
        esac
        [ "$attempt" -lt "$max_attempts" ] || break
        if [ "$rc" -ne 32 ]; then
            echo "[!] Download stalled or dropped (aria2c $rc); resuming (attempt $((attempt + 1))/$max_attempts)..." >&2
            dl_state_note message "Stalled or dropped (aria2c $rc), resuming (attempt $((attempt + 1))/$max_attempts)"
            sleep $(( attempt < 6 ? attempt * 5 : 30 ))
        fi
        attempt=$((attempt + 1))
    done
    if [ "$rc" -ne 0 ]; then
        dl_log_error \
            "${DL_CURRENT_KIND:-unknown}" \
            "${DL_CURRENT_KEY:-unknown}" \
            "$out" "$url" 0 "$rc" \
            "$([ "$rc" -eq 32 ] && echo "SHA-256 mismatch twice" || echo "aria2c exited $rc")"
    fi
    return "$rc"
}

# dl_run_curl <out_path> <url> [extra curl args...]
# Downloads a download.kiwix.org/zim/ file of DL_ARIA2_MIN_BYTES or more
# with aria2c from several mirrors at once (_dl_run_aria2); everything
# else, or with no aria2c, runs curl with --fail -L -C - and captures the
# HTTP status code.
# Before resuming an existing partial it probes the upstream with a
# HEAD request and wipes the local file if ETag/Last-Modified/size
# have drifted (see _dl_probe_and_reconcile). On any failure it
# appends a structured entry to errors.jsonl with the URL, HTTP
# status, and curl exit code so bad catalog URLs can be diagnosed
# later. Returns curl's (or aria2c's) exit code so callers can react.
dl_run_curl() {
    local out="$1" url="$2"; shift 2

    _dl_probe_and_reconcile "$out" "$url"

    # Big Kiwix files go to aria2 (several mirrors at once); it returns
    # 100 when it does not apply and curl takes over below.
    local aria2_exit
    _dl_run_aria2 "$out" "$url" && aria2_exit=0 || aria2_exit=$?
    [ "$aria2_exit" -eq 100 ] || return "$aria2_exit"
    # curl -C - appends after the last byte, but an aria2 partial has holes
    # before it (aria2c gone since, or DL_NO_ARIA2=1): start over.
    if [ -f "$out.aria2" ]; then
        echo "[!] $out was started by aria2, which curl cannot resume; restarting it." >&2
        rm -f "$out" "$out.aria2"
    fi

    local http_code curl_exit attempt=1
    local max_attempts="${DL_MAX_ATTEMPTS:-20}"
    # A connection that goes quiet never errors on its own: without a speed
    # floor curl waits on it forever (a Wikipedia Full download sat at 9 GB
    # for good). Give up after DL_STALL_SECONDS below 1 KB/s, then resume
    # with -C -. Each attempt follows the redirect again, so Kiwix's load
    # balancer can hand out a different mirror than the one that stalled.
    # Only transient failures are retried: 7 no connect, 18 partial file,
    # 28 timeout/stall, 35 TLS, 52 empty reply, 56 receive error.
    local src mirror
    while :; do
        src="$(dl_pick_mirror "$url")"
        [ "$src" = "$url" ] || echo "[*] Fastest mirror: ${src%%/zim/*}" >&2
        # Show the host on the Library page (download.kiwix.org when no
        # mirror was picked: its redirector chooses one we cannot see).
        mirror="${src#*://}"; mirror="${mirror%%/*}"
        if [ "$attempt" -gt 1 ]; then
            dl_state_note mirror "$mirror" attempt "$attempt" maxAttempts "$max_attempts" \
                message "Resumed after a stall (attempt $attempt/$max_attempts)"
        else
            dl_state_note mirror "$mirror" attempt "$attempt" maxAttempts "$max_attempts"
        fi
        # Use a conditional so an outer `set -e` does not abort on a
        # non-zero curl exit before we get to log it.
        http_code=$(curl --fail -L -C - --connect-timeout 30 \
            --speed-limit 1024 --speed-time "${DL_STALL_SECONDS:-120}" \
            -o "$out" -w '%{http_code}' "$src" "$@") && curl_exit=0 || curl_exit=$?
        case "$curl_exit" in
            7|18|28|35|52|56) ;;
            *) break ;;
        esac
        [ "$attempt" -lt "$max_attempts" ] || break
        echo "" >&2
        echo "[!] Download stalled or dropped (curl $curl_exit); resuming (attempt $((attempt + 1))/$max_attempts)..." >&2
        dl_state_note message "Stalled or dropped (curl $curl_exit), resuming (attempt $((attempt + 1))/$max_attempts)"
        sleep $(( attempt < 6 ? attempt * 5 : 30 ))
        attempt=$((attempt + 1))
    done
    if [ "$curl_exit" -ne 0 ]; then
        dl_log_error \
            "${DL_CURRENT_KIND:-unknown}" \
            "${DL_CURRENT_KEY:-unknown}" \
            "$out" "$url" "${http_code:-0}" "$curl_exit" "curl --fail exited $curl_exit (HTTP ${http_code:-?})"
    fi
    return "$curl_exit"
}
