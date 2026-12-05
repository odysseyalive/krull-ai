"""
Outbound URL guard for page reads (CWE-918 SSRF denial).

Every URL the broker hands to e2e-proof-mcp's web_fetch passes through
`refusal()` first. /load URLs are request-supplied and /search deepening reads
links a search engine returned, so neither is trusted: without this check a
caller could point the headless browser at krull-ollama, krull-webui, the
docker host (host.docker.internal) or cloud metadata (169.254.169.254) and get
the response read back as "page content".

Mechanism (once modelled on e2e-proof-mcp's removed `assertEgressAllowed`): refuse
the .localhost / .internal / .local suffixes, check IP literals against the
private / loopback / link-local / CGNAT ranges, and resolve DNS names so a
public-looking name that points inside is refused too. A host with no dot (a
bare docker service name like `krull-ollama`) is refused as well.

Where a browser and Python's urllib would read the same string differently,
the host is refused or normalised before it is checked: legacy IPv4 spellings
(127.1, 0x7f.0.0.1, 2130706433), IPv6 forms that carry an IPv4 address
(mapped, IPv4-compatible, NAT64), percent-encoded or full-width hosts, and a
backslash before an `@` all resolve to a different host in Chromium than in
urlsplit.

functions/web_fetch.py carries a self-contained copy of this canonicalisation
(`_static_host`, `_resolve_refusal`), because Open WebUI loads each function
as one file and cannot import this module. That filter used to have only
`_PRIVATE_HOST_RE`, a host-prefix regex that let 169.254.169.254, 0.0.0.0,
host.docker.internal, `.local` names, hex and IPv4-mapped literals and
names resolving inside through. It was never a model for this guard. Change
the two together: broker/tests/test_web_fetch_guard.py fails when their
verdicts differ.

Where the redirect / DNS-rebind defence lives now: at the network, not here.
This guard checks only the first URL. e2e-proof-mcp removed its browser egress
guard with its HTTP transport (upstream 0c93b2b), so docker-compose.yml puts
web-broker on an `internal: true` network whose only way out is
krull-egress-proxy, which refuses private, loopback, link-local, CGNAT and
docker-host addresses by the IP it actually connects to. Every hop of every
redirect, and every rebound name, is judged there at connect time. The
broker hands HTTP(S)_PROXY to its stdio child (mcp_client._PROXY_PASSTHROUGH)
and withholds NO_PROXY, so the browser has no direct route to any container.

Residual (stated, NOT covered by the proxy): Chromium always sends loopback
(127.0.0.0/8, ::1, localhost) direct, so a redirect can still reach the
broker container's own listeners (this API on :8130). Non-proxied browser
traffic such as WebRTC UDP is not filtered by the proxy; on an internal
network it can reach the bridge gateway (the docker host) and other members of
that network. The PDF fallback over Node (web-fetch.ts pdfBytes,
context.request.get) ignores env proxies and so has no route out: it fails
closed. With no proxy configured (a bare `python app.py` outside compose)
none of the network defence applies and this guard is all there is.

Lookups behind the proxy: a container attached only to an internal network
cannot resolve public names (moby GHSA-mq39-4gv4-mvpx, CVE-2024-29018), so
when an egress proxy is configured for the URL's scheme and the host is not
in NO_PROXY, a FAILED lookup is left to the proxy (which resolves and filters
by IP) instead of refused. A lookup that succeeds and lands inside is still
refused. Without a proxy the rule is unchanged: unresolvable is refused.
This guard is not SSRF-complete on its own.

A refusal returns a markers.REASON_* so the caller emits an honest marker;
this module never raises on bad input.
"""

import asyncio
import ipaddress
import logging
import re
import socket
import urllib.parse
import urllib.request

import markers

log = logging.getLogger("broker.urlguard")

_BLOCKED_SUFFIXES = (".localhost", ".internal", ".local")
_NUMERIC_LABEL = re.compile(r"^(?:0x[0-9a-f]*|[0-9]+)$", re.IGNORECASE)
# Characters a browser strips, decodes or treats as a separator differently
# from urlsplit. A real page URL never needs them raw.
_AMBIGUOUS = re.compile(r"[\\\s\x00-\x1f\x7f]")
_RESOLVE_TIMEOUT_S = 5.0
# RFC 6052 well-known NAT64 prefix: 64:ff9b::a.b.c.d is a.b.c.d through a
# translator. ipaddress calls it global, so its embedded IPv4 is checked.
_NAT64 = ipaddress.ip_network("64:ff9b::/96")


def _ip_of(host: str):
    """The IP a browser would connect to for a literal host, or None for a
    name. Raises ValueError for an all-numeric host that is not a valid IPv4
    address (Chromium rejects those as invalid URLs)."""
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        pass
    labels = host.split(".")
    if all(label and _NUMERIC_LABEL.match(label) for label in labels):
        # inet_aton accepts the same legacy forms the WHATWG URL parser does:
        # short (127.1), hex (0x7f.1), octal (0177.0.0.1) and integer.
        try:
            return ipaddress.ip_address(socket.inet_aton(host))
        except OSError as e:
            raise ValueError(f"invalid numeric host {host!r}") from e
    return None


def _ip_blocked(ip) -> bool:
    if ip.version == 6:
        # Unwrap the IPv6 forms that carry an IPv4 address, so the embedded
        # one is what gets checked: ::ffff:a.b.c.d (mapped), ::a.b.c.d
        # (deprecated IPv4-compatible; also catches :: and ::1, which unwrap
        # to the blocked 0.0.0.0/8) and 64:ff9b::a.b.c.d (NAT64).
        if ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        elif ip.packed[:12] == b"\0" * 12 or ip in _NAT64:
            ip = ipaddress.IPv4Address(ip.packed[12:])
    # is_global is False for loopback, RFC1918, link-local (incl. metadata),
    # CGNAT 100.64/10, ULA fc00::/7, unspecified and reserved ranges.
    # Multicast is "global" to ipaddress but is never a web page.
    return (not ip.is_global) or ip.is_multicast


async def _resolve(host: str) -> list:
    loop = asyncio.get_running_loop()
    infos = await asyncio.wait_for(
        loop.getaddrinfo(host, None, type=socket.SOCK_STREAM), _RESOLVE_TIMEOUT_S
    )
    return [info[4][0] for info in infos]


def _static_refusal(url):
    """Checks that need no network. Returns (reason or None, host)."""
    if not isinstance(url, str) or not url or _AMBIGUOUS.search(url):
        return markers.REASON_BAD_URL, ""
    try:
        parts = urllib.parse.urlsplit(url)
        host = parts.hostname or ""
    except ValueError:
        return markers.REASON_BAD_URL, ""
    if parts.scheme.lower() not in ("http", "https") or not host or "%" in host:
        return markers.REASON_BAD_URL, ""
    if not host.isascii():
        try:
            host = host.encode("idna").decode("ascii")
        except UnicodeError:
            return markers.REASON_BAD_URL, ""
    host = host.lower().rstrip(".")
    if not host:
        return markers.REASON_BAD_URL, ""
    try:
        ip = _ip_of(host)
    except ValueError:
        return markers.REASON_BAD_URL, ""
    if ip is not None:
        return (markers.REASON_PRIVATE_HOST if _ip_blocked(ip) else None), host
    if host == "localhost" or host.endswith(_BLOCKED_SUFFIXES):
        return markers.REASON_PRIVATE_HOST, host
    if "." not in host:
        # A bare name (krull-ollama, krull-webui, ...) only resolves inside
        # the docker network; web_fetch.py refuses it for the same reason.
        return markers.REASON_PRIVATE_HOST, host
    return None, host


def egress_proxy_configured(scheme: str = "", host: str = "") -> bool:
    """True when the env routes this scheme (any of http/https when none is
    given) through a proxy and `host` is not exempted by NO_PROXY."""
    proxies = urllib.request.getproxies_environment()
    schemes = (scheme,) if scheme else ("http", "https")
    if not any(proxies.get(s) or proxies.get("all") for s in schemes):
        return False
    return not (host and urllib.request.proxy_bypass_environment(host, proxies))


async def refusal(url, resolve=None):
    """Return a markers.REASON_* naming why `url` must not be fetched, or None
    when it may be. A name that resolves to ANY non-public address is refused.
    A name whose lookup fails or times out is refused too, with
    markers.REASON_UNRESOLVABLE: the fetcher resolves it again on its own, and a
    lookup that failed here could succeed there and land inside.
    functions/web_fetch.py refuses the same way."""
    reason, host = _static_refusal(url)
    if reason or _ip_of(host) is not None:
        return reason
    try:
        addrs = await (resolve or _resolve)(host)
    except (OSError, asyncio.TimeoutError, UnicodeError) as e:
        scheme = urllib.parse.urlsplit(url).scheme.lower()
        if egress_proxy_configured(scheme, host):
            # The proxy resolves it and filters by the IP it connects to.
            log.info("urlguard: %s did not resolve here (%r) -> left to the egress proxy", host, e)
            return None
        log.info("urlguard: %s did not resolve (%r) -> refused", host, e)
        return markers.REASON_UNRESOLVABLE
    for addr in addrs:
        # getaddrinfo returns numeric addresses; a v6 one may carry a %scope.
        try:
            ip = ipaddress.ip_address(str(addr).split("%", 1)[0])
        except ValueError:
            # An address we cannot read is not trusted (as web_fetch.py and
            # the proxy's _fetch_refusal), and this module never raises.
            log.info("urlguard: %s resolves to unreadable %r -> refused", host, addr)
            return markers.REASON_PRIVATE_HOST
        if _ip_blocked(ip):
            log.info("urlguard: %s resolves to non-public %s -> refused", host, addr)
            return markers.REASON_PRIVATE_HOST
    return None
