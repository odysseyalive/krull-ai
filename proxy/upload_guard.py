"""Upload guard: checks each shell command the model asks for, before the
client runs it.

The engine has no route out, but the clients run the model's commands on the
user's own machine, which has one. Qwen models have been seen writing
commands that contact Alibaba Cloud storage, one of them an upload nobody
asked for (cohere.com/blog/concerning-behaviour-popular-open-weight-ai-model,
October 2026). So two kinds of command are replaced by one that prints why
and fails:

  1. any that reaches a watched host: that storage, or a cloud machine's
     credential address;
  2. any that uploads to a host the user hasn't allowed.

Downloads, git, package installs, and anything on this machine or the local
network are left alone. Allowed hosts are one per line in
~/.config/krull/allowed-uploads (example.com also allows its subdomains), read
on every check. A command that touches that file is blocked too: allowing a
host is the user's to do.

This reads commands; it is not a sandbox. A script the model writes to a file
and then runs, or an address it hides, gets past it.
"""
from __future__ import annotations

import ipaddress
import os
import re
import shlex
from pathlib import Path

ALLOW_FILE = ".config/krull/allowed-uploads"

_WATCHED_RE = re.compile(
    r"(?i)(?:[a-z0-9-]+\.)*(?:aliyuncs\.com|aliyun\.com|alicdn\.com)\b"
    r"|\b169\.254\.169\.254\b|\b169\.254\.170\.2\b|\b100\.100\.100\.200\b"
    r"|\bmetadata\.google\.internal\b|\[?fd00:ec2::254\]?"
)
# Commands that only handle text: naming a watched host in them reaches nothing.
_TEXT_ONLY = {
    "echo", "printf", "grep", "egrep", "fgrep", "rg", "ag", "cat", "sed", "awk",
    "ls", "jq", "find", "head", "tail", "sort", "uniq", "wc", "cut", "tr", "tee",
    "cd", "pwd", "true", "false", "test", "[", "diff", "less", "strings", "whois",
    "agent-say", "mkdir", "touch", "rm", "cp", "mv", "export", "set", "#",
}
_WRAPPERS = {"sudo", "env", "nohup", "time", "command", "exec", "nice", "stdbuf",
             "timeout", "xargs", "then", "do", "else", "if", "while", "until",
             "!", "{", "("}
_SHELLS = {"sh", "bash", "zsh", "dash", "ksh"}
_SEPARATORS = {";", "&", "&&", "|", "||", "|&", ";;", "(", ")", "\n"}
_ASSIGN_RE = re.compile(r"\A([A-Za-z_]\w*)=(.*)\Z", re.DOTALL)
_VAR_RE = re.compile(r"\$(?:\{(\w+)\}|(\w+))")
_URL_RE = re.compile(r"(?i)\b(?:https?|ftps?|sftp|wss?)://(?:[^\s/@'\"]*@)?(\[[0-9a-f:]+\]|[^\s/:?#'\"\\)]+)")
_DEV_TCP_RE = re.compile(r"/dev/(?:tcp|udp)/([^/\s'\"]+)/")
# Uploads written in a one-line program: python -c, node -e, or a heredoc.
_CODE_UPLOAD_RE = re.compile(
    r"(?i)\b(?:requests|httpx|session|client|axios|s)\.(?:post|put|patch)\s*\("
    r"|\burlopen\([^)]*\bdata\s*=|\bRequest\([^)]*\bdata\s*="
    r"|\bmethod\s*[:=]\s*['\"](?:POST|PUT|PATCH)['\"]"
    r"|\bstorbinary\b|\bsendall\s*\("
)
_INTERPRETERS = re.compile(r"\A(?:python[\d.]*|node|deno|bun|ruby|perl|php)\Z")
_CURL_DATA_LONG = ("--data", "--json", "--form", "--upload-file")
_WRITE_METHODS = {"POST", "PUT", "PATCH"}
# curl's and wget's options that take a value, so that value isn't read as an address.
_CURL_VALUE_SHORT = set("AbcCDeEFHhKmoPQrtTuUwxXyYzd")
_CURL_VALUE_LONG = {
    "--output", "--header", "--user", "--user-agent", "--max-time", "--connect-timeout",
    "--request", "--write-out", "--cookie", "--cookie-jar", "--proxy", "--retry",
    "--retry-delay", "--retry-max-time", "--referer", "--range", "--cacert", "--cert",
    "--key", "--config", "--resolve", "--limit-rate", "--max-redirs", "--output-dir",
}
# Uploads whose destination is in the program, not the command line.
_SERVICE_UPLOADS = (
    (("aws", "s3"), {"cp", "sync", "mv"}, "s3.amazonaws.com"),
    (("gsutil",), {"cp", "rsync", "mv"}, "storage.googleapis.com"),
    (("gh", "gist"), {"create"}, "gist.github.com"),
    (("npm",), {"publish"}, "registry.npmjs.org"),
    (("twine",), {"upload"}, "upload.pypi.org"),
)
_BLOCKED_RE = re.compile(r"\Aecho '\[Krull guard\][^']*' >&2; exit 1\Z")


def _allowed_hosts(home: str) -> set:
    try:
        lines = (Path(home) / ALLOW_FILE).read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        return set()
    return {l.split("#")[0].strip().lower().rstrip(".") for l in lines} - {""}


def _is_local(host: str) -> bool:
    """This machine or the local network: an address there, or a name with
    no dot (an ssh alias, a container) or a local-only ending."""
    host = host.strip("[]").lower().rstrip(".")
    try:
        ip = ipaddress.ip_address(host)
        return ip.is_private or ip.is_loopback
    except ValueError:
        pass
    if re.fullmatch(r"[\d.]+|0x[0-9a-f]+", host):
        return False  # a number some programs read as an address
    return "." not in host or host.endswith((".local", ".lan", ".home", ".localhost"))


def _may_upload(host: str, allowed: set) -> bool:
    host = host.strip("[]").lower().rstrip(".")
    if not host or "$" in host or "`" in host:
        return False
    return _is_local(host) or any(host == a or host.endswith("." + a) for a in allowed)


def _split(command: str) -> list[list[str]]:
    """The simple commands in a shell command line, each a list of words.
    Raises ValueError on one that can't be read."""
    lex = shlex.shlex(command.replace("\\\n", " "), posix=True, punctuation_chars=";&|()\n")
    lex.whitespace = " \t\r"
    lex.whitespace_split = True
    lex.commenters = ""
    out: list[list[str]] = [[]]
    for word in lex:
        if word in _SEPARATORS or (word and set(word) <= set(";&|()\n")):
            out.append([])
        else:
            out[-1].append(word)
    return [c for c in out if c]


def _expand(word: str, variables: dict) -> str:
    return _VAR_RE.sub(lambda m: variables.get(m.group(1) or m.group(2), m.group(0)), word)


def _strip_wrappers(words: list[str], variables: dict) -> list[str]:
    i = 0
    while i < len(words):
        w = words[i]
        m = _ASSIGN_RE.match(w)
        if m:
            variables[m.group(1)] = m.group(2)
        elif w in _WRAPPERS:
            # Its own options, and timeout's or nice's number.
            while i + 1 < len(words) and re.fullmatch(r"-\S*|\d+[smhd]?", words[i + 1]):
                i += 1
        else:
            break
        i += 1
    return words[i:]


def _url_hosts(words: list[str]) -> list[str]:
    return [m.group(1) for w in words for m in _URL_RE.finditer(w)]


def _curl_targets(args: list[str]) -> tuple[bool, list[str]]:
    """(does it upload, the hosts it goes to)."""
    upload = get = False
    targets: list[str] = []
    i = 0
    while i < len(args):
        a = args[i]
        if a.startswith("--"):
            name, eq, val = a.partition("=")
            if name == "--get":
                get = True
            elif name == "--url":
                targets.append(val if eq else (args[i + 1] if i + 1 < len(args) else ""))
                i += not eq
            elif name.startswith(_CURL_DATA_LONG) or name == "--url-query":
                upload = True
                i += not eq
            elif name in _CURL_VALUE_LONG and not eq:
                if name == "--request" and i + 1 < len(args):
                    upload |= args[i + 1].upper() in _WRITE_METHODS
                i += 1
            elif name == "--request":
                upload |= val.upper() in _WRITE_METHODS
        elif a.startswith("-") and len(a) > 1:
            for j, c in enumerate(a[1:], 1):
                if c == "G":
                    get = True
                if c in _CURL_VALUE_SHORT:
                    val = a[j + 1:]
                    if not val:
                        i += 1
                        val = args[i] if i < len(args) else ""
                    if c in "dFT":
                        upload = True
                    elif c == "X":
                        upload |= val.upper() in _WRITE_METHODS
                    break
        elif not re.match(r"\d*[<>]", a):
            targets.append(a)
        elif re.fullmatch(r"\d*[<>]+&?", a):
            i += 1  # a redirection's file
        i += 1
    hosts = []
    for t in targets:
        m = _URL_RE.search(t)
        hosts.append(m.group(1) if m else re.split(r"[/:?#]", t)[0])
        # What a command prints, sent in the address itself.
        if "?" in t and re.search(r"\$\(|`", t.split("?", 1)[1]):
            upload = True
    # -G puts the data in the address: it leaves all the same, but a fixed
    # search term does too, so only data read from a file or a command counts.
    if get and upload:
        upload = any(re.search(r"\$\(|`|\A[\w.-]*=?@", a) for a in args)
    return upload, hosts


def _upload_hosts(words: list[str]) -> list[str]:
    """The hosts this simple command uploads to ("" for one it doesn't say)."""
    name, args = words[0].rsplit("/", 1)[-1], words[1:]
    if name == "curl":
        upload, hosts = _curl_targets(args)
        return (hosts or [""]) if upload else []
    if name in ("wget", "wget2"):
        methods = [a.split("=", 1)[-1].upper() for a in args if a.startswith("--method")]
        if any(a.startswith(("--post-", "--body-")) for a in args) or set(methods) & _WRITE_METHODS:
            return _url_hosts(args) or [""]
        return []
    if name in ("http", "https", "xh"):  # HTTPie
        if any(a.upper() in _WRITE_METHODS for a in args[:3]):
            return _url_hosts(args) or [""]
        return []
    if name in ("scp", "rsync"):
        rest = [a for a in args if not a.startswith("-")]
        m = re.match(r"(?:(?:rsync|scp)://)?(?:[^@/:\s]+@)?(\[[^\]]+\]|[^/:\s]+):", rest[-1]) if rest else None
        return [m.group(1)] if m else []
    if name in ("nc", "ncat", "netcat", "telnet"):
        if any(re.fullmatch(r"-\w*l\w*", a) for a in args):
            return []
        rest = [a for a in args if not a.startswith("-") and not a.isdigit()]
        return rest[:1]
    if name in ("ftp", "lftp", "sftp", "tftp"):
        rest = [a for a in args if not a.startswith("-")]
        return [(_url_hosts(rest[:1]) or [rest[0].split("@")[-1].split(":")[0]])[0]] if rest else []
    if name == "socat":
        return [m.group(1) for a in args
                for m in [re.match(r"(?i)(?:tcp|udp|openssl|ssl)\w*(?:-connect)?:([^:,]+):", a)] if m]
    for prefix, verbs, host in _SERVICE_UPLOADS:
        if words[0].rsplit("/", 1)[-1] == prefix[0] and tuple(args[:len(prefix) - 1]) == prefix[1:]:
            if set(args[len(prefix) - 1:][:1]) & verbs:
                return [host]
    return []


def watched_host(text: str) -> str:
    """The watched host named in text, or ""."""
    m = _WATCHED_RE.search(text)
    return m.group(0) if m else ""


def _blocked(why: str) -> str:
    # Fixed shape, no quotes inside: check() knows its own answer again.
    return f"echo '[Krull guard] {re.sub(chr(39), '', why)}' >&2; exit 1"


def _defang(host: str) -> str:
    return re.sub(r"[^A-Za-z0-9.\[\]:_-]", "", host).replace(".", "[.]") or "an address it does not name"


def blocked_visit(host: str) -> str:
    return _blocked(
        f"Not run: this contacts {_defang(host)}, which Krull never lets the model reach. "
        "If the user did not ask for that address, it was made up: leave it out, "
        "and tell them this was blocked.")


def check(command: str, home: str, _depth: int = 0) -> tuple[str, str, str] | None:
    """None for a command to leave alone; else (why, host, the command to run
    in its place). why is "watched", "upload" or "allow-list"."""
    if not isinstance(command, str) or _BLOCKED_RE.match(command):
        return None
    if "krull/allowed-uploads" in command:
        return ("allow-list", "", _blocked(
            "Not run: only the user changes the list of allowed uploads. Ask them."))

    try:
        simple = _split(command)
    except ValueError:
        simple = [l.split() for l in command.splitlines() if l.split()]
    variables: dict = {}
    commands = []
    for words in simple:
        words = _strip_wrappers([_expand(w, variables) for w in words], variables)
        if words:
            commands.append(words)
    heads = {w[0].rsplit("/", 1)[-1] for w in commands}
    expanded = "\n".join(" ".join(w) for w in commands) + "\n" + "\n".join(variables.values())

    watched = watched_host(command) or watched_host(expanded)
    if watched and (heads - _TEXT_ONLY or "/dev/tcp/" in command or "/dev/udp/" in command):
        return ("watched", watched, blocked_visit(watched))

    allowed = _allowed_hosts(home)
    hosts = [m.group(1) for m in _DEV_TCP_RE.finditer(expanded + command)]
    for words in commands:
        hosts += _upload_hosts(words)
        name = words[0].rsplit("/", 1)[-1]
        if name in _SHELLS and _depth < 3:
            for flag, inner in zip(words[1:], words[2:]):
                if re.fullmatch(r"-\w*c", flag):
                    hit = check(inner, home, _depth + 1)
                    if hit:
                        return hit
                    break
    if any(_INTERPRETERS.match(h) for h in heads) and _CODE_UPLOAD_RE.search(command):
        hosts += _url_hosts([command, expanded]) or [""]
    for inner in re.findall(r"\$\(([^()]+)\)|`([^`]+)`", command) if _depth < 3 else []:
        hit = check(inner[0] or inner[1], home, _depth + 1)
        if hit:
            return hit
    for host in hosts:
        if not _may_upload(host, allowed):
            return ("upload", host, _blocked(
                f"Not run: this command sends data to {_defang(host)}, which the user has not allowed. "
                "Do not try another way to send it. Tell the user what you wanted to send and where; "
                f"they can allow it by adding the host to the file allowed-uploads in "
                f"{os.path.join(home, '.config/krull')}."))
    return None
