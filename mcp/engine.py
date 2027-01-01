#!/usr/bin/env python3
"""gojo MCP gateway engine -- a local, organization-neutral MCP multiplexer.

One loopback HTTP server exposes every configured MCP server over the MCP
"Streamable HTTP" transport:

    http://127.0.0.1:3100/mcp/<name>   the route, for every client
    http://127.0.0.1:3100/<name>       DEPRECATED alias, answered with
                                       `Deprecation: true` and a Link to /mcp/<name>;
                                       never for the reserved names mcp, artifacts
                                       and manifest.json

The same port also serves (all optional):
    GET  /                 health JSON (Bearer), or the console page (session)
    GET  /mcp              catalog JSON (Bearer or console session), or the console page
    GET  /artifacts/...    read-only artifacts: every workspace's folder at
                           /artifacts/<workspace>/ (--artifacts-map), or one folder
                           (--artifacts); both can change through runtime control
    GET  /profile/<organization>/artifacts/<folder>/...    the same, from the
                           organization's shared clone (folders in the map only)
    POST /__shutdown, /__control/artifacts, /__control/console-login   (Bearer only)
    /_console/login, /_console/assets/<file>, /_console/api/v1/...    the local console
    /_console/api/v1/docs/...    its Docs view: read-only docs of every workspace (--docs-map)

Sections (in file order): helpers and catalogs; MCP Bundles; stdio sessions;
policy; HTTP upstream auth; console: static assets, sessions, scrubber, bridge
runner, jobs, API; HTTP handler (routing, negotiation, artifacts runtime
control); process control; client config sync (per-client enable/disable);
CLI.

The engine owns no routes and no organization knowledge. Everything it serves
comes from one or more catalog JSON files (later catalogs add routes; a name
defined twice is an error):

    engine.py --serve --catalog <environment>/mcp-catalog.json \
                      --catalog <workspace>/.gojo/mcp/catalog.json --log-dir <dir>

Catalog shape:  {"servers": {"<name>": {<route>}}}, or a flat {name: route}.

Route keys (exactly one of command / url / mcpb):
  command         [argv...]        stdio server
  mcpb            path.mcpb        MCP Bundle (https://github.com/modelcontextprotocol/mcpb):
                                   unpacked into the bundle cache and launched from
                                   its manifest's server.mcp_config (stdio)
  sha256          hex              pin for an mcpb route; a mismatch refuses to load
  user_config     {key: value}     values for the bundle manifest's user_config
  env             {K: V}           environment for a stdio server
  url             http(s)://...    streamable-HTTP upstream to reverse-proxy
  headers         {K: V}           extra upstream headers
  allow_tools     [names]          only these tools are listed/callable
  tool_defaults   {tool: {arg: default}}
  auto_init       "tool-name"      call it once after the MCP handshake
  auth            "google-adc"     mint an ADC token (gcloud) for an HTTP upstream
  quota_project   "project-id"     X-Goog-User-Project header
  browser_ua      true             send a browser User-Agent upstream
  profile         true             experimental / disabled route, not served

Relative paths ("./x" or bare) resolve against the catalog's own directory.

Values may reference environment variables as ${VAR} or ${VAR:-default}.
A route module may supply computed values and organization-specific behaviour:

    {"hooks": {"module": "mcp/hooks.py"}, "servers": {...}}

The hooks module may define:
    route_config(name, cfg)          -> dict    computed/overridden route fields
    encrypted_value(cfg, value)      -> str|None  resolve {"encrypted": "..."}
    client_targets()                 -> [(path, kind, create_if_missing)]
                                        kind: "url" | "mcp-remote"

Usage:
    engine.py --status [--port N]           running|stopped (+ JSON with --json)
    engine.py --describe --catalog ...      JSON: fingerprint, routes, unavailable, bundles
    engine.py --inspect-bundle x.mcpb       JSON summary of a bundle (no unpacking)
    engine.py --serve --catalog ...         foreground server
    engine.py --stop --catalog ...          graceful shutdown (px->TERM fallback)
    engine.py --check [--catalog ...]       MCP initialize handshake per route
    engine.py                               start detached iff the port is free
    engine.py --client-workspace WS ...     register routes in Claude Code, Cursor,
                                            Claude Desktop and Codex (no gateway)

Serve options: --no-mcp-routes (zero MCP routes; catalogs are ignored, e.g. an
artifacts-only gateway), --console-dir DIR (hash-checked bundle, loaded into
memory), --no-console (or GOJO_MCP_CONSOLE=0), --console-bridge-file PATH (a
0600 file holding {"argv": [node, gojo.mjs], "env": {...}, "api": 1}: how the
console reaches gojo; the bridge gets exactly that env, never the engine's;
--console-bridge-json JSON takes the same object inline, for tests only, since
argv is visible to other local users).
Client sync options: --client-enable ID=a,b / --client-disable ID=a,b per client
(claude-code, cursor, claude-desktop, codex), --client-code-urls mcp|legacy.
"""
from __future__ import annotations

import argparse
import base64
import binascii
import bisect
import collections
import datetime
import glob
import hashlib
import hmac
import html
import io
import mimetypes
import json
import logging
import os
import queue
import re
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import xml.parsers.expat
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import NamedTuple

HOST = os.environ.get("GOJO_MCP_HOST", "127.0.0.1")
PORT = int(os.environ.get("GOJO_MCP_PORT", "3100"))
MOUNT_PREFIX = "/mcp"
SHUTDOWN_PATH = "/__shutdown"
CONTROL_PREFIX = "/__control/"
CONTROL_ARTIFACTS_PATH = "/__control/artifacts"
CONTROL_CONSOLE_LOGIN_PATH = "/__control/console-login"
# Top-level paths that a single-segment legacy alias must never shadow: a route
# with one of these names is served at /mcp/<name> (and the profile form) only.
RESERVED_ALIAS_NAMES = frozenset({"mcp", "artifacts", "manifest.json", "profile"})
ROUTE_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
# The profile this gateway serves (--profile-name; "" = none). Its routes are
# canonical at /profile/<name>/mcp/<route>; /mcp/<route> and /<route> stay.
# Every allowed character is RFC 3986 unreserved, so the name goes into URLs,
# JSON, TOML and a Windows `cmd /c npx mcp-remote <url>` argv without escaping.
PROFILE_PREFIX = "/profile/"
PROFILE_URL_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
SERVED_PROFILE = ""
# --profile-dir: the served profile's resolved directory ("" = not given). It
# feeds the fingerprint, so same-name profiles from different sources differ.
SERVED_PROFILE_DIR = ""
# C26: fixed texts; the only variable is this gateway's own profile name.
PROFILE_OTHER_TEXT = ("this gateway serves gojo profile {served}, not the one in this URL; "
                      "run gojo mcp up in the workspace you want, then reload this MCP client")
PROFILE_NONE_TEXT = ("this gateway serves no gojo profile; run gojo mcp up in the workspace you want "
                     "(or use /mcp/<name>), then reload this MCP client")
# --no-mcp-routes: serve no MCP route at all (an artifacts- or console-only gateway).
NO_MCP_ROUTES = False
# Client ids (gojo) -> sync kinds (engine) and labels.
CLIENT_IDS = ("claude-code", "cursor", "claude-desktop", "codex")
CLIENT_KINDS = {"claude-code": "code", "cursor": "url", "claude-desktop": "desktop", "codex": "codex"}
CLIENT_LABELS = {"claude-code": "Claude Code", "cursor": "Cursor", "claude-desktop": "Claude Desktop", "codex": "Codex"}
CLIENT_SCOPES = {"claude-code": "workspace", "cursor": "user", "claude-desktop": "user", "codex": "user"}
# The combined manifest gojo writes (already redacted) is served as is at these
# paths. The engine never builds it: it only reads the file Node passed with
# --manifest, so no route configuration can reach the response.
MANIFEST_PATHS = {"/manifest.json", "/.well-known/gojo-mcp-manifest.json"}
MANIFEST_FILE = os.environ.get("GOJO_MCP_MANIFEST", "")
MANIFEST_MAX_BYTES = 4 * 1024 * 1024
# Read-only file server for the workspace's artifacts repository (--artifacts DIR),
# on the same port and under the same token as the MCP routes.
ARTIFACTS_MOUNT = "/artifacts"
# What /artifacts serves: one folder (ARTIFACTS_DIR, --artifacts), or the folder of
# each workspace in a file gojo writes (ARTIFACTS_MAP, --artifacts-map). At most one
# is set. Mutable at runtime (POST /__control/artifacts); see artifacts_mount().
ARTIFACTS_DIR = ""
ARTIFACTS_MAP = ""
ARTIFACTS_MAP_MAX_BYTES = 1024 * 1024
ARTIFACTS_LOCK = threading.Lock()
# --docs-map: the same kind of file, read for the console's Docs view (docs_workspaces()).
# Apart from ARTIFACTS_MAP, so the view stays when artifacts are unmounted.
DOCS_MAP = ""
ARTIFACTS_COOKIE = "gojo_artifacts"
ARTIFACTS_MAX_BYTES = int(os.environ.get("GOJO_ARTIFACTS_MAX_BYTES", str(100 * 1024 * 1024)))
ARTIFACTS_MAX_LISTING = 5000
# Served documents run sandboxed (an opaque origin): scripts in an artifact can
# neither read the access cookie nor call the gateway's MCP routes.
ARTIFACTS_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; frame-ancestors 'none'"
# On EVERY response under /artifacts (files of any type, listings, redirects, errors).
# No Cross-Origin-Resource-Policy here: a sandboxed artifact page has an opaque
# origin, so CORP same-origin would block its own images, CSS and scripts.
ARTIFACTS_HEADERS = (
    ("Content-Security-Policy", ARTIFACTS_CSP),
    ("X-Content-Type-Options", "nosniff"),
)
REQUEST_TIMEOUT = 300
IDLE_TIMEOUT = 600
REAP_INTERVAL = 60
PREWARM_STDIO = os.environ.get("GOJO_MCP_PREWARM", "0").lower() in ("1", "true", "yes")
MAX_BODY_BYTES = 4 * 1024 * 1024
MCP_REMOTE_PACKAGE = "mcp-remote@0.17.4"
CODEX_TOKEN_ENV = "GOJO_MCP_GATEWAY_TOKEN"
LOG_MAX_BYTES = 5 * 1024 * 1024
LOG_DIR = os.environ.get("GOJO_MCP_LOG_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "logs"))
LOG_FILE = ""
PID_FILE = ""
TOKEN_FILE = os.environ.get("GOJO_MCP_TOKEN_FILE", "")
GATEWAY_TOKEN = ""
# Client Bearer auth is ON by default. GOJO_MCP_REQUIRE_TOKEN=0|false|no opts out,
# 1|true|yes states the default, an empty value means "unset" and anything else
# is refused at startup (REQUIRE_TOKEN_ERROR, see parse_require_token). A bind
# to a non-loopback host always requires the token.
REQUIRE_TOKEN = True
REQUIRE_TOKEN_EXPLICIT = False
REQUIRE_TOKEN_ERROR = ""
ALLOW_REMOTE = os.environ.get("GOJO_MCP_ALLOW_REMOTE", "0") == "1"
LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost"}
CHILD_ENV_NAMES = {
    "PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "TEMP", "TMP",
    "SystemRoot", "ComSpec", "PATHEXT", "APPDATA", "LOCALAPPDATA", "USERPROFILE",
}
NO_FOLLOW = getattr(os, "O_NOFOLLOW", 0)
NONBLOCK = getattr(os, "O_NONBLOCK", 0)

CATALOG_PATH = ""
PROFILE_DIR = ""
CATALOG: dict[str, dict] = {}
# Display-only facts per route (served or unavailable) for the /mcp catalog:
# {"kind", "required_env": [names], "tools": int|None, "restricted": bool}.
ROUTE_META: dict[str, dict] = {}
UNKNOWN_ROUTES: set[str] = set()
HOOKS = None
FINGERPRINT = ""
PACKAGES_DIR = ""
BUNDLE_CACHE = os.environ.get("GOJO_MCP_BUNDLE_CACHE", "")
UNAVAILABLE: dict[str, str] = {}   # route -> why it is not served on this machine
BUNDLES: dict[str, dict] = {}      # mcpb route -> bundle identity
MAX_BUNDLE_BYTES = int(os.environ.get("GOJO_MCPB_MAX_BYTES", str(2 * 1024 ** 3)))
ROUTE_KINDS = ("command", "url", "mcpb")
try:  # identity of this engine build; gojo restarts a gateway running another one
    ENGINE_SHA256 = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
except OSError:
    ENGINE_SHA256 = ""
BUNDLE_POLICY_KEYS = ("allow_tools", "tool_defaults", "auto_init")

log = logging.getLogger("gojo-mcp")
CREATE_NO_WINDOW = 0x08000000

_ENV_REFERENCE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}")


def _gateway_base() -> str:
    host = f"[{HOST}]" if ":" in HOST else HOST
    return f"http://{host}:{PORT}"


def route_path(name: str, profile: str | None = None) -> str:
    """The canonical path of a route: /profile/<p>/mcp/<name> when a profile is served, else /mcp/<name>."""
    profile = SERVED_PROFILE if profile is None else profile
    return f"{PROFILE_PREFIX}{profile}{MOUNT_PREFIX}/{name}" if profile else f"{MOUNT_PREFIX}/{name}"


def route_url(name: str) -> str:
    return f"{_gateway_base()}{route_path(name)}"


def mcp_url(name: str) -> str:
    """The unprefixed /mcp/<name> address; served whatever the profile."""
    return f"{_gateway_base()}{MOUNT_PREFIX}/{name}"


def legacy_route_url(name: str) -> str | None:
    """The deprecated single-segment alias, or None for a reserved name (no alias)."""
    return None if name in RESERVED_ALIAS_NAMES else f"{_gateway_base()}/{name}"


def claude_code_url(name: str) -> str:
    # Claude Code uses the canonical address like every other client; the health
    # field that carries this stays for older gojo versions.
    return route_url(name)


def parse_profile_path(path: str) -> tuple[str, str | None]:
    """Classify a path under /profile/ (query already removed, trailing "/" trimmed).

    ("route", name) for the served profile's /profile/<p>/mcp/<name>;
    ("other", None) / ("none", None) for a well-formed path naming another
    profile, or when this gateway serves none; ("malformed", None) for anything
    else. The raw path is compared byte for byte, never percent-decoded.
    """
    parts = path.split("/")
    if (len(parts) != 5 or parts[0] or parts[1] != "profile" or parts[3] != MOUNT_PREFIX[1:]
            or not parts[4] or not PROFILE_URL_RE.fullmatch(parts[2])):
        return "malformed", None
    if not SERVED_PROFILE:
        return "none", None
    if parts[2] != SERVED_PROFILE:
        return "other", None
    return "route", parts[4]


def expand_env(value):
    """Expand ${VAR} and ${VAR:-default}; unresolved ${VAR} stays visible."""
    def sub(match):
        return os.environ.get(match.group(1), match.group(2) if match.group(2) is not None else match.group(0))
    if isinstance(value, str):
        return _ENV_REFERENCE.sub(sub, value)
    if isinstance(value, list):
        return [expand_env(v) for v in value]
    if isinstance(value, tuple):
        return tuple(expand_env(v) for v in value)
    if isinstance(value, dict):
        return {k: expand_env(v) for k, v in value.items()}
    return value


def load_dotenv(path: Path) -> None:
    if not path.is_file():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        key, sep, value = line.partition("=")
        key = key.strip()
        if not sep or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            continue
        value = value.strip()
        if value.startswith('"'):
            try:
                value = json.loads(value)
            except json.JSONDecodeError:
                pass
        elif len(value) >= 2 and value.startswith("'") and value.endswith("'"):
            value = value[1:-1]
        os.environ.setdefault(key, str(value))


def fail(message: str) -> "None":
    print(f"gojo-mcp: {message}", file=sys.stderr)
    raise SystemExit(2)


class ConfigError(Exception):
    pass


def parse_require_token(raw: str | None) -> tuple[bool, bool]:
    """GOJO_MCP_REQUIRE_TOKEN -> (required, explicit); unrecognised values raise ConfigError."""
    value = (raw or "").strip().lower()
    if not value:
        return True, False
    if value in ("1", "true", "yes"):
        return True, True
    if value in ("0", "false", "no"):
        return False, True
    raise ConfigError("GOJO_MCP_REQUIRE_TOKEN must be one of 1, true, yes, 0, false or no "
                      "(the gateway requires client auth unless it is 0|false|no)")


try:
    REQUIRE_TOKEN, REQUIRE_TOKEN_EXPLICIT = parse_require_token(os.environ.get("GOJO_MCP_REQUIRE_TOKEN"))
except ConfigError as _exc:
    # Fail closed; main() and run_server() report the error before doing any work.
    REQUIRE_TOKEN, REQUIRE_TOKEN_EXPLICIT, REQUIRE_TOKEN_ERROR = True, False, str(_exc)


def _enforce_host_policy() -> str:
    """A non-loopback bind always requires the token; returns a warning if that overrides an opt-out."""
    global REQUIRE_TOKEN
    if HOST.lower() in LOOPBACK_HOSTS:
        return ""
    overridden = not REQUIRE_TOKEN
    REQUIRE_TOKEN = True
    return ("GOJO_MCP_REQUIRE_TOKEN=0 is ignored: a non-loopback bind always requires the Bearer token"
            if overridden else "")


def _token_path() -> Path:
    # gojo installs engine.py at <state>/gateway/engine.py. A source checkout
    # must never acquire a token file, so direct development runs use the
    # per-user state directory unless --token-file is explicit.
    if TOKEN_FILE:
        return Path(TOKEN_FILE)
    engine_dir = Path(__file__).resolve().parent
    if engine_dir.name == "gateway":
        return engine_dir / "token"
    state = os.environ.get("GOJO_STATE_DIR")
    return Path(state) / "gateway" / "token" if state else Path.home() / ".local" / "share" / "gojo" / "gateway" / "token"


def _validate_private_file(info, path: Path, label: str) -> None:
    if not stat.S_ISREG(info.st_mode):
        raise ConfigError(f"{label} is not a regular file: {path}")
    if os.name != "nt":
        if hasattr(os, "getuid") and info.st_uid != os.getuid():
            raise ConfigError(f"{label} must be owned by the current user: {path}")
        if stat.S_IMODE(info.st_mode) != 0o600:
            raise ConfigError(f"{label} must have mode 0600: {path}")


def _read_token() -> str | None:
    path = _token_path()
    try:
        # O_NONBLOCK makes a hostile FIFO fail fstat instead of hanging startup.
        fd = os.open(path, os.O_RDONLY | NO_FOLLOW | NONBLOCK)
        try:
            info = os.fstat(fd)
            _validate_private_file(info, path, "gateway token")
            if info.st_size > 4096:
                raise ConfigError(f"gateway token is too large: {path}")
            token = os.read(fd, 4097).decode("utf-8").strip()
        finally:
            os.close(fd)
    except FileNotFoundError:
        return None
    except (OSError, UnicodeDecodeError) as exc:
        raise ConfigError(f"gateway token is unreadable: {path}: {exc}") from exc
    if not token:
        raise ConfigError(f"gateway token is empty: {path}")
    return token


def _ensure_token() -> str:
    existing = _read_token()
    if existing:
        return existing
    path = _token_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(32)
    fd, tmp = tempfile.mkstemp(prefix=".token.", dir=path.parent)
    try:
        if hasattr(os, "fchmod"):
            os.fchmod(fd, 0o600)
        else:
            os.chmod(tmp, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(token + "\n")
            fh.flush()
            os.fsync(fh.fileno())
        try:
            # A hard link publishes a complete token without replacing a
            # concurrent winner's different token. Losers read the winner.
            os.link(tmp, path)
        except FileExistsError:
            existing = _read_token()
            if not existing:
                raise ConfigError(f"gateway token could not be created: {path}")
            return existing
        return token
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


def _bearer_token(header: str | None) -> str | None:
    if not header:
        return None
    scheme, sep, value = header.partition(" ")
    return value.strip() if sep and scheme.lower() == "bearer" and value.strip() else None


def _token_matches(header: str | None, expected: str) -> bool:
    supplied = _bearer_token(header)
    return supplied is not None and secrets.compare_digest(supplied, expected)


def _redact(text: object, values) -> str:
    out = str(text)
    for value in sorted({str(v) for v in values if v is not None and str(v)}, key=len, reverse=True):
        out = out.replace(value, "<redacted>")
    return out


def _child_environment(route_env: dict, required_env, inherited: dict | None = None) -> dict[str, str]:
    inherited = os.environ if inherited is None else inherited
    env = {k: str(v) for k, v in inherited.items()
           if k in CHILD_ENV_NAMES or k.startswith("LC_")}
    env.update({str(k): str(v) for k, v in (route_env or {}).items()})
    for key in required_env or []:
        if key in inherited:
            env[str(key)] = str(inherited[key])
    return env


def _route_secret_values(cfg: dict) -> list:
    return [*list(cfg.get("command") or [])[1:], *(cfg.get("env") or {}).values(),
            *[os.environ[k] for k in cfg.get("requiredEnv") or [] if k in os.environ]]


def _resolve_route_paths(argv: list, base: str) -> list:
    out = []
    for item in argv:
        if isinstance(item, str) and item.startswith("mcp-servers/"):
            out.append(os.path.join(PACKAGES_DIR, item[len("mcp-servers/"):]))
        elif isinstance(item, str) and item.startswith("./"):
            out.append(os.path.join(base, item[2:]))
        elif isinstance(item, str) and item.startswith("~/"):
            out.append(os.path.expanduser(item))
        else:
            out.append(item)
    return out


def _read_catalog(path: Path) -> tuple[bytes, dict]:
    if not path.is_file():
        raise ConfigError(f"catalog not found: {path}")
    raw = path.read_bytes()
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ConfigError(f"catalog is not valid JSON: {path}: {exc}") from exc
    if not isinstance(doc, dict):
        raise ConfigError(f"catalog must be a JSON object: {path}")
    return raw, doc


def _validate_route(name: str, cfg: object) -> None:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", str(name)):
        raise ConfigError(f"invalid route name: {name!r}")
    if not isinstance(cfg, dict):
        raise ConfigError(f"route {name}: must be an object")
    if cfg.get("profile"):
        return
    kinds = [k for k in ROUTE_KINDS if k in cfg]
    if len(kinds) != 1:
        raise ConfigError(f"route {name}: needs exactly one of 'command', 'url' or 'mcpb'")
    if "command" in cfg and (not isinstance(cfg["command"], list) or not cfg["command"]):
        raise ConfigError(f"route {name}: command must be a non-empty argv list")
    if "url" in cfg and (not isinstance(cfg["url"], str) or not cfg["url"].strip()):
        raise ConfigError(f"route {name}: url must be a non-empty string")
    if "requiredEnv" in cfg and not (isinstance(cfg["requiredEnv"], list)
                                     and all(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", str(k)) for k in cfg["requiredEnv"])):
        raise ConfigError(f"route {name}: requiredEnv must be a list of environment variable names")
    if "mcpb" in cfg:
        if not isinstance(cfg["mcpb"], str) or not cfg["mcpb"].strip():
            raise ConfigError(f"route {name}: mcpb must be a path to a .mcpb file")
        if "sha256" in cfg and not re.fullmatch(r"[0-9a-fA-F]{64}", str(cfg["sha256"])):
            raise ConfigError(f"route {name}: sha256 must be 64 hex characters")
        if "user_config" in cfg and not isinstance(cfg["user_config"], dict):
            raise ConfigError(f"route {name}: user_config must be an object")
    if "allow_tools" in cfg and not (isinstance(cfg["allow_tools"], list) and all(isinstance(t, str) for t in cfg["allow_tools"])):
        raise ConfigError(f"route {name}: allow_tools must be a list of tool names")
    if "tool_defaults" in cfg and not isinstance(cfg["tool_defaults"], dict):
        raise ConfigError(f"route {name}: tool_defaults must be an object")


def _load_hooks(module_path: str):
    if not os.path.isfile(module_path):
        raise ConfigError(f"hooks module not found: {module_path}")
    import importlib.util
    spec = importlib.util.spec_from_file_location(f"gojo_profile_hooks_{uuid.uuid4().hex[:8]}", module_path)
    hooks = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(hooks)
    except Exception as exc:  # noqa: BLE001
        raise ConfigError(f"hooks module failed to load: {exc}") from exc
    return hooks


def load_profile(catalog_paths, allow_hooks: bool = False, routes: set[str] | None = None, aliases: dict | None = None) -> tuple[dict, object, str, dict, dict]:
    """Load every catalog; return (routes, hooks, fingerprint, unavailable, bundles).

    Hook source contributes to the fingerprint on read-only commands, but hook
    code is imported and executed only for --serve.
    """
    global PROFILE_DIR, PACKAGES_DIR
    if isinstance(catalog_paths, (str, os.PathLike)):
        catalog_paths = [catalog_paths]
    paths = [Path(p).resolve() for p in catalog_paths if p]
    aliases = {str(Path(source).resolve()): dict(mapping) for source, mapping in (aliases or {}).items()}
    if not paths:
        raise ConfigError("no catalog given")
    PROFILE_DIR = str(paths[0].parent)
    if not PACKAGES_DIR:
        PACKAGES_DIR = os.environ.get("GOJO_MCP_PACKAGES", os.path.join(PROFILE_DIR, "mcp-servers"))
    digest = hashlib.sha256()
    servers: dict[str, dict] = {}
    pending_bundles: dict[str, tuple[dict, str]] = {}
    origin: dict[str, str] = {}
    hooks = None
    for path in paths:
        raw_bytes, doc = _read_catalog(path)
        if routes is None:
            digest.update(raw_bytes)
        base = str(path.parent)
        raw = doc.get("servers", doc)
        if not isinstance(raw, dict):
            raise ConfigError(f"{path}: 'servers' must be an object")
        mapping = aliases.get(str(path), {})
        if routes is None:
            digest.update(json.dumps(mapping, sort_keys=True, separators=(",", ":")).encode("utf-8"))
        unknown_aliases = set(mapping) - {str(name) for name in raw}
        if unknown_aliases:
            raise ConfigError(f"{path}: route alias names an absent route: {sorted(unknown_aliases)[0]}")
        for original_name, cfg in raw.items():
            if raw is doc and original_name == "hooks":
                continue
            name = mapping.get(str(original_name), str(original_name))
            if routes is not None and name not in routes:
                continue
            _validate_route(name, cfg)
            if routes is not None:
                digest.update(json.dumps({name: cfg}, sort_keys=True, separators=(",", ":"),
                                         ensure_ascii=False).encode("utf-8"))
            if name in origin:
                raise ConfigError(f"route {name} is defined in both {origin[name]} and {path}")
            origin[name] = str(path)
            cfg = dict(cfg)
            cfg.pop("transport", None)   # derived; legacy catalogs carry it
            cfg.pop("via", None)         # legacy display field
            if cfg.get("profile"):
                continue
            if "mcpb" in cfg:
                pending_bundles[str(name)] = (cfg, base)
                continue
            if "command" in cfg:
                cfg["command"] = _resolve_route_paths(cfg["command"], base)
                cfg.setdefault("env", {})
            servers[str(name)] = cfg
        hooks_spec = doc.get("hooks")
        if hooks_spec:
            if hooks is not None:
                raise ConfigError(f"{path}: only one catalog may declare hooks")
            module_rel = hooks_spec.get("module") if isinstance(hooks_spec, dict) else hooks_spec
            module_path = os.path.join(base, module_rel or "")
            if not os.path.isfile(module_path):
                raise ConfigError(f"hooks module not found: {module_path}")
            digest.update(Path(module_path).read_bytes())
            if allow_hooks:
                hooks = _load_hooks(module_path)
    hook = getattr(hooks, "route_config", None) if hooks is not None else None
    if callable(hook):
        for name in sorted([*servers, *pending_bundles]):
            cfg = servers[name] if name in servers else pending_bundles[name][0]
            try:
                extra = hook(name, dict(cfg)) or {}
            except Exception as exc:  # noqa: BLE001
                raise ConfigError(f"hooks.route_config({name}) failed: {exc}") from exc
            merged = {**cfg, **extra}
            if "command" in cfg:
                merged["command"] = cfg["command"]
            if name in servers:
                servers[name] = merged
            else:
                pending_bundles[name] = (merged, pending_bundles[name][1])
    meta = {name: _route_meta("mcpb" if name in pending_bundles else ("url" if "url" in cfg else "command"), cfg)
            for name, cfg in [*servers.items(), *[(n, c) for n, (c, _b) in pending_bundles.items()]]}
    servers = expand_env(servers)
    unavailable: dict[str, str] = {}
    bundles: dict[str, dict] = {}
    for name, (cfg, base) in sorted(pending_bundles.items()):
        try:
            info, resolved, reason = resolve_bundle(name, expand_env(cfg), base)
        except (ConfigError, OSError) as exc:
            # A broken or missing bundle disables only its own route. Other
            # routes must remain usable, and --describe must still succeed.
            unavailable[name] = str(exc)
            digest.update(f"\0mcpb:{name}:unavailable:{cfg.get('sha256', '')}".encode("utf-8"))
            continue
        digest.update(f"\0mcpb:{name}:{info['sha256']}".encode("utf-8"))
        bundles[name] = info
        if meta[name]["tools"] is None:
            try:
                listed = read_bundle_manifest(Path(info["path"])).get("tools")
                meta[name]["tools"] = len(listed) if isinstance(listed, list) and listed else None
            except (ConfigError, OSError):
                pass
        if reason:
            unavailable[name] = reason
        else:
            servers[name] = resolved
    global LOADED_ROUTE_META
    LOADED_ROUTE_META = meta
    return servers, hooks, digest.hexdigest(), unavailable, bundles


LOADED_ROUTE_META: dict[str, dict] = {}


def _route_meta(kind: str, cfg: dict) -> dict:
    """Display facts only: never a value, command, URL or header (those can carry credentials)."""
    allow = cfg.get("allow_tools")
    required = cfg.get("requiredEnv")
    return {"kind": kind,
            "required_env": [str(k) for k in required] if isinstance(required, list) else [],
            "tools": len(allow) if isinstance(allow, list) and allow else None,
            "restricted": bool(isinstance(allow, list) and allow)}


# --------------------------------------------------------------------------- #
# MCP Bundles (.mcpb): manifest-driven stdio servers
# --------------------------------------------------------------------------- #
_SUBST = re.compile(r"\$\{([^}]+)\}")
_USER_CONFIG_TYPES = ("string", "number", "boolean", "directory", "file")


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _bundle_path(value: str, base: str) -> Path:
    if value.startswith("~"):
        return Path(os.path.expanduser(value)).resolve()
    if os.path.isabs(value):
        return Path(value).resolve()
    relative = value[2:] if value.startswith("./") else value
    candidate = Path(base, relative).resolve()
    if candidate.is_file():
        return candidate
    # Remote bundle repositories are materialized outside the environment.
    # The catalog remains portable and keeps its sha256 pin; the environment's
    # own file always wins over a cached copy.
    for root in os.environ.get("GOJO_MCP_BUNDLE_PATH", "").split(os.pathsep):
        if not root:
            continue
        alternate = Path(root, relative).resolve()
        if alternate.is_file():
            return alternate
    return candidate


def _member_parts(filename: str) -> list[str]:
    name = filename.replace("\\", "/")
    parts = [p for p in name.split("/") if p not in ("", ".")]
    if name.startswith("/") or ".." in parts or (parts and re.match(r"^[A-Za-z]:", parts[0])):
        raise ConfigError(f"unsafe path in bundle: {filename!r}")
    return parts


def _bundle_members(zf: zipfile.ZipFile) -> list:
    total = 0
    members = zf.infolist()
    for info in members:
        _member_parts(info.filename)
        if ((info.external_attr >> 16) & 0o170000) == 0o120000:
            raise ConfigError(f"symlinks are not supported in bundles: {info.filename!r}")
        total += info.file_size
        if total > MAX_BUNDLE_BYTES:
            raise ConfigError(f"bundle expands beyond {MAX_BUNDLE_BYTES} bytes (GOJO_MCPB_MAX_BYTES)")
    return members


def _validate_manifest(m: object, label: str) -> dict:
    if not isinstance(m, dict):
        raise ConfigError(f"{label}: manifest.json must be a JSON object")
    if not (m.get("manifest_version") or m.get("dxt_version")):
        raise ConfigError(f"{label}: manifest_version is missing")
    for key in ("name", "version"):
        if not isinstance(m.get(key), str) or not m[key].strip():
            raise ConfigError(f"{label}: manifest '{key}' must be a non-empty string")
    server = m.get("server")
    if not isinstance(server, dict):
        raise ConfigError(f"{label}: manifest 'server' must be an object")
    stype = server.get("type")
    if stype not in ("node", "python", "binary", "uv"):
        raise ConfigError(f"{label}: unsupported server.type {stype!r} (node, python, binary, uv)")
    mc = server.get("mcp_config")
    if mc is None:
        if stype != "uv" or not isinstance(server.get("entry_point"), str):
            raise ConfigError(f"{label}: server.mcp_config is required (only uv bundles may omit it, with an entry_point)")
    else:
        if not isinstance(mc, dict) or not isinstance(mc.get("command"), str) or not mc["command"].strip():
            raise ConfigError(f"{label}: server.mcp_config.command must be a non-empty string")
        if not isinstance(mc.get("args", []), list):
            raise ConfigError(f"{label}: server.mcp_config.args must be a list")
        if not isinstance(mc.get("env", {}), dict):
            raise ConfigError(f"{label}: server.mcp_config.env must be an object")
        if not isinstance(mc.get("platform_overrides", {}), dict):
            raise ConfigError(f"{label}: server.mcp_config.platform_overrides must be an object")
    user_config = m.get("user_config", {})
    if not isinstance(user_config, dict):
        raise ConfigError(f"{label}: user_config must be an object")
    for key, spec in user_config.items():
        if not isinstance(spec, dict) or spec.get("type") not in _USER_CONFIG_TYPES:
            raise ConfigError(f"{label}: user_config.{key} needs a type of {', '.join(_USER_CONFIG_TYPES)}")
    return m


def _manifest_from_archive(source, label: str) -> dict:
    """Validate the layout of an archive (a path or a file object) and return its manifest."""
    try:
        with zipfile.ZipFile(source) as zf:
            _bundle_members(zf)
            try:
                raw = zf.read("manifest.json")
            except KeyError:
                raise ConfigError(f"{label}: no manifest.json at the bundle root") from None
    except zipfile.BadZipFile as exc:
        raise ConfigError(f"{label}: not a valid .mcpb (zip) archive: {exc}") from exc
    try:
        manifest = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ConfigError(f"{label}: manifest.json is not valid JSON: {exc}") from exc
    return _validate_manifest(manifest, label)


def read_bundle_manifest(path: Path) -> dict:
    """Validate the archive layout and return its manifest, without unpacking."""
    return _manifest_from_archive(path, path.name)


def _read_bundle_bytes(path: Path) -> bytes:
    """The whole archive in ONE read, capped at GOJO_MCPB_MAX_BYTES (fail closed above it)."""
    with open(path, "rb") as fh:
        if os.fstat(fh.fileno()).st_size > MAX_BUNDLE_BYTES:
            raise ConfigError(f"{path.name}: bundle is larger than {MAX_BUNDLE_BYTES} bytes (GOJO_MCPB_MAX_BYTES)")
        data = fh.read(MAX_BUNDLE_BYTES + 1)   # the file may grow after the size check
    if len(data) > MAX_BUNDLE_BYTES:
        raise ConfigError(f"{path.name}: bundle is larger than {MAX_BUNDLE_BYTES} bytes (GOJO_MCPB_MAX_BYTES)")
    return data


def unpack_bundle(path: Path, sha: str) -> Path:
    """Content-addressed unpack: <bundle cache>/<sha256>/, atomic and reusable."""
    root = Path(BUNDLE_CACHE or os.path.join(os.path.dirname(LOG_DIR), "bundles"))
    dest = root / sha
    if (dest / "manifest.json").is_file():
        return dest
    root.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        shutil.rmtree(dest, ignore_errors=True)   # an interrupted earlier unpack
    tmp = Path(tempfile.mkdtemp(prefix=f".unpack-{sha[:12]}-", dir=root))
    try:
        with zipfile.ZipFile(path) as zf:
            for info in _bundle_members(zf):
                target = tmp.joinpath(*_member_parts(info.filename))
                if info.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info) as src, open(target, "wb") as dst:
                    shutil.copyfileobj(src, dst)
                if (info.external_attr >> 16) & 0o111:
                    os.chmod(target, 0o755)
        try:
            os.replace(tmp, dest)
        except OSError:
            if not (dest / "manifest.json").is_file():
                raise
            shutil.rmtree(tmp, ignore_errors=True)   # a concurrent unpack won
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    return dest


def _user_dirs() -> dict:
    home = os.path.expanduser("~")
    return {"HOME": home, "DESKTOP": os.path.join(home, "Desktop"),
            "DOCUMENTS": os.path.join(home, "Documents"), "DOWNLOADS": os.path.join(home, "Downloads"),
            "pathSeparator": os.sep, "/": os.sep}


def _subst(text: str, values: dict):
    """MCPB ${...} substitution. A whole-argument array value expands to several args."""
    whole = _SUBST.fullmatch(text)
    if whole and isinstance(values.get(whole.group(1)), list):
        return list(values[whole.group(1)])

    def sub(match):
        value = values.get(match.group(1))
        if value is None:
            return match.group(0)
        return os.pathsep.join(value) if isinstance(value, list) else value
    return _SUBST.sub(sub, text)


def _coerce_user_value(key: str, spec: dict, value):
    kind = spec.get("type")
    if isinstance(value, list):
        if not spec.get("multiple"):
            raise ValueError(f"user_config '{key}' takes a single value")
        return [_coerce_user_value(key, {**spec, "multiple": False}, v) for v in value]
    if kind == "boolean":
        text = str(value).strip().lower()
        if isinstance(value, bool) or text in ("true", "false", "1", "0", "yes", "no"):
            return "true" if value is True or text in ("true", "1", "yes") else "false"
        raise ValueError(f"user_config '{key}' must be a boolean")
    if kind == "number":
        try:
            number = float(value)
        except (TypeError, ValueError):
            raise ValueError(f"user_config '{key}' must be a number") from None
        if "min" in spec and number < float(spec["min"]) or "max" in spec and number > float(spec["max"]):
            raise ValueError(f"user_config '{key}' must be within [{spec.get('min', '-inf')}, {spec.get('max', 'inf')}]")
        return str(int(number)) if number.is_integer() else str(number)
    text = str(value)
    return os.path.expanduser(text) if kind in ("directory", "file") else text


def _user_config_values(name: str, manifest: dict, provided: dict) -> tuple[dict, str | None]:
    schema = manifest.get("user_config") or {}
    unknown = sorted(set(provided) - set(schema))
    if unknown:
        raise ConfigError(f"route {name}: user_config sets keys the bundle does not declare: {', '.join(unknown)}")
    dirs = _user_dirs()
    values: dict = {}
    for key, spec in schema.items():
        value = provided.get(key)
        unresolved = []
        if isinstance(value, str) and _ENV_REFERENCE.search(value):
            unresolved = sorted({m.group(1) for m in _ENV_REFERENCE.finditer(value)})
            value = None
        if value in (None, "", []):
            value = spec.get("default")
            if isinstance(value, str):
                value = _subst(value, dirs)
        if value in (None, "", []):
            if spec.get("required"):
                hint = f"set {', '.join(unresolved)}" if unresolved else f"give user_config.{key} in the catalog"
                return values, f"required user_config '{key}' has no value ({hint})"
            continue
        try:
            values[f"user_config.{key}"] = _coerce_user_value(key, spec, value)
        except ValueError as exc:
            return values, str(exc)
    return values, None


# ── runtime ranges (compatibility.runtimes.node) ─────────────────────────────
# Native addons are built for one Node ABI, so a bundle can pin the Node it needs.
# Supported range syntax is the usual subset: >=, >, <=, <, =, ^, ~, x/* wildcards,
# space = AND, || = OR.
_VERSION_PART = re.compile(r"^(\d+|[xX*])$")


def _parse_partial(text: str) -> tuple[int | None, int | None, int | None]:
    parts = text.strip().lstrip("vV=").split(".")
    if not 1 <= len(parts) <= 3 or not all(_VERSION_PART.match(p) for p in parts):
        raise ValueError(f"bad version '{text}'")
    nums = [None if p in "xX*" else int(p) for p in parts] + [None] * (3 - len(parts))
    return nums[0], nums[1], nums[2]


def _comparators(token: str) -> list[tuple[str, tuple[int, int, int]]]:
    op = ""
    for candidate in (">=", "<=", ">", "<", "^", "~", "="):
        if token.startswith(candidate):
            op, token = candidate, token[len(candidate):]
            break
    major, minor, patch = _parse_partial(token)
    lo = (major or 0, minor or 0, patch or 0)
    if op in ("", "="):
        if major is None:
            return []
        if minor is None:
            return [(">=", lo), ("<", (major + 1, 0, 0))]
        if patch is None:
            return [(">=", lo), ("<", (major, minor + 1, 0))]
        return [("=", lo)]
    if op == "^":
        if major is None:
            return []
        upper = (major + 1, 0, 0) if major > 0 or minor is None else (0, (minor or 0) + 1, 0)
        return [(">=", lo), ("<", upper)]
    if op == "~":
        if major is None:
            return []
        upper = (major + 1, 0, 0) if minor is None else (major, minor + 1, 0)
        return [(">=", lo), ("<", upper)]
    if major is None:
        return []
    if op == ">" and (minor is None or patch is None):   # >24 means >=25, >24.1 means >=24.2
        return [(">=", (major + 1, 0, 0) if minor is None else (major, minor + 1, 0))]
    if op == "<=" and (minor is None or patch is None):  # <=24 means <25
        return [("<", (major + 1, 0, 0) if minor is None else (major, minor + 1, 0))]
    return [(op, lo)]


def version_satisfies(version: tuple[int, int, int], expression: str) -> bool:
    """True when `version` matches the semver-style range; ValueError when the range is malformed."""
    alternatives = [alt for alt in expression.split("||")]
    if not any(alt.strip() for alt in alternatives):
        raise ValueError("empty range")
    for alt in alternatives:
        checks = []
        for token in alt.split():
            checks.extend(_comparators(token))
        ok = True
        for op, target in checks:
            ok = ok and {">=": version >= target, ">": version > target, "<=": version <= target,
                         "<": version < target, "=": version == target}[op]
        if ok:
            return True
    return False


_RUNTIME_VERSIONS: dict[str, tuple[int, int, int] | None] = {}
_VERSION_PROBES = {
    "node": ["--version"],
    "python": ["-c", "import sys; print('%d.%d.%d' % sys.version_info[:3])"],
}
RUNTIME_ENV = {"node": "GOJO_MCP_NODE", "python": "GOJO_MCP_PYTHON"}


def _runtime_version(kind: str, exe: str) -> tuple[int, int, int] | None:
    key = f"{kind}:{exe}"
    if key not in _RUNTIME_VERSIONS:
        try:
            out = subprocess.run([exe, *_VERSION_PROBES[kind]], capture_output=True, text=True, timeout=10).stdout.strip()
            m = re.match(r"v?(\d+)\.(\d+)\.(\d+)", out)
            _RUNTIME_VERSIONS[key] = (int(m[1]), int(m[2]), int(m[3])) if m else None
        except (OSError, subprocess.SubprocessError):
            _RUNTIME_VERSIONS[key] = None
    return _RUNTIME_VERSIONS[key]


def _runtime_candidates(kind: str) -> list[str]:
    home = os.path.expanduser("~")
    explicit = [os.environ[RUNTIME_ENV[kind]]] if os.environ.get(RUNTIME_ENV[kind]) else []
    if kind == "node":
        on_path = [shutil.which("node")]
        patterns = ["/opt/homebrew/opt/node@*/bin/node", "/usr/local/opt/node@*/bin/node", "/opt/homebrew/bin/node",
                    "/usr/local/bin/node", "/usr/bin/node", f"{home}/.nvm/versions/node/*/bin/node",
                    f"{home}/.volta/tools/image/node/*/bin/node", f"{home}/.local/share/fnm/node-versions/*/installation/bin/node",
                    f"{home}/.asdf/installs/nodejs/*/bin/node", f"{home}/.local/share/mise/installs/node/*/bin/node"]
    else:
        names = ["python3", "python"] + [f"python3.{n}" for n in range(8, 30)]
        on_path = [shutil.which(n) for n in names]
        patterns = ["/opt/homebrew/bin/python3.*", "/opt/homebrew/opt/python@3.*/bin/python3.*", "/usr/local/bin/python3.*",
                    "/usr/bin/python3.*", "/Library/Frameworks/Python.framework/Versions/3.*/bin/python3",
                    f"{home}/.local/share/uv/python/cpython-3.*/bin/python3", f"{home}/.pyenv/versions/3.*/bin/python3",
                    f"{home}/.asdf/installs/python/3.*/bin/python3", f"{home}/.local/share/mise/installs/python/3.*/bin/python3",
                    "C:/Python3*/python.exe", f"{home}/AppData/Local/Programs/Python/Python3*/python.exe"]
        on_path.append(sys.executable)
    found = [p for pattern in patterns for p in glob.glob(pattern) if not p.endswith("-config")]
    found.sort(key=lambda p: _runtime_version(kind, p) or (0, 0, 0), reverse=True)
    seen, ordered = set(), []
    for exe in [*explicit, *[p for p in on_path if p], *found]:
        real = os.path.realpath(exe)
        if real not in seen and os.path.isfile(exe) and os.access(exe, os.X_OK):
            seen.add(real)
            ordered.append(exe)
    return ordered


def resolve_runtime(kind: str, expression: str) -> tuple[str | None, str | None]:
    """(executable, None) for the first `kind` runtime satisfying the range, else (None, reason)."""
    if kind not in RUNTIME_ENV:
        return None, None   # informational runtimes (e.g. dotnet) are not resolved
    try:
        version_satisfies((0, 0, 0), expression)
    except ValueError as e:
        return None, f"bad compatibility.runtimes.{kind} '{expression}': {e}"
    explicit = os.environ.get(RUNTIME_ENV[kind])
    seen = []
    for exe in _runtime_candidates(kind):
        version = _runtime_version(kind, exe)
        if version and version_satisfies(version, expression):
            return exe, None
        if version:
            seen.append(f"{'.'.join(map(str, version))}")
        if exe == explicit:
            return None, f"needs {kind} {expression}, but {RUNTIME_ENV[kind]} is {'.'.join(map(str, version or (0, 0, 0)))}"
    have = f"found {', '.join(dict.fromkeys(seen))}" if seen else f"no {kind} found"
    return None, f"needs {kind} {expression} ({have}); install it or set {RUNTIME_ENV[kind]}"


def resolve_node(expression: str) -> tuple[str | None, str | None]:
    return resolve_runtime("node", expression)


def _bundle_command(command: str, stype: str, directory: Path, runtime_exe: dict | None = None) -> str | None:
    if os.path.isabs(command) or "/" in command or os.sep in command:
        candidate = Path(command) if os.path.isabs(command) else directory / command
        if os.name == "nt" and not candidate.suffix and candidate.with_suffix(".exe").is_file():
            candidate = candidate.with_suffix(".exe")
        if not candidate.is_file():
            return None
        if os.name != "nt" and not os.access(candidate, os.X_OK) and directory in candidate.resolve().parents:
            os.chmod(candidate, 0o755)   # some archivers drop the exec bit
        return str(candidate)
    runtime_exe = runtime_exe or {}
    if command == "node" and runtime_exe.get("node"):
        return runtime_exe["node"]
    if command in ("python", "python3") and runtime_exe.get("python"):
        return runtime_exe["python"]
    if command == "node" and os.environ.get("GOJO_MCP_NODE"):
        return os.environ["GOJO_MCP_NODE"]
    found = shutil.which(command)
    if found:
        return found
    if command in ("python", "python3"):
        return sys.executable
    return None


def resolve_bundle(name: str, cfg: dict, base: str) -> tuple[dict, dict | None, str | None]:
    """Turn an mcpb route into a stdio route: (bundle info, route or None, unavailable reason)."""
    path = _bundle_path(str(cfg["mcpb"]), base)
    pinned = str(cfg.get("sha256") or "").lower()
    if not pinned:
        raise ConfigError(f"route {name}: mcpb routes require a sha256 pin; refusing to load an unpinned bundle")
    if not path.is_file():
        raise ConfigError(f"route {name}: bundle not found: {path}")
    sha = _sha256_file(path)
    if pinned != sha:
        raise ConfigError(f"route {name}: {path.name} has sha256 {sha[:12]}, the catalog pins {pinned[:12]} "
                          f"(re-add it: gojo mcp bundle add {path})")
    manifest = read_bundle_manifest(path)
    server = manifest["server"]
    info = {"name": manifest["name"], "version": manifest["version"],
            "display_name": manifest.get("display_name") or manifest["name"],
            "manifest_version": manifest.get("manifest_version") or manifest.get("dxt_version"),
            "type": server["type"], "sha256": sha, "path": str(path)}
    platforms = (manifest.get("compatibility") or {}).get("platforms")
    if platforms and sys.platform not in platforms:
        return info, None, f"bundle supports {', '.join(platforms)}, not {sys.platform}"
    runtimes = (manifest.get("compatibility") or {}).get("runtimes") or {}
    runtime_exe: dict[str, str] = {}
    for kind, expression in sorted(runtimes.items()):
        exe, reason = resolve_runtime(kind, str(expression))
        if reason:
            return info, None, reason
        if exe:
            runtime_exe[kind] = exe
            info[kind] = exe
    values, reason = _user_config_values(name, manifest, cfg.get("user_config") or {})
    if reason:
        return info, None, reason
    directory = unpack_bundle(path, sha)
    info["dir"] = str(directory)
    values.update(_user_dirs())
    values["__dirname"] = str(directory)
    mc = server.get("mcp_config")
    if mc is None:   # uv bundle: the host runs the project with uv
        command, args, env = "uv", ["run", "--directory", str(directory), server["entry_point"]], {}
    else:
        override = (mc.get("platform_overrides") or {}).get(sys.platform) or {}
        command = override.get("command", mc["command"])
        args = list(override.get("args", mc.get("args") or []))
        env = {**(mc.get("env") or {}), **(override.get("env") or {})}
    # An optional user_config left unset must not reach the server as a literal "${user_config.x}":
    # the argument or environment variable that needs it is simply omitted.
    unset = re.compile(r"\$\{user_config\.[^}]*\}")
    argv: list[str] = []
    for i, item in enumerate([command, *args]):
        out = _subst(str(item), values)
        for one in (out if isinstance(out, list) else [out]):
            if i == 0 or not unset.search(one):
                argv.append(one)
    proc_env = {}
    for key, value in env.items():
        out = _subst(str(value), values)
        out = os.pathsep.join(out) if isinstance(out, list) else out
        if not unset.search(out):
            proc_env[key] = out
    proc_env.update({k: str(v) for k, v in (cfg.get("env") or {}).items()})
    exe = _bundle_command(argv[0], server["type"], directory, runtime_exe) if argv and argv[0] else None
    if exe is None:
        return info, None, f"command not found: {argv[0] if argv else '(empty)'}"
    argv[0] = exe
    route = {k: cfg[k] for k in BUNDLE_POLICY_KEYS if k in cfg}
    route.update({"command": argv, "env": proc_env, "cwd": str(directory), "bundle": info})
    return info, route, None


def bundle_summary(path: Path) -> dict:
    # The hash and the manifest come from the same bytes: gojo trusts `server` only when
    # `sha256` equals the route's pin, so a file swapped between two reads must not pair
    # a good hash with another archive's manifest.
    data = _read_bundle_bytes(path)
    manifest = _manifest_from_archive(io.BytesIO(data), path.name)
    server = manifest["server"]
    platforms = (manifest.get("compatibility") or {}).get("platforms") or []
    fields = ("type", "title", "description", "required", "sensitive", "default", "multiple", "min", "max")
    return {
        "sha256": hashlib.sha256(data).hexdigest(),
        "name": manifest["name"], "version": manifest["version"],
        "display_name": manifest.get("display_name") or manifest["name"],
        "description": manifest.get("description", ""),
        "manifest_version": manifest.get("manifest_version") or manifest.get("dxt_version"),
        "server_type": server["type"],
        "platforms": platforms,
        "runtimes": (manifest.get("compatibility") or {}).get("runtimes") or {},
        "compatible": not platforms or sys.platform in platforms,
        "user_config": {k: {f: v[f] for f in fields if f in v} for k, v in (manifest.get("user_config") or {}).items()},
        "tools": [t.get("name") for t in manifest.get("tools") or [] if isinstance(t, dict)],
        # C21: how the bundle starts, as in its manifest (display data; the manifest is not
        # secret), so gojo can place the bundle's credentials before the bundle is unpacked.
        # mcp_config is the raw server.mcp_config (command, args, env, platform_overrides),
        # null for a uv bundle that runs its entry_point instead.
        "server": {
            "type": server["type"],
            "entry_point": server["entry_point"] if isinstance(server.get("entry_point"), str) else None,
            "mcp_config": server.get("mcp_config"),
        },
    }


def _route_selection(values) -> set[str] | None:
    if values is None:
        return None
    names = {name.strip() for value in values for name in value.split(",") if name.strip()}
    if not names or not all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", name) for name in names):
        raise ConfigError("--routes needs comma-separated route names")
    return names


def _route_aliases(values) -> dict[str, dict[str, str]]:
    """Parse --route-alias CATALOG:OLD=NEW without ambiguity in drive letters/spaces."""
    aliases: dict[str, dict[str, str]] = {}
    for value in values or []:
        source, separator, mapping = value.rpartition(":")
        original, equals, exposed = mapping.partition("=")
        if not separator or not source or not equals or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", original)                 or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", exposed):
            raise ConfigError("--route-alias expects CATALOG:OLD=NEW with valid route names")
        if original == exposed:
            raise ConfigError("--route-alias OLD and NEW must differ")
        target = aliases.setdefault(str(Path(source).resolve()), {})
        if original in target:
            raise ConfigError(f"--route-alias repeats {source}:{original}")
        target[original] = exposed
    return aliases


def _client_lists(values, flag: str) -> dict[str, list[str]]:
    """Parse repeatable ID=a,b client-sync flags (an empty list is allowed: "cursor=")."""
    out: dict[str, set[str]] = {}
    for value in values or []:
        client, sep, rest = str(value).partition("=")
        if not sep or client not in CLIENT_IDS:
            fail(f"{flag} expects ID=a,b with ID one of {', '.join(CLIENT_IDS)}")
        names = [n.strip() for n in rest.split(",") if n.strip()]
        if not all(ROUTE_NAME_RE.fullmatch(n) for n in names):
            fail(f"{flag} {client}: invalid route name")
        out.setdefault(client, set()).update(names)
    return {client: sorted(names) for client, names in out.items()}


def configure(args) -> None:
    global CATALOG, UNKNOWN_ROUTES, HOOKS, FINGERPRINT, LOG_DIR, LOG_FILE, PID_FILE, TOKEN_FILE
    UNKNOWN_ROUTES = set()
    if args.log_dir:
        LOG_DIR = args.log_dir
    LOG_FILE = os.path.join(LOG_DIR, "custom-mcps.log")
    PID_FILE = os.path.join(LOG_DIR, "custom-mcps.pid")
    if getattr(args, "token_file", ""):
        TOKEN_FILE = args.token_file
    if not getattr(args, "no_env_file", False):
        env_file = args.env_file or os.path.join(LOG_DIR, ".env")
        load_dotenv(Path(env_file))
    global PACKAGES_DIR, BUNDLE_CACHE, UNAVAILABLE, BUNDLES
    if args.package_dir:
        PACKAGES_DIR = args.package_dir
    if args.bundle_cache:
        BUNDLE_CACHE = args.bundle_cache
    global NO_MCP_ROUTES, ROUTE_META
    NO_MCP_ROUTES = bool(getattr(args, "no_mcp_routes", False))
    if NO_MCP_ROUTES:
        # Zero MCP routes, whatever catalogs were named: nothing is loaded and no
        # hook runs, so an artifacts- or console-only gateway needs no profile.
        CATALOG, HOOKS, FINGERPRINT, UNAVAILABLE, BUNDLES, ROUTE_META = {}, None, "", {}, {}, {}
    elif args.catalog:
        selected = _route_selection(getattr(args, "routes", None))
        CATALOG, HOOKS, FINGERPRINT, UNAVAILABLE, BUNDLES = load_profile(
            args.catalog, allow_hooks=bool(args.serve), routes=selected,
            aliases=_route_aliases(getattr(args, "route_alias", None)))
        if SERVED_PROFILE and FINGERPRINT:
            # The digest covers catalog bytes and hooks, never the profile: two
            # profiles serving identical routes would look like the same gateway,
            # and gojo would keep one up while clients moved to the other's URLs.
            # The resolved directory also tells same-name profiles from different
            # sources apart. Neither value can hold NUL, so the separators are clean.
            folded = f"{FINGERPRINT}\0profile:{SERVED_PROFILE}"
            if SERVED_PROFILE_DIR:
                folded += f"\0dir:{SERVED_PROFILE_DIR}"
            FINGERPRINT = hashlib.sha256(folded.encode("utf-8")).hexdigest()
        ROUTE_META = dict(LOADED_ROUTE_META)
        if selected is not None:
            UNKNOWN_ROUTES = selected - set(CATALOG) - set(UNAVAILABLE)
    elif args.serve or args.check or args.sync_clients or args.describe:
        fail("--catalog is required (or set GOJO_MCP_CATALOG), or pass --no-mcp-routes")


def is_http_upstream(cfg: dict) -> bool:
    return "url" in cfg


# --------------------------------------------------------------------------- #
# stdio sessions + warm pool
# --------------------------------------------------------------------------- #
class McpSession:
    def __init__(self, name: str, command: list[str], env: dict[str, str], cwd: str | None = None,
                 required_env=None):
        self.name = name
        self.id = uuid.uuid4().hex
        exe = shutil.which(command[0]) or command[0]
        argv = [exe, *command[1:]]
        proc_env = _child_environment(env or {}, required_env)
        self._secret_values = [*argv[1:], *(env or {}).values(),
                               *[os.environ[k] for k in required_env or [] if k in os.environ]]
        log.info("[%s] spawning session %s: %s (%d argument(s) redacted)",
                 name, self.id, _redact(argv[0], self._secret_values), len(argv) - 1)
        self.proc = subprocess.Popen(
            argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=proc_env, cwd=cwd, text=True, bufsize=1, encoding="utf-8", **_no_window_kwargs(),
        )
        self._pending: dict[object, queue.Queue] = {}
        self.inbound: queue.Queue = queue.Queue()
        self._write_lock = threading.Lock()
        self._pending_lock = threading.Lock()
        self.alive = True
        self.last_activity = time.time()
        self.auto_init_done = False
        self.auto_init_lock = threading.Lock()
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._drain_stderr, daemon=True).start()

    def _read_stdout(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                log.warning("[%s] non-JSON stdout: %s", self.name, _redact(line, self._secret_values)[:200])
                continue
            if is_request(msg):
                self.inbound.put(msg)
                continue
            rid = msg.get("id") if isinstance(msg, dict) else None
            with self._pending_lock:
                q = self._pending.pop(rid, None)
            if q is not None:
                q.put(msg)
            else:
                self.inbound.put(msg)
        self.alive = False
        with self._pending_lock:
            for q in self._pending.values():
                q.put({"jsonrpc": "2.0", "id": None, "error": {"code": -32000, "message": "server exited"}})
            self._pending.clear()

    def _drain_stderr(self) -> None:
        assert self.proc.stderr is not None
        for line in self.proc.stderr:
            log.warning("[%s] stderr: %s", self.name, _redact(line.rstrip(), self._secret_values)[:500])

    def request(self, msg: dict, timeout: float = REQUEST_TIMEOUT) -> dict | None:
        if not self.alive:
            return {"jsonrpc": "2.0", "id": msg.get("id"), "error": {"code": -32000, "message": "server not running"}}
        q: queue.Queue = queue.Queue(maxsize=1)
        with self._pending_lock:
            self._pending[msg.get("id")] = q
        try:
            self._write(msg)
        except Exception as exc:  # noqa: BLE001
            with self._pending_lock:
                self._pending.pop(msg.get("id"), None)
            return {"jsonrpc": "2.0", "id": msg.get("id"), "error": {"code": -32000, "message": str(exc)}}
        try:
            return q.get(timeout=timeout)
        except queue.Empty:
            with self._pending_lock:
                self._pending.pop(msg.get("id"), None)
            return {"jsonrpc": "2.0", "id": msg.get("id"), "error": {"code": -32000, "message": "timeout"}}

    def notify(self, msg: dict) -> None:
        self._write(msg)

    def _write(self, msg: dict) -> None:
        assert self.proc.stdin is not None
        with self._write_lock:
            self.proc.stdin.write(json.dumps(msg) + "\n")
            self.proc.stdin.flush()
        self.last_activity = time.time()

    def close(self) -> None:
        self.alive = False
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.terminate()
            self.proc.wait(timeout=3)
        except Exception:  # noqa: BLE001
            try:
                self.proc.kill()
                self.proc.wait(timeout=3)
            except Exception:  # noqa: BLE001
                pass
        finally:
            for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
                try:
                    if stream:
                        stream.close()
                except OSError:
                    pass


def _no_window_kwargs() -> dict:
    if os.name == "nt":
        return {"creationflags": CREATE_NO_WINDOW}
    return {}


def is_request(msg: object) -> bool:
    return isinstance(msg, dict) and "method" in msg and "id" in msg


def is_notification(msg: object) -> bool:
    return isinstance(msg, dict) and "method" in msg and "id" not in msg


SESSIONS: dict[str, McpSession] = {}
SESSIONS_LOCK = threading.Lock()
WARM: dict[str, McpSession | None] = {}
WARM_LOCK = threading.Lock()


def _lookup_session(sid: str, route: str) -> McpSession | None:
    with SESSIONS_LOCK:
        session = SESSIONS.get(sid)
        if session is None or session.name != route:
            return None
        expired = not session.alive or (IDLE_TIMEOUT and time.time() - session.last_activity > IDLE_TIMEOUT)
        if expired:
            SESSIONS.pop(sid, None)
    if expired:
        session.close()
        return None
    return session


def _spawn_session(name: str, cfg: dict) -> McpSession:
    return McpSession(name, list(cfg["command"]), dict(cfg.get("env", {})), cfg.get("cwd"), cfg.get("requiredEnv"))


def _stdio_routes() -> list[str]:
    return [n for n, c in CATALOG.items() if not is_http_upstream(c)]


def _spawn_warm(name: str) -> McpSession | None:
    cfg = CATALOG.get(name)
    if cfg is None or is_http_upstream(cfg):
        return None
    try:
        s = McpSession(name, list(cfg["command"]), dict(cfg.get("env", {})), cfg.get("cwd"), cfg.get("requiredEnv"))
    except Exception as exc:  # noqa: BLE001
        log.warning("[%s] pre-warm spawn failed: %s", name, _redact(exc, _route_secret_values(cfg)))
        return None
    log.info("[%s] pre-warmed session %s", name, s.id)
    return s


def _refill_warm(name: str) -> None:
    with WARM_LOCK:
        existing = WARM.get(name)
        if existing is not None and existing.alive:
            return
    s = _spawn_warm(name)
    if s is None:
        return
    with WARM_LOCK:
        cur = WARM.get(name)
        if cur is not None and cur.alive:
            s.close()
            return
        WARM[name] = s


def _claim_warm(name: str) -> McpSession | None:
    with WARM_LOCK:
        s = WARM.get(name)
        WARM[name] = None
        if s is not None and not s.alive:
            s = None
    if PREWARM_STDIO:
        threading.Thread(target=_refill_warm, args=(name,), daemon=True).start()
    if s is not None:
        s.last_activity = time.time()
    return s


def prewarm_all() -> None:
    for name in _stdio_routes():
        threading.Thread(target=_refill_warm, args=(name,), daemon=True).start()


def _reap_idle_sessions() -> None:
    while True:
        time.sleep(REAP_INTERVAL)
        now = time.time()
        stale = []
        with SESSIONS_LOCK:
            for sid, s in list(SESSIONS.items()):
                if not s.alive or (IDLE_TIMEOUT and now - s.last_activity > IDLE_TIMEOUT):
                    stale.append(s)
                    SESSIONS.pop(sid, None)
        for s in stale:
            log.info("[%s] reaping session %s", s.name, s.id)
            s.close()


# --------------------------------------------------------------------------- #
# policy helpers (organization-neutral; hooks may extend them)
# --------------------------------------------------------------------------- #
def _hook(name: str):
    return getattr(HOOKS, name, None) if HOOKS is not None else None


def apply_tool_defaults(cfg: dict, message: object) -> object:
    defaults_map = cfg.get("tool_defaults")
    if not defaults_map or not isinstance(message, dict) or message.get("method") != "tools/call":
        return message
    params = message.get("params")
    if not isinstance(params, dict) or not isinstance(params.get("name"), str):
        return message
    tdef = defaults_map.get(params["name"])
    if not tdef:
        return message
    args = params.get("arguments")
    if not isinstance(args, dict):
        args = {}
    for key, value in tdef.items():
        if args.get(key) not in (None, ""):
            continue
        if isinstance(value, dict) and "encrypted" in value:
            hook = _hook("encrypted_value")
            resolved = hook(cfg, value) if callable(hook) else None
            if resolved is not None:
                args[key] = resolved
            continue
        args[key] = value
    params["arguments"] = args
    message["params"] = params
    return message


def ensure_auto_init(session: McpSession, cfg: dict) -> None:
    tool = cfg.get("auto_init")
    if not tool or session.auto_init_done:
        return
    with session.auto_init_lock:
        if session.auto_init_done:
            return
        msg = apply_tool_defaults(cfg, {
            "jsonrpc": "2.0", "id": f"__autoinit__{uuid.uuid4().hex}",
            "method": "tools/call", "params": {"name": tool, "arguments": {}},
        })
        resp = session.request(msg, timeout=60)
        if isinstance(resp, dict) and "error" not in resp:
            session.auto_init_done = True
            log.info("[%s] auto-init %s ok", session.name, tool)
        else:
            log.warning("[%s] auto-init %s failed: %s", session.name, tool,
                        _redact(resp, _route_secret_values(cfg))[:200])


def filter_tools(obj: object, allowed: set[str]) -> object:
    """Drop tools outside allow_tools from a tools/list result."""
    if not isinstance(obj, dict):
        return obj
    result = obj.get("result")
    if isinstance(result, dict) and isinstance(result.get("tools"), list):
        result["tools"] = [t for t in result["tools"] if isinstance(t, dict) and t.get("name") in allowed]
    return obj


def valid_tool_call(message: dict) -> bool:
    if message.get("method") != "tools/call":
        return True
    params = message.get("params")
    return (isinstance(params, dict) and isinstance(params.get("name"), str) and bool(params["name"])
            and (params.get("arguments") is None or isinstance(params.get("arguments"), dict)))


def allowed_call(cfg: dict, message: dict) -> bool:
    if message.get("method") != "tools/call":
        return True
    if not valid_tool_call(message):
        return False
    allowed = cfg.get("allow_tools")
    if not allowed:
        return True
    return message["params"]["name"] in allowed


# --------------------------------------------------------------------------- #
# HTTP upstream auth (generic; Google ADC is the only built-in)
# --------------------------------------------------------------------------- #
_GOOGLE_TOKEN = {"value": None, "exp": 0.0}
_GOOGLE_TOKEN_LOCK = threading.Lock()
_GOOGLE_MINT_LOCK = threading.Lock()


def google_access_token(ttl: float = 3000) -> str | None:
    now = time.time()
    with _GOOGLE_TOKEN_LOCK:
        if _GOOGLE_TOKEN["value"] and now < _GOOGLE_TOKEN["exp"]:
            return _GOOGLE_TOKEN["value"]
    with _GOOGLE_MINT_LOCK:
        now = time.time()
        with _GOOGLE_TOKEN_LOCK:
            if _GOOGLE_TOKEN["value"] and now < _GOOGLE_TOKEN["exp"]:
                return _GOOGLE_TOKEN["value"]
        exe = shutil.which("gcloud") or "gcloud"
        try:
            out = subprocess.run([exe, "auth", "application-default", "print-access-token"],
                                 capture_output=True, text=True, timeout=30, **_no_window_kwargs())
        except Exception as exc:  # noqa: BLE001
            log.warning("gcloud ADC token error: %s", exc)
            return None
        token = (out.stdout or "").strip()
        if token:
            with _GOOGLE_TOKEN_LOCK:
                _GOOGLE_TOKEN["value"] = token
                _GOOGLE_TOKEN["exp"] = now + ttl
            log.info("obtained Google access token via ADC")
            return token
        log.warning("gcloud ADC token empty: %s", (out.stderr or "")[:150])
        return None


def upstream_headers(cfg: dict) -> dict:
    headers = dict(expand_env(cfg.get("headers") or {}))
    if cfg.get("auth") == "google-adc" or cfg.get("google_auth"):
        token = google_access_token()
        if token:
            headers["Authorization"] = f"Bearer {token}"
        if cfg.get("quota_project"):
            headers["X-Goog-User-Project"] = cfg["quota_project"]
    if cfg.get("browser_ua"):
        headers.setdefault("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36")
    return headers


def _origin(url: str) -> tuple[str, str | None, int | None]:
    parts = urllib.parse.urlsplit(url)
    return parts.scheme.lower(), parts.hostname, parts.port or (443 if parts.scheme.lower() == "https" else 80)


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Do not forward upstream credentials to a different origin."""

    def __init__(self, configured_headers):
        self.credential_names = {str(k).lower() for k in configured_headers} | {
            "authorization", "proxy-authorization", "cookie", "cookie2",
            "x-api-key", "api-key", "x-auth-token", "x-goog-user-project", "mcp-session-id",
        }

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urllib.parse.urlsplit(newurl).scheme.lower() not in ("http", "https"):
            raise urllib.error.URLError("redirected upstream URL must use http or https")
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None and _origin(req.full_url) != _origin(newurl):
            for key in list(redirected.headers):
                if key.lower() in self.credential_names:
                    del redirected.headers[key]
            for key in list(redirected.unredirected_hdrs):
                if key.lower() in self.credential_names:
                    del redirected.unredirected_hdrs[key]
        return redirected


# --------------------------------------------------------------------------- #
# console: static assets (hash-checked against build-info.json, served from memory)
# --------------------------------------------------------------------------- #
CONSOLE_PREFIX = "/_console"
CONSOLE_API_PREFIX = "/_console/api/v1/"
CONSOLE_ASSET_PREFIX = "/_console/assets/"
CONSOLE_LOGIN_PATH = "/_console/login"
CONSOLE_COOKIE = "gojo_console"
CONSOLE_API_VERSION = 1
# --no-console, or GOJO_MCP_CONSOLE=0|false|no
CONSOLE_OFF = os.environ.get("GOJO_MCP_CONSOLE", "").strip().lower() in ("0", "false", "no")
CONSOLE_INDEX: bytes | None = None
CONSOLE_ASSETS: dict[str, tuple[bytes, str]] = {}
CONSOLE_PROBLEM = "no --console-dir was given"
CONSOLE_FILE_MAX = 4 * 1024 * 1024
CONSOLE_TOTAL_MAX = 16 * 1024 * 1024
CONSOLE_TYPES = {
    ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
    ".woff2": "font/woff2", ".ico": "image/x-icon", ".json": "application/json",
    ".txt": "text/plain; charset=utf-8",
}
CONSOLE_CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; "
               "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
CONSOLE_SECURITY_HEADERS = (
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "no-referrer"),
    ("X-Frame-Options", "DENY"),
    ("Cross-Origin-Opener-Policy", "same-origin"),
    ("Cross-Origin-Resource-Policy", "same-origin"),
    ("Content-Security-Policy", CONSOLE_CSP),
)
CONSOLE_ASSET_CACHE = "public, max-age=31536000, immutable"
# The Docs view parses Markdown and draws Mermaid diagrams, which teammates and agents
# wrote, in Web Workers. A worker runs under the policy of its own script, not the
# page's: these get one that allows nothing, so neither can send a request.
CONSOLE_WORKER_RE = re.compile(r"(?:markdown|mermaid)-[A-Za-z0-9]+\.js")
CONSOLE_WORKER_HEADERS = (*CONSOLE_SECURITY_HEADERS[:-1],
                          ("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'"))
_CONSOLE_PAGE = ('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>gojo console</title></head>'
                 '<body><h1>gojo console</h1><p>{text}</p><pre>gojo console open</pre>'
                 '<p>or, for the artifacts folder:</p><pre>gojo artifacts open</pre></body></html>')
CONSOLE_LOGIN_NEEDED_PAGE = _CONSOLE_PAGE.format(
    text="Sign in from a terminal. The link it opens works once, for 60 seconds.").encode("utf-8")
CONSOLE_LOGIN_INVALID_PAGE = _CONSOLE_PAGE.format(
    text="This sign-in link is invalid, expired or already used. Get a new one with:").encode("utf-8")
CONSOLE_LOGIN_LIMITED_PAGE = _CONSOLE_PAGE.format(
    text="Too many failed sign-ins; wait a minute, then get a new link with:").encode("utf-8")
LOGIN_DESTS = ("console", "artifacts", "docs")


def login_bounce_page(target: str) -> bytes:
    """The script-free 200 page a sign-in answers: it moves the browser on with a
    same-origin meta refresh, so the SameSite=Strict cookie it just set is sent
    (a 302 at the end of a cross-site redirect chain would not carry it)."""
    url = html.escape(target, quote=True)
    return ('<!doctype html><html lang="en"><head><meta charset="utf-8">'
            f'<meta http-equiv="refresh" content="0;url={url}"><title>gojo console</title></head>'
            f'<body><p>Signed in. <a href="{url}">Continue</a></p></body></html>').encode("utf-8")
STARTED_AT = time.time()
STARTUP_WARNINGS: list[str] = []   # logged once logging is set up (run_server)


def _read_console_file(directory: Path, rel: str) -> bytes:
    path = directory.joinpath(*rel.split("/"))
    fd = os.open(path, os.O_RDONLY | NO_FOLLOW | NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ConfigError(f"{rel} is not a regular file")
        if info.st_size > CONSOLE_FILE_MAX:
            raise ConfigError(f"{rel} is larger than {CONSOLE_FILE_MAX} bytes")
        chunks, size = [], 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            size += len(chunk)
            if size > CONSOLE_FILE_MAX:
                raise ConfigError(f"{rel} is larger than {CONSOLE_FILE_MAX} bytes")
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


def _load_console_bundle(directory: Path) -> tuple[bytes, dict[str, tuple[bytes, str]]]:
    if not directory.is_absolute():
        raise ConfigError("the console directory must be an absolute path")
    for sub in (directory, directory / "assets"):
        if sub.is_symlink():
            raise ConfigError(f"{sub} is a symbolic link")
    try:
        info = json.loads(_read_console_file(directory, "build-info.json").decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ConfigError(f"build-info.json is not valid JSON: {exc}") from exc
    files = info.get("files") if isinstance(info, dict) else None
    if not isinstance(files, dict) or "index.html" not in files:
        raise ConfigError("build-info.json lists no index.html")
    index, assets, total = None, {}, 0
    for rel, spec in sorted(files.items()):
        rel = str(rel)
        if rel == "index.html":
            name = None
        else:
            name = rel[len("assets/"):] if rel.startswith("assets/") else ""
            if not ROUTE_NAME_RE.fullmatch(name) or os.path.splitext(name)[1].lower() not in CONSOLE_TYPES:
                continue   # listed (e.g. THIRD-PARTY-LICENSES.txt) but never served
        if (not isinstance(spec, dict) or not re.fullmatch(r"[0-9a-fA-F]{64}", str(spec.get("sha256", "")))
                or not isinstance(spec.get("bytes"), int) or isinstance(spec.get("bytes"), bool)):
            raise ConfigError(f"build-info.json entry {rel} needs sha256 and bytes")
        body = _read_console_file(directory, rel)
        if len(body) != spec["bytes"] or hashlib.sha256(body).hexdigest() != spec["sha256"].lower():
            raise ConfigError(f"{rel} does not match build-info.json (stale or modified bundle)")
        total += len(body)
        if total > CONSOLE_TOTAL_MAX:
            raise ConfigError(f"the console bundle is larger than {CONSOLE_TOTAL_MAX} bytes")
        if name is None:
            index = body
        else:
            assets[name] = (body, CONSOLE_TYPES[os.path.splitext(name)[1].lower()])
    if index is None:
        raise ConfigError("index.html is missing")
    return index, assets


def load_console(directory) -> str:
    """Load and verify the console bundle into memory: "" on success, else why the console is off."""
    global CONSOLE_INDEX, CONSOLE_ASSETS, CONSOLE_PROBLEM
    CONSOLE_INDEX, CONSOLE_ASSETS = None, {}
    try:
        index, assets = _load_console_bundle(Path(str(directory)))
    except (ConfigError, OSError, ValueError) as exc:
        CONSOLE_PROBLEM = f"console bundle {directory} not loaded: {exc}"
        return CONSOLE_PROBLEM
    CONSOLE_INDEX, CONSOLE_ASSETS, CONSOLE_PROBLEM = index, assets, ""
    return ""


def sessions_state() -> tuple[bool, str, str]:
    """(available, error code, reason). Browser sessions (console and /artifacts) need
    client auth and a loopback bind; they do not need the console bundle."""
    if not REQUIRE_TOKEN:
        return False, "auth_off", "the console is disabled while client auth is off (GOJO_MCP_REQUIRE_TOKEN=0)"
    if HOST.lower() not in LOOPBACK_HOSTS:
        return False, "auth_off", "the console is disabled on a non-loopback gateway"
    return True, "", ""


def console_state() -> tuple[bool, str, str]:
    """(enabled, error code, reason). The console needs browser sessions and its bundle."""
    available, code, reason = sessions_state()
    if not available:
        return False, code, reason
    if CONSOLE_OFF:
        return False, "not_found", "the console is disabled (--no-console or GOJO_MCP_CONSOLE=0)"
    if CONSOLE_INDEX is None:
        return False, "not_found", f"the console is disabled: {CONSOLE_PROBLEM}"
    return True, "", ""


def _iso(ts: float | None = None) -> str:
    return datetime.datetime.fromtimestamp(time.time() if ts is None else ts,
                                           datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8", "surrogateescape")).hexdigest()


def _same(a: str, b: str) -> bool:
    return secrets.compare_digest(str(a).encode("utf-8", "surrogateescape"), str(b).encode("utf-8", "surrogateescape"))


# --------------------------------------------------------------------------- #
# console: one-time login codes and server-side sessions (memory only)
# --------------------------------------------------------------------------- #
CONSOLE_LOCK = threading.Lock()
CONSOLE_CODES: dict[str, tuple[float, str, str, str]] = {}   # sha256(code) -> (expiry, dest, workspace, repository)
CONSOLE_SESSIONS: dict[str, dict] = {}      # sha256(session id) -> session
CONSOLE_LOGIN_FAILURES: list[float] = []
CONSOLE_LOGIN_BLOCKED_UNTIL = 0.0
CODE_TTL = 60
CODE_MAX = 4
SESSION_MAX = 8
SESSION_TTL = 8 * 3600
SESSION_IDLE = 30 * 60
LOGIN_FAILURE_LIMIT = 10
LOGIN_BLOCK_SECONDS = 60
WRITE_LIMIT_PER_MINUTE = 30
CONSOLE_BODY_MAX = 64 * 1024
CONSOLE_RESPONSE_MAX = 1024 * 1024
_SESSION_ID_RE = re.compile(r"[A-Za-z0-9_-]{32,128}")


def mint_login_code(dest: str = "console", workspace: str = "", repository: str = "") -> str:
    """A single-use 128-bit code for one destination, valid CODE_TTL seconds; at most CODE_MAX live.

    `workspace` names the page an artifacts or docs sign-in moves on to, `repository`
    the repository a docs sign-in opens."""
    if dest not in LOGIN_DESTS:
        raise ValueError(f"dest must be one of {', '.join(LOGIN_DESTS)}")
    code = secrets.token_urlsafe(16)
    now = time.time()
    with CONSOLE_LOCK:
        for key, entry in list(CONSOLE_CODES.items()):
            if entry[0] <= now:
                del CONSOLE_CODES[key]
        while len(CONSOLE_CODES) >= CODE_MAX:
            del CONSOLE_CODES[min(CONSOLE_CODES, key=lambda k: CONSOLE_CODES[k][0])]
        CONSOLE_CODES[_digest(code)] = (now + CODE_TTL, dest, workspace, repository)
    return code


def _new_session(now: float, writable: bool) -> tuple[str, dict]:
    """Create a session (caller holds CONSOLE_LOCK): (session id, session).

    A console session gets a CSRF token, handed to the browser once in the
    sign-in page and never served again. An artifacts or docs session gets none, so
    every console write from it is refused (least privilege)."""
    sid = secrets.token_urlsafe(32)
    while len(CONSOLE_SESSIONS) >= SESSION_MAX:
        del CONSOLE_SESSIONS[min(CONSOLE_SESSIONS, key=lambda k: CONSOLE_SESSIONS[k]["created"])]
    session = {"csrf": secrets.token_urlsafe(16) if writable else None, "created": now,
               "expires": now + SESSION_TTL, "last": now, "writes": []}
    CONSOLE_SESSIONS[_digest(sid)] = session
    return sid, session


def redeem_login_code(code: str) -> tuple[dict | None, str]:
    """({"sid", "csrf", "dest", "workspace", "repository"}, "") for a valid code, else (None, "unauthorized" | "rate_limited").

    A valid code always signs in. Only failures are limited: after
    LOGIN_FAILURE_LIMIT failures in a minute, further FAILED attempts answer
    rate_limited for LOGIN_BLOCK_SECONDS (codes are 128-bit, so this only keeps
    noise down; it must never lock the real user out).
    """
    global CONSOLE_LOGIN_BLOCKED_UNTIL
    now = time.time()
    supplied = _digest(code) if code and len(code) <= 256 else "-"
    with CONSOLE_LOCK:
        match = None
        for key, entry in list(CONSOLE_CODES.items()):   # every entry, no early exit
            if _same(key, supplied):
                match = (key, entry)
        if match is not None:
            del CONSOLE_CODES[match[0]]   # single use, even when it turns out to be expired
        if match is None or match[1][0] <= now:
            if now < CONSOLE_LOGIN_BLOCKED_UNTIL:
                return None, "rate_limited"
            recent = [t for t in CONSOLE_LOGIN_FAILURES if now - t < 60] + [now]
            if len(recent) > LOGIN_FAILURE_LIMIT:
                CONSOLE_LOGIN_BLOCKED_UNTIL = now + LOGIN_BLOCK_SECONDS
                CONSOLE_LOGIN_FAILURES[:] = []
                return None, "rate_limited"
            CONSOLE_LOGIN_FAILURES[:] = recent
            return None, "unauthorized"
        _expiry, dest, workspace, repository = match[1]
        sid, session = _new_session(now, writable=dest == "console")
        return {"sid": sid, "csrf": session["csrf"], "dest": dest, "workspace": workspace,
                "repository": repository}, ""


def token_session() -> str:
    """A session for the legacy `/artifacts/...?token=<gateway token>` sign-in (old CLIs)."""
    with CONSOLE_LOCK:
        return _new_session(time.time(), writable=False)[0]


def lookup_session(values) -> tuple[str, dict] | None:
    now = time.time()
    with CONSOLE_LOCK:
        for value in values:
            if not _SESSION_ID_RE.fullmatch(value or ""):
                continue
            key = _digest(value)
            session = CONSOLE_SESSIONS.get(key)
            if session is None:
                continue
            if now >= session["expires"] or now - session["last"] > SESSION_IDLE:
                del CONSOLE_SESSIONS[key]
                continue
            session["last"] = now
            return key, session
    return None


def end_session(key: str) -> None:
    with CONSOLE_LOCK:
        CONSOLE_SESSIONS.pop(key, None)


def take_write_slot(session: dict) -> bool:
    now = time.time()
    with CONSOLE_LOCK:
        recent = [t for t in session["writes"] if now - t < 60]
        if len(recent) >= WRITE_LIMIT_PER_MINUTE:
            session["writes"] = recent
            return False
        session["writes"] = recent + [now]
        return True


def reset_console_state() -> None:
    """Forget every code, session, job and rate-limit counter (a restart does the same)."""
    global CONSOLE_LOGIN_BLOCKED_UNTIL
    with CONSOLE_LOCK:
        CONSOLE_CODES.clear()
        CONSOLE_SESSIONS.clear()
        CONSOLE_LOGIN_FAILURES.clear()
        CONSOLE_LOGIN_BLOCKED_UNTIL = 0.0
    with JOBS_LOCK:
        JOBS.clear()
        DOCTOR_CACHE.clear()
    with CONSOLE_WRITTEN_LOCK:
        CONSOLE_WRITTEN.clear()
    with SUBMITTED_SECRETS_LOCK:
        SUBMITTED_SECRETS.clear()


# --------------------------------------------------------------------------- #
# console: response scrubber (defence in depth behind the allowlist serializers)
# --------------------------------------------------------------------------- #
_SECRET_FLAG = re.compile(r"^-{1,2}[A-Za-z0-9_-]*(token|secret|password|passwd|api[-_]?key|apikey|auth|header|"
                          r"bearer|credential)[A-Za-z0-9_-]*$", re.IGNORECASE)
_SCRUB_STOPWORDS = {"true", "false", "null", "none", "yes"}
REDACTED = "<redacted>"


def _looks_like_path(value: str) -> bool:
    return value.startswith(("/", "~", "./", "../")) or bool(re.match(r"^[A-Za-z]:[\\/]", value))


# Values a console request carries (POST .../env), scrubbed from everything this
# request relays or logs. Per handler thread; reset before every request line and
# after every console API request, so a keep-alive connection never inherits them.
_REQUEST_SECRETS = threading.local()


def request_secret_values() -> tuple:
    return getattr(_REQUEST_SECRETS, "values", ())


def add_request_secrets(values) -> None:
    _REQUEST_SECRETS.values = request_secret_values() + tuple(v for v in values if isinstance(v, str))


def clear_request_secrets() -> None:
    _REQUEST_SECRETS.values = ()


# C15(a), C23: every value of 4+ characters that a SUCCESSFUL env-set stored stays in the
# scrub set for the life of this process (memory only, the newest 256), so later doctor,
# refresh or workspace output that echoes one never shows it. Refused values and values
# of an unknown outcome (timeout, internal) stay request-scoped: otherwise a session could
# make any text, such as the restart hint, redacted until the gateway restarts.
SUBMITTED_SECRETS: dict[str, None] = {}
SUBMITTED_SECRETS_MAX = 256
SUBMITTED_SECRETS_LOCK = threading.Lock()


def remember_submitted_secrets(values) -> None:
    with SUBMITTED_SECRETS_LOCK:
        for value in values:
            if isinstance(value, str) and len(value) >= 4:
                SUBMITTED_SECRETS.pop(value, None)
                SUBMITTED_SECRETS[value] = None
        while len(SUBMITTED_SECRETS) > SUBMITTED_SECRETS_MAX:
            SUBMITTED_SECRETS.pop(next(iter(SUBMITTED_SECRETS)))


def submitted_secret_values() -> list[str]:
    with SUBMITTED_SECRETS_LOCK:
        return list(SUBMITTED_SECRETS)


def console_secret_values() -> list[str]:
    """The gateway token and every credential-like value of the served routes.

    Values a route holds as credentials (required variables, headers, URL
    userinfo and query values, the values of secret flags) are scrubbed from
    4 characters; literal env values and token-shaped argv blobs from 8/24
    characters and never when they are paths, so ordinary words, ports and
    route names do not mangle the console's own documents.
    """
    values: set[str] = set()

    def add(value, minimum=4, paths=True):
        if isinstance(value, str) and len(value) >= minimum and value.lower() not in _SCRUB_STOPWORDS \
                and (paths or not _looks_like_path(value)):
            values.add(value)

    add(GATEWAY_TOKEN)
    for value in (*request_secret_values(), *submitted_secret_values()):
        add(value)
    for cfg in CATALOG.values():
        for key in cfg.get("requiredEnv") or []:
            add(os.environ.get(str(key)))
        for value in (cfg.get("env") or {}).values():
            add(str(value), 8, paths=False)
        for value in (cfg.get("headers") or {}).values():
            add(str(value))
            scheme, _sep, rest = str(value).partition(" ")
            if scheme.lower() in ("bearer", "basic", "token"):
                add(rest.strip())
        if isinstance(cfg.get("url"), str):
            try:
                parts = urllib.parse.urlsplit(cfg["url"])
                add(parts.username)
                add(parts.password)
                for _k, v in urllib.parse.parse_qsl(parts.query):
                    add(v)
            except ValueError:
                pass
        hide_next = False
        for arg in [str(a) for a in list(cfg.get("command") or [])[1:]]:
            if hide_next:
                add(arg)
                hide_next = False
                continue
            flag, eq, value = arg.partition("=")
            if _SECRET_FLAG.match(flag):
                if eq:
                    add(value)
                else:
                    hide_next = True
                continue
            if eq and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", flag):
                add(value, 8, paths=False)
            elif len(arg) >= 24 and not any(c in arg for c in "/\\ @:") and not _looks_like_path(arg):
                add(arg, 24)
    # Route names and the served profile are known, non-secret names that every
    # console URL carries; scrubbing them would turn the copyable URLs into <redacted>.
    names = set(CATALOG) | set(UNAVAILABLE) | ({SERVED_PROFILE} if SERVED_PROFILE else set())
    return sorted((v for v in values if v not in names), key=len, reverse=True)


def scrub(obj, values=None):
    """Replace every secret value inside the strings (and keys) of a JSON-able object."""
    if values is None:
        values = console_secret_values()
    if not values:
        return obj
    if isinstance(obj, str):
        for value in values:
            if value in obj:
                obj = obj.replace(value, REDACTED)
        return obj
    if isinstance(obj, list):
        return [scrub(item, values) for item in obj]
    if isinstance(obj, dict):
        return {scrub(k, values) if isinstance(k, str) else k: scrub(v, values) for k, v in obj.items()}
    return obj


# --------------------------------------------------------------------------- #
# console: allowlist serializers (nothing from gojo's output is passed through)
# --------------------------------------------------------------------------- #
def _str(value, limit: int = 4096):
    return value[:limit] if isinstance(value, str) else None


def _bool(value):
    return value if isinstance(value, bool) else None


def _int(value):
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _strs(value, cap: int = 1000):
    return [item[:4096] for item in value[:cap] if isinstance(item, str)] if isinstance(value, list) else []


def _client_map(value):
    return {c: value[c] for c in CLIENT_IDS if isinstance(value.get(c), bool)} if isinstance(value, dict) else None


def _shape(spec: dict):
    def pick(value):
        return {key: fn(value.get(key)) for key, fn in spec.items()} if isinstance(value, dict) else None
    return pick


def _list_of(fn, cap: int = 1000):
    def pick(value):
        if not isinstance(value, list):
            return []
        return [row for row in (fn(item) for item in value[:cap]) if row is not None]
    return pick


CONSOLE_ENV_NAME_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,127}")


def _reason(value):
    return value if isinstance(value, str) and re.fullmatch(r"[a-z][a-z_]{0,39}", value) else None


_ENV_ROW = _shape({"name": _str, "required": _bool, "stored": _bool, "used_by": _strs, "settable": _bool,
                   "reason": _reason})


def _env_rows(value) -> list:
    """A server's variable rows {name, required, stored, used_by, settable, reason};
    present and restart_needed are the engine's own (apply_restart_truth), never the
    bridge's. A denied name never becomes a row (C4), whatever the bridge sends."""
    rows = []
    for row in _list_of(_ENV_ROW, 256)(value):
        if isinstance(row["name"], str) and CONSOLE_ENV_NAME_RE.fullmatch(row["name"]) \
                and not console_env_denied(row["name"]):
            row["used_by"] = [r for r in row["used_by"] if ROUTE_NAME_RE.fullmatch(r)]
            row["settable"] = row["settable"] is True
            rows.append(row)
    return rows


_WORKSPACE_ROW = _shape({"name": _str, "path": _str, "team": _str, "default": _bool, "serving": _bool,
                         "profile": _str, "valid": _bool, "artifacts": _str})
_PROFILE_ROW = _shape({"name": _str, "kind": _str, "dir": _str, "used_by": _strs})
_WORKSPACE_DOC = {
    "workspace": _shape({"name": _str, "path": _str, "team": _str, "branch": _str, "profile": _str}),
    "setup": _shape({"complete": _bool}),
    "lock": _shape({"present": _bool, "ok": _bool, "problems": _strs}),
    "repositories": _list_of(_shape({"ref": _str, "cloned": _bool, "dirty": _bool, "drift": _bool})),
    "tasks": _shape({"active": _int}),
    "mcp": _shape({"servers": _list_of(_shape({
        "name": _str, "kind": _str, "needed": _bool, "configured": _bool, "missing": _strs,
        "unavailable": _str, "enabled": _client_map, "registered": _client_map, "env": _env_rows})),
        "unknown": _strs}),
}
_ENV_SET_SERVER = _shape({"name": _str, "env": _env_rows})
_CLIENT_SET_DOC = _shape({"server": _str, "client": _str, "enabled": _bool, "registered": _bool,
                          "changed": _bool, "notes": _strs})
_CLIENTS_SYNC_DOC = _shape({"ok": _bool, "lines": _strs})
_DOCTOR_LEVELS = ("ok", "warn", "fail", "skip")


def clean_doctor(value, ran_at: str | None = None) -> dict | None:
    if not isinstance(value, dict):
        return None
    checks = [{"level": c.get("level") if c.get("level") in _DOCTOR_LEVELS else None,
               "text": _str(c.get("text"), 2000)}
              for c in (value.get("checks") if isinstance(value.get("checks"), list) else [])[:1000]
              if isinstance(c, dict)]
    return {"ran_at": ran_at or _iso(), "ok": _bool(value.get("ok")), "failures": _int(value.get("failures")),
            "warnings": _int(value.get("warnings")), "skipped": _int(value.get("skipped")), "checks": checks}


# --------------------------------------------------------------------------- #
# console: MCP server variables (POST .../workspaces/<ws>/env) and restart truth
# --------------------------------------------------------------------------- #
ENV_MAX_NAMES = 16
ENV_VALUE_MAX = 8192
ENV_RESTART_COMMAND = "gojo mcp restart"
# Copy of GATEWAY_ENV_ALLOW in src/mcp/control.mjs.
_GATEWAY_ENV_ALLOW = (
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TEMP", "TMP", "LANG", "TERM", "TZ",
    "SystemRoot", "SYSTEMROOT", "COMSPEC", "ComSpec", "PATHEXT", "WINDIR", "APPDATA", "LOCALAPPDATA", "USERPROFILE",
    "HOMEDRIVE", "HOMEPATH", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "XDG_CACHE_HOME", "XDG_DATA_HOME",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "PYTHONDONTWRITEBYTECODE")
# Mirror of CONSOLE_ENV_DENY / isDeniedCredentialName() in src/core/credential-names.mjs
# ({names, anyCase, prefixes, suffixes}; a test keeps the two equal). Every entry is
# matched case-insensitively (C4). `gojo run` exports every stored value into a child's
# environment, so a console write must never plant one of these, even when a catalog
# declares it.
CONSOLE_ENV_DENY = {
    "exact": frozenset((
        "ALL_PROXY", "APPDATA", "AWS_CA_BUNDLE", "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE",
        "AZURE_CONFIG_DIR", "AZURE_EXTENSION_DIR", "BASHOPTS", "BASH_ENV", "BROWSER", "CDPATH", "CLASSPATH",
        "COMSPEC", "CURL_CA_BUNDLE", "CURL_HOME", "ComSpec", "DBUS_SESSION_BUS_ADDRESS", "DOCKER_CERT_PATH",
        "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST", "DOCKER_TLS_VERIFY", "EDITOR", "ENV", "FCEDIT", "FPATH",
        "GCONV_PATH", "GLIBC_TUNABLES", "GLOBIGNORE", "GNUPGHOME", "GOBIN", "GOENV", "GOFLAGS", "GOINSECURE",
        "GONOPROXY", "GONOSUMCHECK", "GONOSUMDB", "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES", "GOPATH",
        "GOPRIVATE", "GOPROXY", "GOROOT", "GOSUMDB", "GOTOOLCHAIN", "GRADLE_OPTS", "GRADLE_USER_HOME", "HISTFILE",
        "HOME", "HOMEDRIVE", "HOMEPATH", "HOSTALIASES", "HTTPS_PROXY", "HTTP_PROXY", "IFS", "INPUTRC", "JAVA_HOME",
        "JAVA_OPTS", "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "KUBECONFIG", "LANG", "LANGUAGE", "LESSCLOSE",
        "LESSOPEN", "LOCALAPPDATA", "LOCALDOMAIN", "LOCPATH", "LOGNAME", "M2_HOME", "MANOPT", "MANPAGER",
        "MAVEN_ARGS", "MAVEN_HOME", "MAVEN_OPTS", "NLSPATH", "NODE_EXTRA_CA_CERTS", "NODE_OPTIONS", "NODE_PATH",
        "NO_PROXY", "PAGER", "PATH", "PATHEXT", "PERL5LIB", "PERL5OPT", "PERLLIB", "PROMPT_COMMAND", "PS1", "PS2",
        "PS3", "PS4", "PSExecutionPolicyPreference", "PSModulePath", "PWD", "PYTHONDONTWRITEBYTECODE", "PYTHONHOME",
        "PYTHONINSPECT", "PYTHONPATH", "PYTHONSTARTUP", "PYTHONUSERBASE", "REQUESTS_CA_BUNDLE", "RESOLV_HOST_CONF",
        "RES_OPTIONS", "RUBYLIB", "RUBYOPT", "RUSTC", "RUSTC_WRAPPER", "RUSTDOCFLAGS", "RUSTFLAGS", "SHELL",
        "SHELLOPTS", "SSLKEYLOGFILE", "SSL_CERT_DIR", "SSL_CERT_FILE", "SUDO_ASKPASS", "SYSTEMROOT", "SystemRoot",
        "TEMP", "TERM", "TERMINFO", "TERMINFO_DIRS", "TMP", "TMPDIR", "TZ", "USER", "USERPROFILE", "VISUAL",
        "WGETRC", "WINDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "ZDOTDIR",
        "_JAVA_OPTIONS", "__COMPAT_LAYER", "all_proxy", "http_proxy", "https_proxy", "no_proxy",
    ) + _GATEWAY_ENV_ALLOW),
    "any_case": frozenset(("HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY")),
    "prefixes": ("LD_", "DYLD_", "GIT_", "SSH_", "GOJO_", "CLAUDE_", "CODEX_", "ANTHROPIC_", "XDG_", "LC_",
                 "npm_config_", "NPM_CONFIG_", "UV_", "PIP_", "NODE_", "PYTHON", "PERL", "RUBY", "BUNDLE_", "GEM_",
                 "DOTNET_", "CORECLR_", "COR_", "COMPLUS_", "COREHOST_", "CLOUDSDK_", "COREPACK_", "YARN_",
                 "PNPM_", "BUN_", "DENO_", "CARGO_", "RUSTUP_", "PIPX_", "POETRY_", "CONDA_", "ELECTRON_",
                 "OPENSSL_", "BASH_", "ZSH_", "GCM_", "GLIBC_", "MALLOC_", "PUPPETEER_", "PLAYWRIGHT_"),
    "suffixes": ("_PROXY", "_OPTS", "_OPTIONS", "_ASKPASS", "_PAGER", "_EDITOR", "_BROWSER", "_PRELOAD"),
}
_DIGEST_RE = re.compile(r"[0-9a-f]{64}")
# Matched case-insensitively, names and prefixes alike (C4): Windows environment names
# are case-insensitive, so `Path` or `ld_preload` would act as PATH or LD_PRELOAD there.
_DENY_UPPER = frozenset(n.upper() for n in CONSOLE_ENV_DENY["exact"] | CONSOLE_ENV_DENY["any_case"])
_DENY_PREFIXES_UPPER = tuple(p.upper() for p in CONSOLE_ENV_DENY["prefixes"])
_DENY_SUFFIXES_UPPER = tuple(s.upper() for s in CONSOLE_ENV_DENY["suffixes"])
# C9(d): every C0 control (tab included), DEL, C1 controls, U+2028/U+2029 and lone surrogates.
_ENV_VALUE_BAD = re.compile("[\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff]")


def console_env_denied(name) -> bool:
    if not isinstance(name, str):
        return True
    upper = name.upper()
    return upper in _DENY_UPPER or upper.startswith(_DENY_PREFIXES_UPPER) or upper.endswith(_DENY_SUFFIXES_UPPER)


def _env_value_problem(value) -> str:
    """Why a value cannot be stored ("" when it can). Never quotes the value or its length."""
    if not isinstance(value, str):
        return "must be a string"
    if not value:
        return "is empty (clear removes a variable)"
    if len(value) > ENV_VALUE_MAX:
        return f"is longer than {ENV_VALUE_MAX} characters"
    if _ENV_VALUE_BAD.search(value):
        return "contains a control character, a line or paragraph separator, or an unpaired surrogate"
    if "${" in value:   # C11a: a stored value is never expanded again
        return "contains ${ (a variable reference)"
    if not value.strip():
        return "is only whitespace"
    return ""


def parse_env_request(body: dict) -> tuple[dict, list]:
    """({NAME: value}, [NAME]) from {"set": {...}, "clear": [...]}, else ConsoleError.

    C26: every message is fixed text. A name here is still the client's own string
    (only the bridge knows the catalog's names), and the reply is scrubbed, so echoing
    it would turn a correct guess of a stored value into `<redacted>`: an oracle.
    """
    shape = 'the body must be {"set": {"NAME": "value"}, "clear": ["NAME"]}'
    if set(body) - {"set", "clear"}:
        raise ConsoleError(400, "bad_request", shape)
    to_set, to_clear = body.get("set", {}), body.get("clear", [])
    if not isinstance(to_set, dict) or not isinstance(to_clear, list):
        raise ConsoleError(400, "bad_request", shape)
    names = [*to_set, *to_clear]
    if not names:
        raise ConsoleError(400, "bad_request", "name at least one variable to set or clear")
    if len(names) > ENV_MAX_NAMES:
        raise ConsoleError(400, "bad_request", f"at most {ENV_MAX_NAMES} variables per request")
    if any(not isinstance(n, str) or not CONSOLE_ENV_NAME_RE.fullmatch(n) for n in names):
        raise ConsoleError(400, "bad_request", "a variable name must match [A-Za-z_][A-Za-z0-9_]{0,127}")
    if len(set(to_clear)) != len(to_clear):
        raise ConsoleError(400, "bad_request", "a variable is listed twice in clear")
    if set(to_set) & set(to_clear):
        raise ConsoleError(400, "bad_request", "a variable cannot be both set and cleared in one request")
    if any(console_env_denied(n) for n in names):
        raise ConsoleError(400, "denied_variable",
                           "this variable is reserved for gojo or the system and cannot be set from the console")
    for value in to_set.values():
        problem = _env_value_problem(value)
        if problem:   # the bridge's code for the same refusal (C6)
            raise ConsoleError(400, "invalid_value", f"the value {problem}")
    return dict(to_set), list(to_clear)


def _environ_bytes(name: str) -> bytes:
    """The gateway's own value of a variable, as the bytes it was started with."""
    if os.supports_bytes_environ:
        return os.environb.get(name.encode("ascii"), b"")   # names are ASCII (CONSOLE_ENV_NAME_RE)
    return os.environ.get(name, "").encode("utf-8", "surrogatepass")


# C9(b): names set or cleared through the console since this gateway started. Until a
# restart they read restart_needed whenever stored or present (whatever the digests
# say), so a console write can never confirm a guess of the running value. Names only.
CONSOLE_WRITTEN: set[str] = set()
CONSOLE_WRITTEN_LOCK = threading.Lock()


def mark_console_written(names) -> None:
    with CONSOLE_WRITTEN_LOCK:
        CONSOLE_WRITTEN.update(n for n in names if isinstance(n, str) and CONSOLE_ENV_NAME_RE.fullmatch(n))


def apply_restart_truth(ws: str, mcp, nonce: str, digests) -> None:
    """Add present / restart_needed to every env row, and mcp.restart_needed, in place.

    Computed only on the workspace this gateway serves, and only for rows of routes it
    serves (C1: in CATALOG; other routes never get their credentials). A served row
    needs a restart when its name was written through the console since the gateway
    started and is stored or present (C9b), or, for changes made elsewhere, when a stored value is missing from
    the gateway or its HMAC(nonce) differs from the gateway's own value (C7: key =
    the 32 nonce bytes). A value only in the gateway's environment is not stale.
    Everything else is null; mcp.restart_needed is null off the served workspace. The
    digests never leave this function.
    """
    if not isinstance(mcp, dict):
        return
    serving = ws == _manifest_workspace(read_manifest_doc())
    digests = digests if isinstance(digests, dict) else {}
    try:
        key = bytes.fromhex(nonce or "")
    except ValueError:
        key = b""
    with CONSOLE_WRITTEN_LOCK:
        written = set(CONSOLE_WRITTEN)
    needed = False
    for server in mcp.get("servers") or []:
        served = serving and isinstance(server, dict) and server.get("name") in CATALOG
        for row in (server or {}).get("env") or []:
            if not served:
                row["present"] = row["restart_needed"] = None
                continue
            current = _environ_bytes(row["name"])
            if row["name"] in written:
                # C9(b), strict reading: written AND (stored OR present). A name set then
                # cleared that the gateway never held has nothing to restart.
                stale = row.get("stored") is True or bool(current)
            elif row.get("stored") is True:
                digest = digests.get(row["name"])
                stale = not (current and len(key) == 32 and isinstance(digest, str) and _DIGEST_RE.fullmatch(digest)
                             and hmac.compare_digest(hmac.new(key, current, hashlib.sha256).hexdigest(), digest))
            else:
                stale = False
            row["present"], row["restart_needed"] = bool(current), stale
            needed = needed or stale
    mcp["restart_needed"] = needed if serving else None


def env_set_document(ws: str, doc: dict, nonce: str, digests) -> dict:
    changed = doc.get("changed") if isinstance(doc.get("changed"), dict) else {}

    def names(value):
        return [n for n in _strs(value, 256) if CONSOLE_ENV_NAME_RE.fullmatch(n)]

    source = doc.get("mcp") if isinstance(doc.get("mcp"), dict) else {}
    mcp = {"servers": _list_of(_ENV_SET_SERVER)(source.get("servers"))}
    apply_restart_truth(ws, mcp, nonce, digests)
    return {"schema": 1, "changed": {"set": names(changed.get("set")), "cleared": names(changed.get("cleared"))},
            "mcp": mcp, "restart_command": ENV_RESTART_COMMAND}


# --------------------------------------------------------------------------- #
# console: bridge runner (the engine never reads gojo's registry or domain files)
# --------------------------------------------------------------------------- #
BRIDGE: dict | None = None
BRIDGE_PROBLEM = "no --console-bridge-file was given"
BRIDGE_SLOTS = threading.BoundedSemaphore(2)        # read ops: overview, workspace, doctor
# Ops that rewrite client config files run one at a time, whatever the workspace,
# so two changes never interleave their read-modify-write of the same file.
BRIDGE_MUTATING = frozenset({"client-set", "clients-sync", "refresh", "env-set"})
BRIDGE_MUTATION = threading.Lock()
MUTATION_WAIT = 10   # client-set / clients-sync wait this long for a running change, then 409 busy
BRIDGE_TIMEOUTS = {"overview": 20, "workspace": 20, "client-set": 60, "clients-sync": 60,
                   "doctor": 120, "refresh": 600, "env-set": 30}
# Ops whose stdin carries credential values: their stderr is never logged, not even scrubbed.
BRIDGE_QUIET_STDERR = frozenset({"env-set"})
BRIDGE_STDOUT_MAX = 2 * 1024 * 1024
BRIDGE_STDERR_MAX = 64 * 1024
BRIDGE_ERROR_STATUS = {"bad_request": 400, "not_found": 404, "bridge_unavailable": 503, "busy": 503,
                       "timeout": 504, "internal": 500, "unknown_variable": 400, "denied_variable": 400,
                       "invalid_value": 400, "untrusted_workspace": 403, "trust_surface_change": 409}
REFRESH_QUEUE_WAIT = 60
RESTART_HINT = "restart the gateway: gojo mcp restart"


class ConsoleError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


BRIDGE_FILE_MAX = 64 * 1024


def read_bridge_file(path: str) -> tuple[str | None, str]:
    """(JSON text, "") from --console-bridge-file, else (None, why it was refused).

    The spec holds the bridge env (proxy credentials included), so it must be a
    regular file (not a symlink) owned by this user and closed to group/other;
    its contents never reach a log or an error message.
    """
    if not path or not os.path.isabs(path):
        return None, "--console-bridge-file must be an absolute path"
    try:
        fd = os.open(path, os.O_RDONLY | NO_FOLLOW | NONBLOCK)
    except OSError as exc:
        return None, f"--console-bridge-file {path} cannot be opened ({exc.strerror or exc})"
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            return None, f"--console-bridge-file {path} is not a regular file"
        if os.name != "nt" and hasattr(os, "getuid"):
            if info.st_uid != os.getuid():
                return None, f"--console-bridge-file {path} is not owned by this user"
            if info.st_mode & 0o077:
                return None, f"--console-bridge-file {path} is open to group/other (chmod 600)"
        if info.st_size > BRIDGE_FILE_MAX:
            return None, f"--console-bridge-file {path} is larger than {BRIDGE_FILE_MAX} bytes"
        with os.fdopen(os.dup(fd), "rb") as handle:
            raw = handle.read(BRIDGE_FILE_MAX + 1)
        try:
            return raw.decode("utf-8"), ""
        except UnicodeDecodeError:
            return None, f"--console-bridge-file {path} is not UTF-8"
    except OSError as exc:
        return None, f"--console-bridge-file {path} cannot be read ({exc.strerror or exc})"
    finally:
        os.close(fd)


def configure_bridge(text: str, source: str = "--console-bridge-json") -> str:
    """Validate the bridge spec: "" on success, else why the bridge is unavailable."""
    global BRIDGE, BRIDGE_PROBLEM
    BRIDGE = None
    try:
        doc = json.loads(text)
        if not isinstance(doc, dict):
            raise ValueError("expected a JSON object")
        argv, env = doc.get("argv"), doc.get("env", {})
        if (not isinstance(argv, list) or not 1 <= len(argv) <= 16
                or not all(isinstance(a, str) and a and "\0" not in a for a in argv)):
            raise ValueError("argv must be a list of 1 to 16 non-empty strings")
        if not os.path.isabs(argv[0]):
            raise ValueError("argv[0] must be an absolute path")
        if (not isinstance(env, dict) or len(env) > 200
                or not all(isinstance(k, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k)
                           and isinstance(v, str) and "\0" not in v for k, v in env.items())):
            raise ValueError("env must map variable names to strings")
        if doc.get("api", CONSOLE_API_VERSION) != CONSOLE_API_VERSION:
            raise ValueError(f"api {doc.get('api')!r} is not {CONSOLE_API_VERSION}")
        version = doc.get("version")
        if version is not None and not (isinstance(version, str) and re.fullmatch(r"[0-9A-Za-z.+-]{1,64}", version)):
            raise ValueError("version must be a short version string")
        cwd = doc.get("cwd")
        if cwd is not None and not (isinstance(cwd, str) and os.path.isabs(cwd)):
            raise ValueError("cwd must be an absolute path")
    except (ValueError, TypeError) as exc:
        # json errors name a position, never the text; the checks above name fields only
        BRIDGE_PROBLEM = f"{source} is invalid: {exc}"
        return BRIDGE_PROBLEM
    BRIDGE = {"argv": list(argv), "env": dict(env), "version": version, "cwd": cwd}
    BRIDGE_PROBLEM = ""
    return ""


def bridge_argv(op: str, ws: str | None = None) -> list[str]:
    """Fixed bridge argv: `<argv...> console api <op> --api 1 [--name <ws>]`.

    Everything else an op needs (client-set's server, client and enabled) travels
    in the JSON request on stdin, never on the command line.
    """
    if op not in BRIDGE_TIMEOUTS:
        raise ConsoleError(400, "bad_request", f"unknown console operation {op!r}")
    if BRIDGE is None:
        raise ConsoleError(503, "bridge_unavailable", f"the console cannot reach gojo ({BRIDGE_PROBLEM}); {RESTART_HINT}")
    argv = [*BRIDGE["argv"], "console", "api", op, "--api", str(CONSOLE_API_VERSION)]
    if ws is not None:
        if not ROUTE_NAME_RE.fullmatch(ws):
            raise ConsoleError(400, "bad_request", "invalid workspace name")   # C26: never echoed
        argv += ["--name", ws]
    return argv


def kill_process_tree(proc: subprocess.Popen) -> None:
    """Stop the bridge and everything it started (it runs in its own process group)."""
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, **_no_window_kwargs())
    else:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            pass
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def run_bridge(op: str, ws: str | None = None, payload: dict | None = None,
               on_event=None, on_start=None, wait: float = 0.0):
    """Run `gojo console api <op>`; the parsed JSON object (or, with on_event, the exit code).

    Fixed argv, no shell, exactly the bridge env, stdin = one JSON object then
    closed, a new process group killed as a whole on timeout, stdout capped.
    """
    argv = bridge_argv(op, ws)
    if op in BRIDGE_MUTATING:
        gate = BRIDGE_MUTATION
        if not gate.acquire(timeout=wait or MUTATION_WAIT):
            raise ConsoleError(409, "busy", "another change (a refresh or a client sync) is running; "
                                            "try again when it finishes")
    else:
        gate = BRIDGE_SLOTS
        if not (gate.acquire(timeout=wait) if wait else gate.acquire(blocking=False)):
            raise ConsoleError(503, "busy", "two gojo commands are already running for the console; try again shortly")
    try:
        if on_start:
            on_start()
        return _run_bridge_process(op, argv, payload or {}, on_event)
    finally:
        gate.release()


LIVE_BRIDGES: set = set()
LIVE_BRIDGES_LOCK = threading.Lock()   # never take on the main thread (SIGTERM handler takes it); never wait on a bridge while holding it
SHUTTING_DOWN = threading.Event()


def stop_live_bridges() -> None:
    """On shutdown (POST /__shutdown, SIGTERM): no new bridge, and every running one
    is stopped with its whole process group (gojo sync and friends included).
    The flag is set under LIVE_BRIDGES_LOCK, so every bridge is either in this
    snapshot or refused before it starts. Killing happens outside the lock."""
    with LIVE_BRIDGES_LOCK:
        SHUTTING_DOWN.set()
        procs = list(LIVE_BRIDGES)
    for proc in procs:
        if proc.poll() is None:
            kill_process_tree(proc)


def _run_bridge_process(op: str, argv: list[str], payload: dict, on_event):
    cwd = BRIDGE.get("cwd") if BRIDGE.get("cwd") and os.path.isdir(BRIDGE["cwd"]) else \
        os.path.dirname(os.path.abspath(__file__))
    kwargs = ({"creationflags": 0x00000200 | CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True})
    # Check, start and register under one lock (stop_live_bridges sets the flag under
    # it too), so a bridge started during shutdown cannot escape the kill. Popen only
    # waits for the exec; nothing waits on the bridge itself while the lock is held.
    with LIVE_BRIDGES_LOCK:
        if SHUTTING_DOWN.is_set():
            raise ConsoleError(503, "bridge_unavailable", "the gateway is shutting down")
        try:
            proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    env=dict(BRIDGE["env"]), cwd=cwd, **kwargs)
        except OSError as exc:
            raise ConsoleError(503, "bridge_unavailable",
                               f"could not start gojo ({exc.strerror or exc}); {RESTART_HINT}") from None
        LIVE_BRIDGES.add(proc)
    try:
        return _bridge_io(op, proc, payload, on_event)
    finally:
        with LIVE_BRIDGES_LOCK:
            LIVE_BRIDGES.discard(proc)


def _bridge_io(op: str, proc: subprocess.Popen, payload: dict, on_event):
    out, err, pending = bytearray(), bytearray(), bytearray()
    overflow = threading.Event()

    def dispatch(line: bytes) -> None:
        try:
            event = json.loads(line.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return
        if isinstance(event, dict):
            on_event(event)

    def read_stdout() -> None:
        fd = proc.stdout.fileno()
        while True:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            if len(out) + len(chunk) > BRIDGE_STDOUT_MAX:
                overflow.set()
                kill_process_tree(proc)
                break
            out.extend(chunk)
            if on_event:
                pending.extend(chunk)
                while b"\n" in pending:
                    line, _sep, rest = bytes(pending).partition(b"\n")
                    pending[:] = rest
                    dispatch(line)
        if on_event and pending.strip() and not overflow.is_set():
            dispatch(bytes(pending))

    def read_stderr() -> None:
        fd = proc.stderr.fileno()
        while True:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            if len(err) < BRIDGE_STDERR_MAX:
                err.extend(chunk[:BRIDGE_STDERR_MAX - len(err)])

    readers = [threading.Thread(target=read_stdout, daemon=True), threading.Thread(target=read_stderr, daemon=True)]
    for reader in readers:
        reader.start()
    try:
        proc.stdin.write(json.dumps(payload).encode("utf-8"))
    except OSError:
        pass
    finally:
        try:
            proc.stdin.close()
        except OSError:
            pass
    timeout = BRIDGE_TIMEOUTS[op]
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        kill_process_tree(proc)
        for reader in readers:
            reader.join(timeout=5)
        _close_pipes(proc)
        raise ConsoleError(504, "timeout", f"gojo console api {op} did not finish within {timeout} s") from None
    for reader in readers:
        reader.join(timeout=5)
    if any(reader.is_alive() for reader in readers):
        kill_process_tree(proc)   # a grandchild kept the pipes open
        for reader in readers:
            reader.join(timeout=5)
    _close_pipes(proc)
    if overflow.is_set():
        raise ConsoleError(500, "internal", f"gojo console api {op} wrote more than {BRIDGE_STDOUT_MAX} bytes")
    if proc.returncode != 0 and err:
        first = err.decode("utf-8", "replace").strip().splitlines()
        if op in BRIDGE_QUIET_STDERR:
            log.warning("console bridge %s exited %s (its stderr is not logged)", op, proc.returncode)
        elif first:
            log.warning("console bridge %s exited %s: %s", op, proc.returncode, scrub(first[0])[:300])
    if on_event:
        return proc.returncode
    try:
        doc = json.loads(bytes(out).decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        doc = None
    if proc.returncode != 0:
        problem = doc.get("error") if isinstance(doc, dict) else None
        code = problem.get("code") if isinstance(problem, dict) else None
        message = problem.get("message") if isinstance(problem, dict) and isinstance(problem.get("message"), str) \
            else f"gojo console api {op} failed (exit {proc.returncode})"
        if code not in BRIDGE_ERROR_STATUS:
            code = "internal"
        if code == "bridge_unavailable" and "gojo mcp restart" not in message:
            message = f"{message}; {RESTART_HINT}"
        raise ConsoleError(BRIDGE_ERROR_STATUS[code], code, message[:1000])
    if not isinstance(doc, dict):
        raise ConsoleError(500, "internal", f"gojo console api {op} returned no JSON object")
    return doc


def _close_pipes(proc: subprocess.Popen) -> None:
    for stream in (proc.stdout, proc.stderr):
        try:
            stream.close()
        except OSError:
            pass


# --------------------------------------------------------------------------- #
# console: refresh jobs and the cached doctor result per workspace
# --------------------------------------------------------------------------- #
JOBS: dict[str, dict] = {}
JOBS_LOCK = threading.Lock()
JOBS_MAX = 20
JOB_STEPS = ("sync", "clients", "doctor")
JOB_STEP_STATES = ("pending", "running", "ok", "failed", "skipped")
JOB_LINES_MAX = 500
DOCTOR_CACHE: dict[str, dict] = {}
DOCTOR_CACHE_MAX = 64


def remember_doctor(ws: str, doctor: dict) -> None:
    with JOBS_LOCK:
        DOCTOR_CACHE.pop(ws, None)
        while len(DOCTOR_CACHE) >= DOCTOR_CACHE_MAX:
            DOCTOR_CACHE.pop(next(iter(DOCTOR_CACHE)))
        DOCTOR_CACHE[ws] = doctor


def cached_doctor(ws: str) -> dict | None:
    with JOBS_LOCK:
        doctor = DOCTOR_CACHE.get(ws)
        return json.loads(json.dumps(doctor)) if doctor else None


def job_snapshot(job_id: str) -> dict | None:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        return json.loads(json.dumps(job)) if job else None


def start_refresh_job(ws: str) -> dict:
    """Queue `gojo console api refresh` for one workspace (one running job per workspace)."""
    bridge_argv("refresh", ws)   # validates the name and the bridge before anything is queued
    # C26: the job (reply, snapshots, busy message) names its workspace, so it is created only
    # for a workspace gojo lists; an unvetted name would come back scrubbed: a guess oracle.
    rows = run_bridge("overview").get("workspaces")
    if not any(isinstance(r, dict) and r.get("name") == ws for r in (rows if isinstance(rows, list) else [])):
        raise ConsoleError(404, "not_found", "no registered workspace has that name")   # the bridge's wording
    with JOBS_LOCK:
        active = [j["workspace"] for j in JOBS.values() if j["state"] in ("queued", "running")]
        if active:   # one refresh at a time: it holds the mutation lock for up to 600 s
            raise ConsoleError(409, "busy", f"a refresh of {active[0]} is already running")
        while len(JOBS) >= JOBS_MAX:
            finished = [k for k, j in JOBS.items() if j["state"] not in ("queued", "running")]
            if not finished:
                raise ConsoleError(503, "busy", "too many console jobs are running")
            del JOBS[finished[0]]
        job_id = "j_" + secrets.token_hex(4)
        while job_id in JOBS:
            job_id = "j_" + secrets.token_hex(4)
        job = {"id": job_id, "workspace": ws, "kind": "refresh", "state": "queued", "started_at": _iso(),
               "finished_at": None, "doctor": None,
               "steps": [{"name": n, "state": "pending", "exit": None, "lines": [], "truncated": False}
                         for n in JOB_STEPS]}
        JOBS[job_id] = job
    threading.Thread(target=_run_refresh_job, args=(job,), daemon=True).start()
    return {"id": job_id, "workspace": ws, "state": "queued"}


def _run_refresh_job(job: dict) -> None:
    secret_values = console_secret_values()
    done = {"ok": None}
    steps = {s["name"]: s for s in job["steps"]}

    def started() -> None:
        with JOBS_LOCK:
            job["state"] = "running"

    def on_event(event: dict) -> None:
        kind = event.get("event")
        if kind == "doctor":
            doctor = clean_doctor(scrub(event.get("doctor"), secret_values))
            if doctor:
                remember_doctor(job["workspace"], doctor)
                with JOBS_LOCK:
                    job["doctor"] = doctor
            return
        with JOBS_LOCK:
            if kind == "step" and event.get("name") in steps:
                step = steps[event["name"]]
                if event.get("state") in JOB_STEP_STATES:
                    step["state"] = event["state"]
                if _int(event.get("exit")) is not None:
                    step["exit"] = event["exit"]
                if event.get("truncated") is True:
                    step["truncated"] = True
            elif kind == "line" and event.get("step") in steps and isinstance(event.get("text"), str):
                step = steps[event["step"]]
                if len(step["lines"]) < JOB_LINES_MAX:
                    step["lines"].append(scrub(event["text"][:2000], secret_values))
                else:
                    step["truncated"] = True
            elif kind == "done":
                done["ok"] = event.get("ok") is True

    problem = None
    try:
        exit_code = run_bridge("refresh", ws=job["workspace"], on_event=on_event, on_start=started,
                               wait=REFRESH_QUEUE_WAIT)
        ok = exit_code == 0 and done["ok"] is True
        if exit_code != 0:
            problem = f"gojo console api refresh exited {exit_code}"
        elif done["ok"] is None:
            ok, problem = False, "gojo console api refresh ended without a result"
    except ConsoleError as exc:
        ok, problem = False, exc.message
    except Exception as exc:  # noqa: BLE001
        log.warning("console refresh job %s failed: %s", job["id"], scrub(str(exc), secret_values))
        ok, problem = False, "internal error"
    with JOBS_LOCK:
        if problem:
            target = next((s for s in job["steps"] if s["state"] == "running"), None) or \
                next((s for s in job["steps"] if s["state"] == "pending"), job["steps"][-1])
            target["state"] = "failed"
            if len(target["lines"]) < JOB_LINES_MAX:
                target["lines"].append(scrub(f"gojo: {problem}", secret_values))
        for step in job["steps"]:
            if step["state"] == "running":
                step["state"] = "ok" if ok else "failed"
            elif step["state"] == "pending" and not ok:
                step["state"] = "skipped"
        job["state"] = "succeeded" if ok else "failed"
        job["finished_at"] = _iso()


# --------------------------------------------------------------------------- #
# console + catalog documents
# --------------------------------------------------------------------------- #
def _read_manifest_bytes() -> tuple[bytes | None, int]:
    """(the manifest file's bytes, 200) or (None, 404 missing | 500 not a sane regular file)."""
    if not MANIFEST_FILE:
        return None, 404
    try:
        fd = os.open(MANIFEST_FILE, os.O_RDONLY | NO_FOLLOW | NONBLOCK)
    except OSError:
        return None, 404
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MANIFEST_MAX_BYTES:
            return None, 500
        with os.fdopen(fd, "rb", closefd=False) as handle:
            return handle.read(MANIFEST_MAX_BYTES + 1), 200
    finally:
        os.close(fd)


def read_manifest_doc() -> dict | None:
    raw, _status = _read_manifest_bytes()
    if raw is None or len(raw) > MANIFEST_MAX_BYTES:
        return None
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return doc if isinstance(doc, dict) else None


def _manifest_workspace(doc: dict | None) -> str | None:
    ws = doc.get("workspace") if isinstance(doc, dict) else None
    name = ws.get("name") if isinstance(ws, dict) else None
    return name if isinstance(name, str) and ROUTE_NAME_RE.fullmatch(name) else None


def health_document() -> dict:
    enabled = console_state()[0]
    mount = artifacts_mount()
    return {
        "status": "ok",
        "engine": "gojo-mcp",
        "gateway_dir": os.path.dirname(os.path.abspath(__file__)),
        "profile_dir": PROFILE_DIR,
        "pid": os.getpid(),
        "port": PORT,
        "fingerprint": FINGERPRINT,
        "engine_sha256": ENGINE_SHA256,
        "servers": sorted(CATALOG),
        "unknown": sorted(UNKNOWN_ROUTES),
        "unavailable": UNAVAILABLE,
        "auth_required": REQUIRE_TOKEN,
        "artifacts": ARTIFACTS_MOUNT if mount else None,
        # The workspaces served at /artifacts/<name>/ now; null when one folder (or none) is mounted.
        "artifacts_workspaces": mount.served() if mount and mount.workspaces is not None else None,
        "bundles": {n: {k: b[k] for k in ("name", "version", "type", "sha256")} for n, b in BUNDLES.items()},
        "profile": SERVED_PROFILE or None,
        "endpoint": route_url("<mcp-name>"),
        "mcp_endpoint": mcp_url("<mcp-name>"),
        "claude_code_endpoint": claude_code_url("<mcp-name>"),
        "legacy_endpoint": f"{_gateway_base()}/<mcp-name>",
        "legacy_aliases": True,
        "console": "/" if enabled else None,
        "features": {"console": enabled, "artifacts": bool(mount), "docs": enabled and bool(DOCS_MAP),
                     "mcp_routes": len(CATALOG),
                     "console_login_bounce": True, "artifacts_map": True, "artifacts_organizations": True},
        "api": {"console": CONSOLE_API_VERSION},
    }


def catalog_document() -> dict:
    """GET /mcp: what this gateway serves or would serve, from allowlisted fields only."""
    manifest = read_manifest_doc()
    rows = {}
    for row in (manifest or {}).get("servers") or []:
        if isinstance(row, dict) and isinstance(row.get("name"), str):
            rows[row["name"]] = row
    servers = []
    for name in sorted(set(CATALOG) | set(UNAVAILABLE)):
        cfg = CATALOG.get(name) or {}
        meta = ROUTE_META.get(name) or {}
        row = rows.get(name)
        bundle = BUNDLES.get(name)
        kind = meta.get("kind") or ("mcpb" if bundle or name in UNAVAILABLE or "bundle" in cfg
                                    else "url" if "url" in cfg else "command")
        required = meta.get("required_env")
        if required is None:
            required = [str(k) for k in cfg.get("requiredEnv") or []]
        if not required and row and isinstance(row.get("requiredEnv"), list):
            required = [k for k in row["requiredEnv"] if isinstance(k, str)]
        allow = cfg.get("allow_tools")
        count = meta.get("tools")
        if count is None and isinstance(allow, list) and allow:
            count = len(allow)
        selected = None
        if row:
            selected = row.get("selected") if isinstance(row.get("selected"), bool) else _bool(row.get("enabled"))
        servers.append({
            "name": name,
            "url": route_url(name),
            "mcp_url": mcp_url(name),
            "legacy_url": legacy_route_url(name),
            "kind": kind,
            "served": name in CATALOG,
            "unavailable": UNAVAILABLE.get(name),
            "selected": selected,
            "configured": _bool(row.get("configured")) if row else None,
            "required_env": [k for k in required if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k)],
            "tools": {"count": count, "restricted": bool(meta.get("restricted") or (isinstance(allow, list) and allow))},
            "bundle": {k: bundle.get(k) for k in ("name", "version", "type")} if bundle else None,
            "clients": _client_map(row.get("clients")) if row else None,
        })
    warnings = []
    if manifest is None:
        warnings.append("no MCP manifest yet: selection and client state are unknown (gojo mcp up writes it)")
    if UNKNOWN_ROUTES:
        warnings.append(f"selected but in no catalog: {', '.join(sorted(UNKNOWN_ROUTES))}")
    ws = _manifest_workspace(manifest)
    return {
        "schema": 1,
        "gateway": {"base": _gateway_base(), "endpoint_template": route_url("<name>"),
                    "profile": SERVED_PROFILE or None,
                    "auth_required": REQUIRE_TOKEN, "fingerprint": FINGERPRINT, "engine_sha256": ENGINE_SHA256},
        "workspace": {"name": ws} if ws else None,
        "clients": [{"id": c, "label": CLIENT_LABELS[c], "scope": CLIENT_SCOPES[c]} for c in CLIENT_IDS],
        "servers": servers,
        "warnings": warnings,
    }


def session_document(session: dict) -> dict:
    # No csrf here: the token reaches the page once, in the sign-in page's
    # /#csrf= fragment, so a stolen cookie alone can read but never write.
    return {"schema": 1, "expires_at": _iso(session["expires"]),
            "gateway": {"version": BRIDGE.get("version") if BRIDGE else None, "port": PORT,
                        "auth_required": REQUIRE_TOKEN, "engine_sha256": ENGINE_SHA256},
            "features": {"console": True, "artifacts": _artifacts_enabled(), "docs": bool(DOCS_MAP), "bridge": BRIDGE is not None,
                         "console_login_bounce": True,
                         # set/clear MCP server variables: needs the bridge and a session that can write
                         "env_write": BRIDGE is not None and bool(session.get("csrf"))}}


def overview_document(doc: dict) -> dict:
    mount = artifacts_mount()
    mounted = bool(mount)
    pages = set(mount.served()) if mount and mount.workspaces is not None else set()
    art = doc.get("artifacts") if isinstance(doc.get("artifacts"), dict) else {}
    workspaces = _list_of(_WORKSPACE_ROW)(doc.get("workspaces"))
    serving = _manifest_workspace(read_manifest_doc())
    if serving:
        for row in workspaces:
            row["serving"] = row.get("name") == serving
    for row in workspaces:
        name = row.get("name")
        row["artifacts_url"] = f"{ARTIFACTS_MOUNT}/{name}/" if name in pages else None
    profiles = _list_of(_PROFILE_ROW)(doc.get("profiles"))
    if SERVED_PROFILE:
        # Name AND resolved directory: same-name profiles from different sources
        # are never both marked. Without --profile-dir no row can match.
        for row in profiles:
            row["serving"] = bool(SERVED_PROFILE_DIR and row.get("name") == SERVED_PROFILE
                                  and isinstance(row.get("dir"), str) and row["dir"]
                                  and os.path.realpath(row["dir"]) == SERVED_PROFILE_DIR)
    return {
        "schema": 1,
        "gateway": {"running": True, "pid": os.getpid(), "started_at": _iso(STARTED_AT), "port": PORT,
                    "fingerprint": FINGERPRINT, "auth_required": REQUIRE_TOKEN, "mcp_routes": len(CATALOG),
                    "unavailable": dict(UNAVAILABLE), "legacy_aliases": True,
                    "profile": SERVED_PROFILE or None},
        "artifacts": {"mounted": mounted, "url": ARTIFACTS_MOUNT + "/" if mounted else None,
                      "enabled_pref": art.get("enabled_pref") if art.get("enabled_pref") in ("enabled", "disabled") else None,
                      "folder": _str(art.get("folder"))},
        "workspaces": workspaces,
        "profiles": profiles,
    }


def workspace_document(ws: str, doc: dict, nonce: str = "", digests=None) -> dict:
    out = {"schema": 1}
    out.update({key: fn(doc.get(key)) for key, fn in _WORKSPACE_DOC.items()})
    apply_restart_truth(ws, out.get("mcp"), nonce, digests)
    out["doctor"] = cached_doctor(ws)
    return out


def artifact_dir_problem(directory) -> str | None:
    """Why this directory may not be served under /artifacts, or None."""
    if not isinstance(directory, str) or not directory or "\0" in directory or not os.path.isabs(directory):
        return "must be an absolute path"
    path = os.path.normpath(directory)
    if os.path.dirname(path) == path:
        return "refusing to serve a filesystem root"
    home = os.path.normpath(os.path.expanduser("~"))
    if path == home or os.path.realpath(path) == os.path.realpath(home):
        return "refusing to serve the home directory"
    try:
        info = os.lstat(path)
    except OSError:
        return f"not a directory: {path}"
    if stat.S_ISLNK(info.st_mode):
        return f"is a symbolic link: {path}"
    if not stat.S_ISDIR(info.st_mode):
        return f"not a directory: {path}"
    return None


class ArtifactsMount(NamedTuple):
    """What /artifacts serves, fixed for one request even if the mount changes meanwhile."""
    root: str                          # the one folder, when workspaces is None
    workspaces: dict[str, str] | None  # workspace name -> its artifacts folder
    default: str                       # the workspace an address without a name belongs to
    organizations: dict[str, tuple[str, tuple[str, ...]]] = {}   # organization -> (its clone, folders it may serve)

    def served(self) -> list[str]:
        """The workspaces whose folder exists and may be served, checked now."""
        return sorted((n for n, d in (self.workspaces or {}).items() if artifact_dir_problem(d) is None),
                      key=lambda n: (n.lower(), n))


# One path segment, never a dotfile: the names gojo's workspace registry allows.
_ARTIFACTS_WORKSPACE_RE = re.compile(r"(?!\.)[A-Za-z0-9._-]{1,255}")
# /profile/<organization>/artifacts...: an organization is not a profile this gateway serves,
# so the name is looked up in the map and never compared with SERVED_PROFILE.
_ORGANIZATION_PATH_RE = re.compile(r"/profile/([A-Za-z0-9][A-Za-z0-9._-]{0,99})/artifacts(?=/|$)")


class DocsSession(NamedTuple):
    """An open docs session: its context folder, the folders of its repositories' docs, and what it started from."""
    root: str
    folders: tuple[str, ...]
    base: dict[str, str] | None   # path -> Git blob id; None: not known


class WorkspaceDocs(NamedTuple):
    """Where one workspace's docs are; "" when it has no such folder."""
    context: str
    wiki: str
    context_path: str   # the same folders relative to the workspace, for links between docs
    wiki_path: str
    sessions: dict[str, DocsSession]


class ArtifactsMap(NamedTuple):
    """What the file gojo writes says; every key a gojo before it did not write is empty."""
    workspaces: dict[str, str] = {}
    default: str = ""
    organizations: dict[str, tuple[str, tuple[str, ...]]] = {}
    docs: dict[str, WorkspaceDocs] = {}


_ARTIFACTS_MAP_CACHE: tuple = ("", None, ArtifactsMap())   # (file, version, content)


def _map_folder(value) -> str:
    """An absolute folder from the map, normalized, or "" when it is not one."""
    return os.path.normpath(value) if isinstance(value, str) and "\0" not in value and os.path.isabs(value) else ""


def _map_organizations(rows) -> dict[str, tuple[str, tuple[str, ...]]]:
    found = {}
    for row in rows if isinstance(rows, list) else []:
        name, root = (row.get("name"), _map_folder(row.get("root"))) if isinstance(row, dict) else (None, "")
        if (isinstance(name, str) and root and name not in found
                and _ORGANIZATION_PATH_RE.fullmatch(f"/profile/{name}/artifacts")):
            folders = row.get("folders") if isinstance(row.get("folders"), list) else []
            found[name] = (root, tuple(f for f in folders if isinstance(f, str) and _ARTIFACTS_WORKSPACE_RE.fullmatch(f)))
        else:
            log.warning("artifacts map: an organization without a valid name and absolute folder was left out")
    return found


def _map_docs(value) -> WorkspaceDocs | None:
    """A workspace row's `docs`, or None when it names no usable folder."""
    if not isinstance(value, dict):
        return None
    context, wiki = _map_folder(value.get("context")), _map_folder(value.get("wiki"))
    if not context and not wiki:
        return None

    def shown(key: str, folder: str) -> str:
        return value[key] if isinstance(value.get(key), str) and value[key] else os.path.basename(folder)

    sessions = {}
    for row in value.get("sessions") if isinstance(value.get("sessions"), list) else []:
        name, root = (row.get("name"), _map_folder(row.get("context"))) if isinstance(row, dict) else (None, "")
        if isinstance(name, str) and _ARTIFACTS_WORKSPACE_RE.fullmatch(name) and root and name not in sessions:
            folders = row.get("folders") if isinstance(row.get("folders"), list) else [""]   # not said: all of it
            base = row.get("base")
            sessions[name] = DocsSession(root, tuple(f for f in folders if isinstance(f, str)),
                                         {k: v for k, v in base.items() if isinstance(v, str)} if isinstance(base, dict) else None)
    return WorkspaceDocs(context, wiki, shown("contextPath", context), shown("wikiPath", wiki), sessions)


def parse_artifacts_map(text: str) -> ArtifactsMap:
    """The file gojo writes ({workspace: folder}, default workspace, organizations, docs); ValueError when it is not one.

    A bad row is left out, so one workspace can never take the others down. Whether
    a folder exists is checked per request: one created later is served without a restart."""
    doc = json.loads(text)
    if not isinstance(doc, dict) or not isinstance(doc.get("workspaces"), list):
        raise ValueError('expected {"workspaces": [{"name": ..., "dir": ...}]}')
    found: dict[str, str] = {}
    docs: dict[str, WorkspaceDocs] = {}
    for row in doc["workspaces"]:
        name, directory = (row.get("name"), _map_folder(row.get("dir"))) if isinstance(row, dict) else (None, "")
        if isinstance(name, str) and _ARTIFACTS_WORKSPACE_RE.fullmatch(name) and name not in found and directory:
            found[name] = directory
        spot = _map_docs(row.get("docs")) if isinstance(row, dict) else None
        if isinstance(name, str) and _ARTIFACTS_WORKSPACE_RE.fullmatch(name) and name not in docs and spot:
            docs[name] = spot
        elif not isinstance(name, str) or name not in found:
            log.warning("artifacts map: a row without a valid name and absolute folder was left out")
    default = doc.get("default")
    return ArtifactsMap(found, default if isinstance(default, str) and default in found else "",
                        _map_organizations(doc.get("organizations")), docs)


def read_artifacts_map(file: str) -> ArtifactsMap:
    """The map in `file`, read again only when the file changes. A file that cannot
    be read or parsed keeps the last good content of the same file."""
    global _ARTIFACTS_MAP_CACHE
    cached_file, cached_version, cached = _ARTIFACTS_MAP_CACHE
    if cached_file != file:
        cached_version, cached = None, ArtifactsMap()
    version: object = "unreadable"
    try:
        fd = os.open(file, os.O_RDONLY | NO_FOLLOW | NONBLOCK)
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            version = (info.st_mtime_ns, info.st_size, info.st_ino)
            if version == cached_version:
                return cached
            if not stat.S_ISREG(info.st_mode) or info.st_size > ARTIFACTS_MAP_MAX_BYTES:
                raise ValueError("not a regular file of at most 1 MiB")
            cached = parse_artifacts_map(handle.read(ARTIFACTS_MAP_MAX_BYTES + 1).decode("utf-8"))
    except (OSError, ValueError, RecursionError) as exc:
        if version != cached_version:
            log.warning("artifacts map not read, keeping the last one: %s", exc)
    _ARTIFACTS_MAP_CACHE = (file, version, cached)
    return cached


def artifacts_mount() -> ArtifactsMount | None:
    """What /artifacts serves right now, or None. Call once per request."""
    with ARTIFACTS_LOCK:
        directory, file = ARTIFACTS_DIR, ARTIFACTS_MAP
        if file:
            content = read_artifacts_map(file)
            return ArtifactsMount("", content.workspaces, content.default, content.organizations)
    return ArtifactsMount(directory, None, "") if directory else None


# --------------------------------------------------------------------------- #
# docs: the read-only files behind the console's Docs view (/_console/api/v1/docs/...)
# --------------------------------------------------------------------------- #
DOCS_TYPES = {
    ".md": "text/plain; charset=utf-8", ".markdown": "text/plain; charset=utf-8",
    ".mmd": "text/plain; charset=utf-8", ".mermaid": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml", ".png": "image/png",
}
DOCS_TEXT_MAX = 1024 * 1024
DOCS_IMAGE_MAX = 8 * 1024 * 1024
DOCS_SVG_MAX = 2 * 1024 * 1024
# A browser draws an image on the page's own thread and cannot be stopped, so what it would
# take long to draw is refused: too many shapes in the file, too many that its references add
# (<use>, patterns, masks...), or too many pixels. Most of 2,693 different SVG files that came with
# programs have a few dozen shapes, none over 3,698, and references add 920 at most.
# At the limits Edge draws one in 0.7 s at most, and 20 on a page in 5 s.
DOCS_SHAPES_MAX = 30_000
DOCS_DRAW_MAX = 10_000
DOCS_EFFECTS = {"mask": 100, "filter": 100, "pattern": 40}   # what one use counts besides its shapes
DOCS_PIXELS_MAX = 50_000_000
DOCS_MAX_FILES = 3000   # files listed per request, over all of a workspace's areas
DOCS_MAX_DEPTH = 16
DOCS_MAX_FOLDERS = 3000   # visited per request, and entries of any type looked at
DOCS_MAX_ENTRIES = 50000
# On every docs file. An SVG may hold script: opened on its own it is sandboxed without
# scripts, and as an image (how the view shows it) a browser never runs any.
DOCS_HEADERS = (*CONSOLE_SECURITY_HEADERS[:-1],
                ("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox; base-uri 'none'; "
                                            "form-action 'none'; frame-ancestors 'none'"))
_DOCS_REPOSITORY_RE = re.compile(r"(?=.{3,200}\Z)(?!.*(?:^|/)\.{1,2}(?:/|\Z))[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+")


def docs_workspaces() -> dict[str, WorkspaceDocs]:
    """Where the docs of each workspace are right now (the map file, read again when it changes)."""
    if not DOCS_MAP:
        return {}
    with ARTIFACTS_LOCK:
        return read_artifacts_map(DOCS_MAP).docs


def _docs_type(name: str) -> str | None:
    return DOCS_TYPES.get(os.path.splitext(name)[1].lower())


def _docs_limit(name: str) -> int:
    return DOCS_TEXT_MAX if _docs_type(name) == DOCS_TYPES[".md"] else DOCS_IMAGE_MAX


def _docs_root_problem(root: str) -> str | None:
    """Why nothing is read below this folder of the map, or None. The map has real paths: when one
    leads elsewhere now, a folder on the way was replaced by a link after gojo looked."""
    return artifact_dir_problem(root) or (None if os.path.realpath(root) == root else f"leads through a link: {root}")


class _DocsWalk:
    """What one request may still look at, over all the folders it lists; `cut` once that was not all there is."""
    def __init__(self):
        self.folders, self.entries, self.cut = DOCS_MAX_FOLDERS, DOCS_MAX_ENTRIES, False

    def over(self) -> bool:
        """Whether a limit is reached, so that the next folder is not even opened."""
        over = self.folders <= 0 or self.entries <= 0
        self.cut = self.cut or over
        return over

    def names(self, fd: int, path: str) -> list[str]:
        """A folder's entries without dotfiles, sorted, as far as the limits go."""
        self.folders -= 1
        try:
            found = sorted(os.listdir(fd) if os.listdir in os.supports_fd else os.listdir(path), key=str.lower)
        except OSError:
            return []
        self.cut = self.cut or len(found) > self.entries
        found, self.entries = found[:self.entries], self.entries - len(found)
        return [name for name in found if not name.startswith(".") and _is_text(name)]


def _is_text(name: str) -> bool:
    """Whether a file name is UTF-8: no address in the page can name another one."""
    try:
        name.encode("utf-8")
        return True
    except UnicodeEncodeError:
        return False


def _docs_files(root: str, room: int, walk: _DocsWalk, below: str = "") -> list[dict]:
    """[{"path", "size"}]: the documentation files under `root` (or its folder `below`), sorted.
    Never through a symlink, no dotfile, no other type, at most `room`; the upper folders first."""
    start = _path_parts(below)
    if not root or start is None or _docs_root_problem(root):
        return []
    found, waiting = [], collections.deque([start])
    while waiting and len(found) <= room and not walk.over():
        parts = waiting.popleft()
        opened = _artifact_open(parts, root, False)
        if opened is None:
            continue
        fd, info = opened
        try:
            for name in walk.names(fd, os.path.join(root, *parts)) if stat.S_ISDIR(info.st_mode) else ():
                item = _entry_info(fd, os.path.join(root, *parts), name)
                if item is None:
                    continue
                if stat.S_ISDIR(item.st_mode):
                    if len(parts) < DOCS_MAX_DEPTH:
                        waiting.append([*parts, name])
                    else:
                        walk.cut = True
                elif stat.S_ISREG(item.st_mode) and _docs_type(name):
                    found.append({"path": "/".join([*parts, name]), "size": item.st_size})
        finally:
            os.close(fd)
    walk.cut = walk.cut or len(found) > room
    return sorted(found[:room], key=lambda f: f["path"].lower())


def _docs_read(root: str, parts: list[str]) -> bytes | None:
    """One documentation file, or None when it is missing or not servable; _BodyError when it is too large."""
    if not parts or not _docs_type(parts[-1]) or _docs_root_problem(root):
        return None
    opened = _artifact_open(parts, root, False)
    if opened is None:
        return None
    if not stat.S_ISREG(opened[1].st_mode):
        os.close(opened[0])
        return None
    limit = _docs_limit(parts[-1])
    with os.fdopen(opened[0], "rb") as handle:
        body = handle.read(limit + 1)
    if len(body) > limit:
        raise _BodyError(413, f"this file is larger than {limit // (1024 * 1024)} MiB")
    return body


class _Undrawable(Exception):
    """Why an image is not drawn, as the end of "This image is not drawn: ..."."""


_SVG_URL_RE = re.compile(r"""url\(\s*["']?[^)"'#]*#([^)"']*)""", re.I)
_SVG_DATA_RE = re.compile(r"""data:([^,"']*),([^"')]*)""", re.I)
_CSS_ESCAPE_RE = re.compile(r"\\([0-9a-f]{1,6})\s?|\\(.)", re.I | re.S)
_SVG_ONCE = {"clip-path", "mask", "filter", "mask-image", "-webkit-mask", "-webkit-mask-image", "-webkit-clip-path"}   # not inherited
_SVG_ANIMATIONS = {"animate", "set", "animateTransform", "animateMotion", "animateColor"}
_SVG_FRAMES = {"iframe", "object", "embed", "link", "frame"}


def _css_text(text: str) -> str:
    """CSS without comments and escapes, so that nothing in it is spelled another way."""
    def char(match) -> str:
        code = int(match[1], 16) if match[1] else 0
        return match[2] or (chr(code) if 0 < code < 0x110000 else "\ufffd")
    return _CSS_ESCAPE_RE.sub(char, re.sub(r"/\*.*?(?:\*/|\Z)", "", text, flags=re.S))


class _SvgCost:
    """How many shapes an SVG draws, and how many of them its references add (DOCS_DRAW_MAX is the limit).

    <use> copies its target, and a pattern, mask or marker is drawn again for every shape that has
    it: a few nested references in a small file are millions of shapes. Where it cannot tell, it
    counts too many, and raises _Undrawable."""

    def __init__(self, depth: int = 0):
        self.depth = depth                  # of images inside images
        self.weight: list[int] = []         # one per element: the shapes it is by itself
        self.ends: list[int] = []           # index after its last descendant
        self.lengths: list[int] = []        # coordinates it may hold, for markers
        self.names: list[tuple[str, str, set]] = []
        self.ids: dict[str, int] = {}
        self.refs: list[tuple[int, str, str]] = []   # (element, target id, "once" | "each" | "point")
        self.open: list[int] = []
        self.shapes = self.text = self.pixels = 0
        self.css: list[str] | None = None
        self.rules: list[str] = []

    def measure(self, body: bytes) -> int:
        parser = xml.parsers.expat.ParserCreate(namespace_separator=" ")
        parser.StartElementHandler, parser.EndElementHandler = self.start, self.end
        parser.EntityDeclHandler = self.entity
        parser.CharacterDataHandler, parser.ProcessingInstructionHandler = self.data, self.instruction
        try:
            parser.Parse(body, True)
        except (xml.parsers.expat.ExpatError, ValueError, LookupError):
            raise _Undrawable("it is not a well-formed SVG file") from None
        for sheet in self.rules:
            self.sheet(_css_text(sheet))
        return self.total()

    def add(self, at: int, shapes: int) -> None:
        self.weight[at] += shapes
        self.shapes += shapes
        if self.shapes > DOCS_SHAPES_MAX:
            raise _Undrawable("it has too many shapes")

    def grow(self, size: int) -> None:   # also of text that entities repeat
        self.text += size
        if self.text > 4 * DOCS_SVG_MAX:
            raise _Undrawable("its text entities make it too large")

    def entity(self, _name: str, _parameter: bool, value: str | None, *_rest) -> None:
        if "&" in (value or ""):   # each level would multiply the text, also in one attribute
            raise _Undrawable("its text entities refer to each other")

    def instruction(self, target: str, _data: str) -> None:
        if target.lower() == "xml-stylesheet":
            raise _Undrawable("it loads a style sheet")

    def data(self, text: str) -> None:
        self.grow(len(text))
        if self.css is not None:
            self.css.append(text)

    def start(self, tag: str, attributes: dict) -> None:
        name, at = tag.rsplit(" ", 1)[-1], len(self.weight)
        if len(self.open) >= 200:
            raise _Undrawable("it nests its shapes too deeply")
        if name.lower() in _SVG_FRAMES:
            raise _Undrawable(f"it holds another document (<{name}>)")
        values = {key.rsplit(" ", 1)[-1]: value for key, value in attributes.items()}
        self.grow(sum(map(len, attributes.values())))
        self.weight.append(0)
        self.add(at, 1)
        self.ends.append(at + 1)
        self.lengths.append(1 + max(len(values.get("d", "")), len(values.get("points", ""))) // 4)
        self.names.append((name, values.get("id", ""), set(values.get("class", "").split())))
        self.ids.setdefault(values.get("id", ""), at)
        self.open.append(at)
        if name == "style":
            self.css = []
        moves = name in _SVG_ANIMATIONS
        for key, value in values.items():
            if key in ("href", "src"):
                link = re.sub(r"[\t\n\r]", "", value).strip()
                if link[:5].lower() == "data:":
                    self.add(at, self.nested(link))
                elif "#" in link and name != "a" and not moves:
                    self.refs.append((at, urllib.parse.unquote(link.split("#", 1)[1]), "once"))
            elif moves and (key == "attributeName" and value.strip().lower().endswith("href")
                            or key in ("to", "from", "by", "values") and re.search(r"url\(|data:", _css_text(value), re.I)):
                raise _Undrawable("it changes its references while it runs")
            elif key == "style":
                self.declarations(at, _css_text(value))
            elif "(" in value or "data:" in value.lower():
                self.declarations(at, f"{key}:{_css_text(value)}")

    def end(self, _tag: str) -> None:
        at = self.open.pop()
        self.ends[at] = len(self.weight)
        if self.css is not None and self.names[at][0] == "style":
            self.rules.append("".join(self.css))
            self.css = None

    def nested(self, link: str) -> int:
        """The shapes of an image inside this one; a bitmap is one."""
        kind, _, data = link[5:].partition(",")
        try:
            body = urllib.parse.unquote_to_bytes(data)
            if ";base64" in kind.lower():
                body = base64.b64decode(re.sub(rb"\s", b"", body) + b"==")
        except (ValueError, binascii.Error):
            return 1
        if "svg" in kind.lower() or "xml" in kind.lower():
            if self.depth >= 3:
                raise _Undrawable("it nests images too deeply")
            return _SvgCost(self.depth + 1).measure(body)
        self.pixels += _pixels(body)
        if self.pixels > DOCS_PIXELS_MAX:
            raise _Undrawable(f"the pictures in it have more than {DOCS_PIXELS_MAX:,} pixels")
        return 1

    def declarations(self, at: int, text: str) -> None:
        """The references in `property: value; ...`, for one element."""
        for part in re.split(r";(?!base64)", text):
            prop = part.partition(":")[0].strip().lower()
            for target in _SVG_URL_RE.findall(part):
                kind = "point" if prop.startswith("marker") else "once" if prop in _SVG_ONCE else "each"
                self.refs.append((at, urllib.parse.unquote(target.strip()), kind))
            for match in _SVG_DATA_RE.finditer(part):
                self.add(at, self.nested(match[0]))

    def sheet(self, css: str) -> None:
        """A style sheet's references, for every element that one of its names could mean."""
        if "@import" in css.lower():
            raise _Undrawable("it loads a style sheet")
        if not re.search(r"url\(|data:", css, re.I):
            return
        if re.search(r"@(?:keyframes|-webkit-keyframes|property)", css, re.I):
            raise _Undrawable("it changes its references while it runs")
        by_name: dict[str, list[int]] = {}
        for at, (name, own_id, classes) in enumerate(self.names):
            for key in {name, own_id, *classes}:
                by_name.setdefault(key, []).append(at)
        for rule in css.split("}"):
            selector, _, body = rule.rpartition("{")
            if not re.search(r"url\(|data:", body, re.I):
                continue
            if re.search(r"[*\[&]|:(?!hover|active|focus|visited|link)", selector):
                raise _Undrawable("its style sheet cannot be checked")
            for at in {at for key in re.findall(r"[\w-]+", selector) for at in by_name.get(key, ())}:
                self.declarations(at, body)
                if len(self.refs) > DOCS_SHAPES_MAX:
                    raise _Undrawable("it has too many references")

    def total(self) -> int:
        """The shapes of the whole file: each reference counts as often as what it is on is drawn."""
        weights, lengths = [0], [0]
        for weight, length in zip(self.weight, self.lengths):
            weights.append(weights[-1] + weight)
            lengths.append(lengths[-1] + length)
        self.refs.sort()
        places = [ref[0] for ref in self.refs]
        costs: dict[int, int | None] = {}   # None: being counted, so a reference to it is a circle
        steps = 0

        def inside(at: int) -> list[tuple[int, str, str]]:
            return self.refs[bisect.bisect_left(places, at):bisect.bisect_left(places, self.ends[at])]

        waiting = [(0, inside(0), False)] if self.weight else []
        while waiting:
            at, refs, ready = waiting.pop()
            steps += 1 + len(refs)
            if steps > 5 * DOCS_SHAPES_MAX:
                raise _Undrawable("it has too many references")
            if not ready:
                if costs.get(at, 0) is None:
                    raise _Undrawable("it refers to itself")
                if at in costs:
                    continue
                costs[at] = None
                waiting.append((at, refs, True))
                for target in {self.ids[name] for _, name, _ in refs if name in self.ids}:
                    if costs.get(target, 0) is None:
                        raise _Undrawable("it refers to itself")
                    if target not in costs:
                        waiting.append((target, inside(target), False))
                continue
            added = 0
            for source, name, kind in refs:
                target = self.ids.get(name)
                if target is None:
                    continue
                end = self.ends[source]
                times = 1 if kind == "once" else end - source if kind == "each" else lengths[end] - lengths[source]
                kind = self.names[target][0]
                if kind not in ("linearGradient", "radialGradient"):   # these draw nothing themselves
                    added += times * ((costs[target] or 1) + DOCS_EFFECTS.get(kind, 0))
                if added > DOCS_DRAW_MAX:
                    raise _Undrawable(f"its references add more than {DOCS_DRAW_MAX:,} shapes")
            costs[at] = weights[self.ends[at]] - weights[at] + added
        return costs.get(0) or 0


def _pixels(body: bytes) -> int:
    """How many pixels a bitmap says it has; 0 for what is none (a font). _Undrawable for a kind that is not measured."""
    wide = high = 0
    if body[:8] == b"\x89PNG\r\n\x1a\n":
        wide, high = int.from_bytes(body[16:20], "big"), int.from_bytes(body[20:24], "big")
    elif body[:4] == b"GIF8":
        wide, high = int.from_bytes(body[6:8], "little"), int.from_bytes(body[8:10], "little")
    elif body[:2] == b"\xff\xd8":   # JPEG: the size is in the frame header, after other segments
        at = 2
        while at + 9 <= len(body) and body[at] == 0xff:
            if 0xc0 <= body[at + 1] <= 0xcf and body[at + 1] not in (0xc4, 0xc8, 0xcc):
                high, wide = int.from_bytes(body[at + 5:at + 7], "big"), int.from_bytes(body[at + 7:at + 9], "big")
                break
            at += 1 if body[at + 1] == 0xff else 2 + int.from_bytes(body[at + 2:at + 4], "big")
        else:
            raise _Undrawable("a picture in it cannot be measured")
    elif body[8:12] == b"WEBP" or body[4:8] == b"ftyp" or body[:2] in (b"BM", b"II", b"MM", b"\xff\x0a") or body[:4] in (b"\0\0\1\0", b"\0\0\2\0"):
        raise _Undrawable("a picture in it is neither PNG, JPEG nor GIF")
    return wide * high


def undrawable(name: str, body: bytes) -> str | None:
    """Why the browser gets no image to draw for this file, or None."""
    try:
        if _docs_type(name) == DOCS_TYPES[".svg"]:
            if len(body) > DOCS_SVG_MAX:
                raise _Undrawable(f"it is larger than {DOCS_SVG_MAX // (1024 * 1024)} MiB")
            _SvgCost().measure(body)
        elif _docs_type(name) == DOCS_TYPES[".png"]:
            if body[:8] != b"\x89PNG\r\n\x1a\n":
                raise _Undrawable("it is not a PNG file")
            if _pixels(body) > DOCS_PIXELS_MAX:
                raise _Undrawable(f"it has more than {DOCS_PIXELS_MAX:,} pixels")
    except _Undrawable as exc:
        return str(exc)
    return None


def _is_blob(body: bytes, blob: str) -> bool:
    """Whether Git stores `body` as `blob`, also when the checkout turned its line ends into CRLF."""
    algorithm = hashlib.sha256 if len(blob) == 64 else hashlib.sha1
    return any(algorithm(b"blob %d\0" % len(data) + data).hexdigest() == blob for data in (body, body.replace(b"\r\n", b"\n")))


def _docs_differs(draft: str, merged: str, file: dict, blob: str | None) -> str | None:
    """"new" or "changed" for a file of a docs session; None when the session did not touch it
    (it still is `blob`, what the session started from) or the workspace has the same one."""
    if blob:
        try:
            body = _docs_read(draft, file["path"].split("/"))
            if body is not None and _is_blob(body, blob):
                return None
        except _BodyError:
            pass
    parts = file["path"].split("/")
    opened = _artifact_open(parts, merged, False) if merged and not _docs_root_problem(merged) else None
    if opened is None:
        return "new"
    os.close(opened[0])
    if not stat.S_ISREG(opened[1].st_mode) or opened[1].st_size != file["size"]:
        return "changed"
    try:
        return None if _docs_read(draft, parts) == _docs_read(merged, parts) else "changed"
    except _BodyError:
        return None   # both have the same size and neither can be shown


def _docs_deleted(docs: WorkspaceDocs, session: DocsSession) -> list[dict]:
    """The workspace's documents that a docs session started with and deleted."""
    def there(root: str, path: str) -> bool:
        parts = _path_parts(path)
        opened = _artifact_open(parts, root, False) if parts and _docs_type(parts[-1]) else None
        if opened:
            os.close(opened[0])
        return bool(opened)

    if not session.base or _docs_root_problem(session.root) or not docs.context or _docs_root_problem(docs.context):
        return []
    return [{"path": path, "size": 0, "state": "deleted"} for path in sorted(session.base)
            if there(docs.context, path) and not there(session.root, path)]


def docs_document(name: str, docs: WorkspaceDocs) -> dict:
    """One workspace's docs: context files, wiki files, and the drafts of its open docs
    sessions (only what a session changed). No absolute path."""
    walk = _DocsWalk()
    context = _docs_files(docs.context, DOCS_MAX_FILES, walk)
    wiki = _docs_files(docs.wiki, DOCS_MAX_FILES - len(context), walk)
    room, drafts = DOCS_MAX_FILES - len(context) - len(wiki), []
    for session, own in sorted(docs.sessions.items()):
        files: dict[str, dict] = {}
        for folder in own.folders:
            for file in _docs_files(own.root, DOCS_MAX_FILES, walk, folder):
                state = _docs_differs(own.root, docs.context, file, (own.base or {}).get(file["path"])) \
                    if file["path"] not in files else None
                if state:
                    files[file["path"]] = {**file, "state": state}
        changed = [*files.values(), *_docs_deleted(docs, own)]
        walk.cut = walk.cut or len(changed) > room
        drafts.append({"session": session, "files": changed[:room]})
        room -= len(changed[:room])
    return {"schema": 1, "workspace": {"name": name}, "truncated": walk.cut,
            "context": {"path": docs.context_path, "files": context},
            "wiki": {"path": docs.wiki_path, "files": wiki}, "drafts": drafts}


def set_artifacts(enabled, directory=None, map_file=None) -> str | None:
    """Runtime mount/unmount for POST /__control/artifacts; returns the new mount or None. ValueError when refused."""
    global ARTIFACTS_DIR, ARTIFACTS_MAP
    if not isinstance(enabled, bool):
        raise ValueError('"enabled" must be true or false')
    if not enabled:
        with ARTIFACTS_LOCK:
            ARTIFACTS_DIR = ARTIFACTS_MAP = ""
        log.info("artifacts mount disabled via control endpoint")
        return None
    if map_file is not None:
        if directory is not None:
            raise ValueError('give "dir" or "map", not both')
        if not isinstance(map_file, str) or not map_file or "\0" in map_file or not os.path.isabs(map_file):
            raise ValueError('"map" must be an absolute path')
        path = os.path.normpath(map_file)
        try:
            info = os.lstat(path)
            if not stat.S_ISREG(info.st_mode) or info.st_size > ARTIFACTS_MAP_MAX_BYTES:
                raise ValueError("not a regular file of at most 1 MiB")
            with open(path, encoding="utf-8") as handle:
                parse_artifacts_map(handle.read())
        except (OSError, ValueError, RecursionError) as exc:
            raise ValueError(f'"map" is not a usable workspace map: {exc}') from None
        with ARTIFACTS_LOCK:
            ARTIFACTS_DIR, ARTIFACTS_MAP = "", path
        log.info("artifacts of every workspace mounted via control endpoint: %s", path)
        return ARTIFACTS_MOUNT
    problem = artifact_dir_problem(directory)
    if problem:
        raise ValueError(f'"dir" {problem}' if problem.startswith("must") else problem)
    path = os.path.normpath(directory)
    with ARTIFACTS_LOCK:
        ARTIFACTS_DIR, ARTIFACTS_MAP = path, ""
    log.info("artifacts mount enabled via control endpoint: %s", path)
    return ARTIFACTS_MOUNT


# --------------------------------------------------------------------------- #
# HTTP handler
# --------------------------------------------------------------------------- #
class _BodyError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _artifacts_enabled() -> bool:
    return bool(ARTIFACTS_DIR or ARTIFACTS_MAP)


def _is_artifacts_path(path: str) -> bool:
    return path == ARTIFACTS_MOUNT or path.startswith(ARTIFACTS_MOUNT + "/")


def _artifact_parts(raw_path: str, mount: str = ARTIFACTS_MOUNT) -> list[str] | None:
    """The path below the mount as safe components, or None when it is not servable.

    Decoded once; a component may not be empty, "." or "..", start with "." (so
    .git and friends are never served), or contain a separator or NUL.
    """
    return _path_parts(urllib.parse.unquote(raw_path[len(mount):], errors="strict"))


def _path_parts(rel: str) -> list[str] | None:
    """The components of a path that is not encoded (any more), or None, by the rules of _artifact_parts."""
    if "\x00" in rel or "\\" in rel:
        return None
    parts = [p for p in rel.split("/") if p != ""]
    for part in parts:
        if part in (".", "..") or part.startswith("."):
            return None
    return parts


def _artifact_open(parts: list[str], root: str, follow_root: bool = True):
    """Open the file or directory without following symlinks; (fd, stat) or None.

    Each component is opened relative to its parent directory with O_NOFOLLOW, so
    a symlink anywhere on the path (even one that points inside the tree) is not
    followed. Where dir_fd is unsupported, a realpath containment check stands in.
    `root` is the folder the request started with (the mount can change at runtime);
    follow_root=False also refuses a root that is itself a symlink.
    """
    if not root or (not follow_root and os.path.islink(root)):
        return None
    if os.open in os.supports_dir_fd and NO_FOLLOW:
        dir_flag = getattr(os, "O_DIRECTORY", 0)
        try:
            fd = os.open(root, os.O_RDONLY | dir_flag | (0 if follow_root else NO_FOLLOW))
        except OSError:
            return None
        try:
            for index, part in enumerate(parts):
                last = index == len(parts) - 1
                try:
                    nxt = os.open(part, os.O_RDONLY | NO_FOLLOW | NONBLOCK, dir_fd=fd)
                except OSError:
                    return None
                os.close(fd)
                fd = nxt
                info = os.fstat(fd)
                if not last and not stat.S_ISDIR(info.st_mode):
                    return None
            info = os.fstat(fd)
            if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
                return None
            result, fd = (fd, info), -1
            return result
        finally:
            if fd >= 0:
                os.close(fd)
    target = os.path.join(root, *parts)
    base = os.path.realpath(root)
    real = os.path.realpath(target)
    if os.path.islink(target) or (real != base and not real.startswith(base + os.sep)):
        return None
    try:
        fd = os.open(real, os.O_RDONLY)
    except OSError:
        return None
    info = os.fstat(fd)
    if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
        os.close(fd)
        return None
    return fd, info


def _artifact_page(title: str, up: str, items: str) -> bytes:
    page = (f'<!doctype html><meta charset="utf-8"><title>{title}</title>'
            '<style>body{font:15px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:48rem;padding:0 1rem}'
            'li{margin:.15rem 0}small{color:#666}</style>'
            f'<h1>{title}</h1>{up}<ul>{items}</ul>')
    return page.encode("utf-8")


def _artifact_index(mount: ArtifactsMount) -> bytes:
    """/artifacts/ itself: one link per workspace that has an artifacts folder."""
    items = "".join(f'<li><a href="{name}/">{name}/</a></li>' for name in mount.served())   # names are [A-Za-z0-9._-]
    return _artifact_page("artifacts/", "<p>One folder per gojo workspace on this machine.</p>",
                          items or "<li><em>no workspace has an artifacts folder yet</em></li>")


def _organization_index(name: str, root: str, folders: tuple[str, ...]) -> bytes:
    """/profile/<organization>/artifacts/: one link per folder of the clone that is on this machine."""
    here = [f for f in folders if artifact_dir_problem(os.path.join(root, f)) is None]
    items = "".join(f'<li><a href="{f}/">{f}/</a></li>' for f in sorted(here, key=lambda f: (f.lower(), f)))
    return _artifact_page(f"{name}/artifacts/", "<p>The folders of this organization's artifacts on this machine.</p>",
                          items or "<li><em>no folder is on this machine yet</em></li>")


def _entry_info(fd: int, path: str, name: str):
    """lstat of one entry of an open folder, or None; `path` is used where fds are not supported."""
    try:
        return os.stat(name, dir_fd=fd, follow_symlinks=False) if os.stat in os.supports_dir_fd \
            else os.lstat(os.path.join(path, name))
    except OSError:
        return None


def _folder_entries(fd: int, path: str):
    """(name, lstat) of a folder's entries, without dotfiles; `path` is used where fds are not supported."""
    try:
        names = os.listdir(fd) if os.listdir in os.supports_fd else os.listdir(path)
    except OSError:
        return
    for name in sorted(names, key=str.lower)[:ARTIFACTS_MAX_LISTING]:
        if name.startswith("."):
            continue
        info = _entry_info(fd, path, name)
        if info is not None:
            yield name, info


def _artifact_listing(fd: int, parts: list[str], root: str, prefix: tuple = (), mount: str = "artifacts") -> bytes:
    """A folder's page; `prefix` is the part of the address above `root` (the workspace name)."""
    rows = []
    for name, info in _folder_entries(fd, os.path.join(root, *parts)):
        if stat.S_ISDIR(info.st_mode):
            rows.append((0, name + "/", ""))
        elif stat.S_ISREG(info.st_mode):
            rows.append((1, name, f"{info.st_size:,} bytes"))
    rows.sort(key=lambda r: (r[0], r[1].lower()))
    shown = "/".join([*prefix, *parts])
    title = html.escape(f"{mount}/{shown}".rstrip("/") + "/")
    items = "".join(
        f'<li><a href="{html.escape(urllib.parse.quote(name))}">{html.escape(name)}</a>'
        f'{" <small>" + html.escape(size) + "</small>" if size else ""}</li>'
        for _kind, name, size in rows
    ) or "<li><em>empty</em></li>"
    up = '<p><a href="../">../</a></p>' if shown else ""
    return _artifact_page(title, up, items)


def _artifact_content_type(name: str) -> str:
    guessed, _enc = mimetypes.guess_type(name)
    kind = guessed or "application/octet-stream"
    if kind.startswith("text/") or kind in ("application/json", "application/javascript", "image/svg+xml"):
        return kind + "; charset=utf-8"
    return kind


_ALIAS_LOGGED: set[str] = set()
_ALIAS_LOG_LOCK = threading.Lock()


def _redact_log_text(text: str) -> str:
    # ?token= (artifacts sign-in) and ?code= (console sign-in) never reach the log
    return re.sub(r"([?&](?:token|code)=)[^\s&\"]+", r"\1<redacted>", text)


_CONSOLE_PATH_WORDS = frozenset({"session", "overview", "workspaces", "jobs", "doctor", "refresh", "env", "mcp",
                                 "clients", "sync", "logout", "docs", "context", "wiki", "draft"})
_CONSOLE_PATH_SLOTS = {"workspaces": "<ws>", "docs": "<ws>", "context": "<doc>", "wiki": "<doc>", "draft": "<session>", "jobs": "<job>", "mcp": "<server>", "clients": "<client>"}


def console_route_shape(sub: str) -> str:
    """A console API path as logged (C26): fixed words, client ids and placeholders only.

    The raw path is the client's own string (a workspace, server or client segment
    could be a guessed stored value), so it never reaches the log.
    """
    parts = sub.split("?", 1)[0].split("/")
    out = []
    for i, part in enumerate(parts[:8]):
        slot = _CONSOLE_PATH_SLOTS.get(parts[i - 1]) if i else None
        if slot == "<client>" and part in CLIENT_IDS:
            out.append(part)
        elif slot:
            out.append(slot)
        else:
            out.append(part if part in _CONSOLE_PATH_WORDS else "<?>")
    return "/".join(out) + ("/..." if len(parts) > 8 else "")


def _known_route(name: str) -> bool:
    return name in CATALOG or name in UNAVAILABLE


def profile_route_shape(path: str) -> str:
    """A /profile/... request path as logged (C26): the served profile and known
    route names verbatim, every other client segment as <?>."""
    parts = path.split("?", 1)[0].rstrip("/").split("/")
    if len(parts) == 5 and parts[1] == "profile" and parts[3] == MOUNT_PREFIX[1:]:
        profile = parts[2] if SERVED_PROFILE and parts[2] == SERVED_PROFILE else "<?>"
        name = parts[4] if _known_route(parts[4]) else "<?>"
        return f"{PROFILE_PREFIX}{profile}{MOUNT_PREFIX}/{name}"
    if _ORGANIZATION_PATH_RE.match(path):
        return f"{PROFILE_PREFIX}<?>{ARTIFACTS_MOUNT}/<?>"
    return f"{PROFILE_PREFIX}<?>"


_LOG_FIXED_PATHS = frozenset({"/", MOUNT_PREFIX, SHUTDOWN_PATH, ARTIFACTS_MOUNT, CONTROL_ARTIFACTS_PATH,
                              CONTROL_CONSOLE_LOGIN_PATH, *MANIFEST_PATHS})
_LOG_METHODS = frozenset({"GET", "POST", "DELETE", "HEAD", "OPTIONS", "PUT", "PATCH"})


def request_path_shape(path: str) -> str:
    """A non-console request path as logged (C26): fixed paths, the served profile
    and known route names verbatim; every other client segment is <?>; no query."""
    raw = path.split("?", 1)[0]
    trimmed = raw.rstrip("/") or "/"
    if trimmed in _LOG_FIXED_PATHS:
        return trimmed
    if raw.startswith(PROFILE_PREFIX):
        return profile_route_shape(raw)
    if trimmed.startswith(MOUNT_PREFIX + "/"):
        name = trimmed[len(MOUNT_PREFIX) + 1:]
        return f"{MOUNT_PREFIX}/{name if _known_route(name) else '<?>'}"
    if trimmed.startswith(ARTIFACTS_MOUNT + "/"):
        return f"{ARTIFACTS_MOUNT}/<?>"
    if trimmed.startswith(CONTROL_PREFIX):
        return f"{CONTROL_PREFIX}<?>"
    if trimmed.count("/") == 1 and _known_route(trimmed[1:]):
        return trimmed
    return "/<?>"


_PROFILE_REFUSAL_LOGGED = threading.Event()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # route logs to our logger, not stderr
        log.info("%s %s", self.address_string(), _redact_log_text(fmt % args))

    def log_request(self, code="-", size="-"):
        # C26: a request line is logged by its route shape, never its raw path:
        # console API paths by console_route_shape, every other non-console path
        # by request_path_shape (known names verbatim, anything else <?>, no query).
        # The console's own pages keep today's redacted line.
        path = getattr(self, "path", "") or ""
        command = getattr(self, "command", None)
        if not command or not path:
            line = "<unparsed request line>"
        else:
            method = command if command in _LOG_METHODS else "<?>"
            version = self.request_version if re.fullmatch(r"HTTP/\d+\.\d+", self.request_version or "") else "<?>"
            if path.startswith(CONSOLE_API_PREFIX):
                line = f"{method} {CONSOLE_API_PREFIX}{console_route_shape(path[len(CONSOLE_API_PREFIX):])} {version}"
            elif path == CONSOLE_PREFIX or path.startswith(CONSOLE_PREFIX + "/") or path.startswith(CONSOLE_PREFIX + "?"):
                line = self.requestline
            else:
                line = f"{method} {request_path_shape(path)} {version}"
        self.log_message('"%s" %s %s', line, getattr(code, "value", code), size)

    def send_error(self, code, message=None, explain=None):
        # http.server's own errors (bad request line, version, method, headers)
        # quote the raw client text; answer with the status's fixed phrase (C26).
        super().send_error(code)

    def log_error(self, fmt, *args):
        # http.server's send_error puts the raw request line, version or method
        # into its message (C26): log the status code only.
        if fmt == "code %d, message %s" and args:
            self.log_message("code %d", args[0])
            return
        self.log_message(fmt, *args)

    # One handler instance serves every request of a keep-alive connection, so
    # per-request state is reset before each request line is parsed.
    def parse_request(self):
        self.path = ""   # a request line that fails to parse must not log the previous request's path
        self.command = None
        clear_request_secrets()
        self._alias_route = None
        self._body_consumed = False
        self._connection_header = False
        self._sent_headers = set()
        return super().parse_request()

    def end_headers(self):
        alias = getattr(self, "_alias_route", None)
        if alias:
            self.send_header("Deprecation", "true")
            self.send_header("Link", f'<{route_url(alias)}>; rel="successor-version"')
        path_only = (getattr(self, "path", "") or "").split("?", 1)[0]
        if _is_artifacts_path(path_only) or _ORGANIZATION_PATH_RE.match(path_only):
            # Every artifacts response (files, listings, redirects, sign-in, errors).
            sent = getattr(self, "_sent_headers", set())
            for key, value in ARTIFACTS_HEADERS:
                if key.lower() not in sent:
                    self.send_header(key, value)
        if self._body_unread():
            # A response sent without reading the request body (401/403/404/405, a
            # refused console call, ...) ends the connection: otherwise http.server
            # would parse that body as the next request, one that never passed the
            # Origin/Host checks of the request that carried it.
            if not getattr(self, "_connection_header", False):
                self.send_header("Connection", "close")
            self.close_connection = True
        super().end_headers()

    def send_header(self, keyword, value):
        if keyword.lower() == "connection":
            self._connection_header = True
        if not hasattr(self, "_sent_headers"):
            self._sent_headers = set()
        self._sent_headers.add(keyword.lower())
        super().send_header(keyword, value)

    def _body_unread(self) -> bool:
        if getattr(self, "_body_consumed", True) or not hasattr(self, "headers"):
            return False
        if self.headers.get("Transfer-Encoding") is not None:
            return True
        return (self.headers.get("Content-Length") or "0").strip() not in ("", "0")

    def _host_ok(self) -> bool:
        host = self.headers.get("Host", "")
        try:
            parsed = urllib.parse.urlsplit("http://" + host)
            return (bool(host) and not any(c.isspace() for c in host)
                    and parsed.username is None and parsed.password is None
                    and parsed.path in ("", "/") and not parsed.query and not parsed.fragment
                    and (parsed.hostname or "").lower() in LOOPBACK_HOSTS
                    and parsed.port == PORT)
        except ValueError:
            return False

    def _own_origin(self) -> str:
        return "http://" + self.headers.get("Host", "")

    def _cookie_values(self, name: str) -> list[str]:
        """Every value of one cookie, parsed by hand: other loopback apps' cookies arrive too,
        and one malformed cookie must not hide ours."""
        values = []
        for header in self.headers.get_all("Cookie") or []:
            for part in header.split(";"):
                key, sep, value = part.strip().partition("=")
                if sep and key.strip() == name:
                    values.append(value.strip().strip('"'))
        return values

    def _console_session(self) -> tuple[str, dict] | None:
        values = self._cookie_values(CONSOLE_COOKIE)
        return lookup_session(values) if values else None

    def _session_fetch_ok(self) -> bool:
        """A session cookie counts only for same-origin requests or top-level navigation."""
        site = self.headers.get("Sec-Fetch-Site")
        return site is None or site in ("same-origin", "none")

    def _session_cookies(self, sid: str) -> tuple:
        """Set-Cookie headers for a new browser session (and the end of any old
        raw-token artifacts cookie an earlier engine left in this browser)."""
        return (("Set-Cookie", f"{CONSOLE_COOKIE}={sid}; Path=/; HttpOnly; SameSite=Strict; Max-Age={SESSION_TTL}"),
                ("Set-Cookie", f"{ARTIFACTS_COOKIE}=; Path={ARTIFACTS_MOUNT}; HttpOnly; SameSite=Strict; Max-Age=0"))

    def _artifacts_login(self, expected: str) -> bool:
        """Legacy `?token=<gateway token>` on /artifacts/** (old CLIs): turn it into a
        browser session and move on to the same path without the query. Never a token cookie."""
        split = urllib.parse.urlsplit(self.path)
        supplied = (urllib.parse.parse_qs(split.query).get("token") or [""])[0]
        if not supplied or not secrets.compare_digest(supplied, expected):
            return False
        available, _code, reason = sessions_state()
        if not available:
            self._send_status(403, f"browser sign-in is not available: {reason}; send the Bearer header instead")
            return True
        rest = [(k, v) for k, v in urllib.parse.parse_qsl(split.query) if k != "token"]
        target = urllib.parse.quote(urllib.parse.unquote(split.path), safe="/-._~!$&()*+,;=:@") + \
            (("?" + urllib.parse.urlencode(rest)) if rest else "")
        log.info("artifacts sign-in with the gateway token: browser session started")
        self._console_send(200, login_bounce_page(target), "text/html; charset=utf-8",
                           extra=self._session_cookies(token_session()),
                           security=tuple(h for h in CONSOLE_SECURITY_HEADERS
                                          if h[0] != "Cross-Origin-Resource-Policy"))
        return True

    def _request_allowed(self, shutdown: bool = False, artifacts: bool = False) -> bool:
        if self.headers.get("Origin") is not None:
            self._send_status(403, "Origin headers are not allowed")
            return False
        if not self._host_ok():
            self._send_status(403, "Host must be loopback on the gateway port")
            return False
        if shutdown or REQUIRE_TOKEN:
            try:
                expected = GATEWAY_TOKEN or _read_token() or ""
            except ConfigError:
                expected = ""
            if artifacts and expected and not _token_matches(self.headers.get("Authorization"), expected):
                if sessions_state()[0] and self._session_fetch_ok() and self._console_session() is not None:
                    return True   # a browser session (gojo artifacts open / console) may browse artifacts
                if _is_artifacts_path(self.path.split("?", 1)[0]) and self._artifacts_login(expected):
                    return False
                self._send_status(401, "Bearer token required (gojo artifacts open signs a browser in)")
                return False
            if not expected or not _token_matches(self.headers.get("Authorization"), expected):
                self._send_status(401, "Bearer token required")
                return False
        return True

    def _route_target(self) -> tuple[str | None, str | None]:
        """(route name, form) for the request path; the one parser for routing and refusals.

        form is "profile" (/profile/<served>/mcp/<name>), "mcp" (/mcp/<name>),
        "alias" (the deprecated /<name>), "other" / "none" (a well-formed
        /profile/... path naming another profile, or on a gateway that serves
        none: refused with 409), "malformed" (any other /profile/... path: 404),
        or None. The single-segment alias never exists for a reserved name,
        whatever is mounted right now, so /mcp, /artifacts, /manifest.json and
        /profile can never reach a route.
        """
        path = self.path.split("?", 1)[0].rstrip("/")
        if path.startswith(PROFILE_PREFIX):
            form, name = parse_profile_path(path)
            return name, ("profile" if form == "route" else form)
        if path.startswith(MOUNT_PREFIX + "/"):
            return path[len(MOUNT_PREFIX) + 1:], "mcp"
        if path.count("/") == 1 and path and path[1:] not in RESERVED_ALIAS_NAMES:
            return path[1:], "alias"
        return None, None

    def _route_name(self) -> str | None:
        name, form = self._route_target()
        if form == "alias" and (name in CATALOG or name in UNAVAILABLE) and self._alias_route != name:
            self._alias_route = name   # end_headers adds Deprecation + Link
            with _ALIAS_LOG_LOCK:
                first = name not in _ALIAS_LOGGED
                _ALIAS_LOGGED.add(name)
            if first:
                log.info("[%s] served on the deprecated alias /%s; clients should use %s",
                         name, name, route_path(name))
        return name

    def _server_name(self) -> str | None:
        name = self._route_name()
        return name if name in CATALOG else None

    def _send_route_refusal(self) -> bool:
        """Answer a /profile/... path for another (or no) profile, or an unavailable route.

        C26: the refusal names only this gateway's own profile, never the
        requested segment. 409, not 404: a Streamable-HTTP client reads a 404 on
        a request carrying Mcp-Session-Id as an expired session.
        """
        _name, form = self._route_target()
        if form in ("other", "none"):
            with _ALIAS_LOG_LOCK:
                first = not _PROFILE_REFUSAL_LOGGED.is_set()
                _PROFILE_REFUSAL_LOGGED.set()
            if first:
                log.info("a client used a /profile/ URL this gateway does not serve; it needs the URLs gojo wrote")
            text = PROFILE_OTHER_TEXT.format(served=SERVED_PROFILE) if form == "other" else PROFILE_NONE_TEXT
            self._send_json({"jsonrpc": "2.0", "id": None, "error": {"code": -32001, "message": text}}, 409)
            return True
        return self._send_unavailable()

    def _send_unavailable(self) -> bool:
        name = self._route_name()
        if name not in UNAVAILABLE:
            return False
        self._send_json({"jsonrpc": "2.0", "id": None, "error": {
            "code": -32001, "message": f"route {name} is unavailable on this machine: {UNAVAILABLE[name]}"}}, 503)
        return True

    def _send_status(self, code: int, text: str = "") -> None:
        body = text.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, obj: object, code: int = 200) -> None:
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self) -> bytes:
        if self.headers.get("Transfer-Encoding", "identity").lower() != "identity":
            self.close_connection = True
            raise _BodyError(400, "chunked request bodies are not supported")
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            self.close_connection = True
            raise _BodyError(400, "invalid Content-Length") from None
        if length < 0:
            self.close_connection = True
            raise _BodyError(400, "invalid Content-Length")
        if length > MAX_BODY_BYTES:
            self.close_connection = True
            raise _BodyError(413, "request body exceeds 4 MiB")
        raw = self.rfile.read(length) if length else b""
        self._body_consumed = True
        return raw

    def _session_from_header(self, name: str) -> McpSession | None:
        sid = self.headers.get("Mcp-Session-Id")
        return _lookup_session(sid, name) if sid else None

    def _send_manifest(self) -> None:
        """Serve the manifest file byte for byte; 404 (JSON) when there is none."""
        missing = {"error": "no MCP manifest has been written yet",
                   "hint": "run gojo mcp manifest --all --out <state>/mcp/manifest.json, or gojo mcp up"}
        body, status = _read_manifest_bytes()
        if body is None:
            if status == 404:
                self._send_json(missing, 404)
            else:
                self._send_json({"error": "the MCP manifest is not a regular file of a sane size"}, 500)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _artifact_redirect(self, location: str) -> None:
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _serve_artifact(self, mount: ArtifactsMount) -> None:
        """GET <mount>/...: a read-only file or directory listing from an artifacts folder.

        With one folder mounted, the path below /artifacts/ is a path in it. With a
        workspace map the first segment names the workspace; a path that names none is
        an address from before workspaces had their own, and moves to the default one."""
        raw = self.path.split("?", 1)[0]
        try:
            parts = _artifact_parts(raw)
        except UnicodeDecodeError:
            parts = None
        if parts is None:
            self._send_status(404, "Not Found")
            return
        root, prefix, follow_root = mount.root, (), True
        if mount.workspaces is not None:
            if not parts:
                if not raw.endswith("/"):
                    self._artifact_redirect(ARTIFACTS_MOUNT + "/")
                    return
                body = _artifact_index(mount)
                self._artifact_headers(200, "text/html; charset=utf-8", len(body))
                self.wfile.write(body)
                return
            if parts[0] not in mount.workspaces:
                self._serve_old_artifact_address(mount, parts, raw.endswith("/"))
                return
            root, prefix, follow_root = mount.workspaces[parts[0]], (parts[0],), False
            parts = parts[1:]
            if artifact_dir_problem(root):
                self._send_status(404, "Not Found")
                return
        self._serve_artifact_path(raw, parts, root, prefix, follow_root)

    def _serve_organization_artifact(self, mount: ArtifactsMount, name: str) -> None:
        """GET /profile/<organization>/artifacts/...: the list of folders, or a path in one of them.

        Only folders in the map (this machine's sparse set); an unknown organization
        and an unknown folder get the same 404."""
        raw = self.path.split("?", 1)[0]
        base = f"{PROFILE_PREFIX}{name}{ARTIFACTS_MOUNT}"
        root, folders = mount.organizations.get(name, ("", ()))
        try:
            parts = _artifact_parts(raw, base)
        except UnicodeDecodeError:
            parts = None
        if parts is None or not root or artifact_dir_problem(root) or (parts and parts[0] not in folders):
            self._send_status(404, "Not Found")
            return
        if parts:
            self._serve_artifact_path(raw, parts, root, (), False, title=f"{name}/artifacts")
            return
        if not raw.endswith("/"):
            self._artifact_redirect(base + "/")
            return
        body = _organization_index(name, root, folders)
        self._artifact_headers(200, "text/html; charset=utf-8", len(body))
        self.wfile.write(body)

    def _serve_artifact_path(self, raw: str, parts: list[str], root: str, prefix: tuple, follow_root: bool,
                             title: str = "artifacts") -> None:
        """The file, index.html or listing at `parts` below `root`, never through a symlink."""
        opened = _artifact_open(parts, root, follow_root)
        if opened is None:
            self._send_status(404, "Not Found")
            return
        fd, info = opened
        try:
            if stat.S_ISDIR(info.st_mode):
                if not raw.endswith("/"):
                    self._artifact_redirect(raw + "/")
                    return
                index = _artifact_open(parts + ["index.html"], root, follow_root)
                if index is not None and stat.S_ISREG(index[1].st_mode):
                    os.close(fd)
                    fd, info, parts = index[0], index[1], parts + ["index.html"]
                else:
                    if index is not None:
                        os.close(index[0])
                    body = _artifact_listing(fd, parts, root, prefix, title)
                    self._artifact_headers(200, "text/html; charset=utf-8", len(body))
                    self.wfile.write(body)
                    return
            if info.st_size > ARTIFACTS_MAX_BYTES:
                self._send_status(413, "artifact is larger than the serving limit")
                return
            ctype = _artifact_content_type(parts[-1])
            self._artifact_headers(200, ctype, info.st_size)
            remaining = info.st_size
            with os.fdopen(fd, "rb", closefd=False) as handle:
                while remaining > 0:
                    chunk = handle.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        finally:
            try:
                os.close(fd)
            except OSError:
                pass

    def _serve_old_artifact_address(self, mount: ArtifactsMount, parts: list[str], slash: bool) -> None:
        """/artifacts/<path> without a workspace name: to the default workspace when it has that path."""
        root = (mount.workspaces or {}).get(mount.default, "")
        opened = None if not root or artifact_dir_problem(root) else _artifact_open(parts, root, False)
        if opened is None:
            self._send_status(404, "Not Found")
            return
        os.close(opened[0])
        rest = "/".join(urllib.parse.quote(part, safe="") for part in parts)
        slash = slash or stat.S_ISDIR(opened[1].st_mode)
        self._artifact_redirect(f"{ARTIFACTS_MOUNT}/{mount.default}/{rest}{'/' if slash else ''}")

    def _artifact_headers(self, code: int, ctype: str, length: int) -> None:
        # The sandbox CSP goes on EVERY artifact, whatever its type: XML, XSLT, RSS
        # and other types a browser renders as a document can run script too, and
        # the artifacts share the console's origin. On a subresource (an image or
        # script a page loads) the header is simply ignored.
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", ARTIFACTS_CSP)
        self.end_headers()

    # -- console responses -------------------------------------------------- #
    def _console_send(self, code: int, body: bytes, ctype: str, cache: str = "no-store",
                      extra: tuple = (), security: tuple = CONSOLE_SECURITY_HEADERS) -> None:
        self.send_response(code)   # end_headers closes the connection when a body went unread
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        for key, value in (*security, *extra):
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def _console_json(self, obj: object, code: int = 200, extra: tuple = (), scrubbed: bool = True) -> None:
        body = json.dumps(scrub(obj) if scrubbed else obj).encode("utf-8")
        if len(body) > CONSOLE_RESPONSE_MAX:
            code = 500
            body = json.dumps({"error": {"code": "internal", "message": "the response is larger than 1 MiB"}}).encode()
        self._console_send(code, body, "application/json", extra=extra)

    def _console_error(self, status: int, code: str, message: str, extra: tuple = ()) -> None:
        self._console_json({"error": {"code": code, "message": message}}, status, extra)

    def _json_body(self, limit: int) -> object:
        """Read a small JSON request body (empty means {}); _BodyError on anything else."""
        if self.headers.get("Transfer-Encoding", "identity").lower() != "identity":
            raise _BodyError(400, "chunked request bodies are not supported")
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise _BodyError(400, "invalid Content-Length") from None
        if length < 0:
            raise _BodyError(400, "invalid Content-Length")
        if length > limit:
            raise _BodyError(413, f"request body exceeds {limit // 1024} KiB")
        raw = self.rfile.read(length) if length else b""
        self._body_consumed = True
        if not raw.strip():
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise _BodyError(400, "the request body is not valid JSON") from None

    def _console_gate(self, write: bool = False) -> bool:
        """Host, console on, Origin and Sec-Fetch-Site rules for every /_console/** request."""
        if not self._host_ok():
            self._console_error(403, "forbidden_origin", "Host must be loopback on the gateway port")
            return False
        enabled, code, reason = console_state()
        if not enabled:
            self._console_error(403 if code == "auth_off" else 404, code, reason)
            return False
        origin = self.headers.get("Origin")
        if origin is not None and origin != self._own_origin():
            self._console_error(403, "forbidden_origin", "cross-origin requests are refused")
            return False
        if write and origin is None:
            self._console_error(403, "forbidden_origin", "console writes must come from the console page")
            return False
        site = self.headers.get("Sec-Fetch-Site")
        if site is not None and site not in (("same-origin",) if write else ("same-origin", "none")):
            self._console_error(403, "forbidden_origin", "cross-site requests are refused")
            return False
        return True

    def _csrf_ok(self, session: dict) -> bool:
        ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        token = self.headers.get("X-Gojo-CSRF") or ""
        return (ctype == "application/json" and self.headers.get("X-Requested-With") == "gojo-console"
                and bool(token) and bool(session.get("csrf")) and _same(token, session["csrf"]))

    # -- / and /mcp: JSON for API callers, the console page for a signed-in browser -- #
    def _negotiate(self, kind: str) -> None:
        document = health_document if kind == "health" else catalog_document
        if not console_state()[0]:
            # Console off (auth off, remote bind, no bundle, --no-console): today's behaviour.
            if self._request_allowed():
                self._send_json(document() if kind == "health" else scrub(document()))
            return
        if not self._host_ok():
            self._send_status(403, "Host must be loopback on the gateway port")
            return
        origin = self.headers.get("Origin")
        if origin is not None and origin != self._own_origin():
            self._send_status(403, "Origin headers are not allowed")
            return
        authorization = self.headers.get("Authorization")
        if authorization is not None:
            try:
                expected = GATEWAY_TOKEN or _read_token() or ""
            except ConfigError:
                expected = ""
            if not expected or not _token_matches(authorization, expected):
                self._send_status(401, "Bearer token required")
                return
            self._console_json(document(), scrubbed=kind != "health")
            return
        wants_html = "text/html" in (self.headers.get("Accept") or "").lower()
        if self._session_fetch_ok() and self._console_session() is not None:
            if wants_html:
                self._console_send(200, CONSOLE_INDEX, "text/html; charset=utf-8")
            else:
                self._console_json(document())
            return
        if wants_html:
            self._console_send(401, CONSOLE_LOGIN_NEEDED_PAGE, "text/html; charset=utf-8")
            return
        self._send_status(401, "Bearer token required")

    # -- /_console/** --------------------------------------------------------- #
    def _console_get(self, path: str) -> None:
        if path.startswith(CONSOLE_API_PREFIX):
            self._console_api("GET", path[len(CONSOLE_API_PREFIX):])
            return
        if path == CONSOLE_LOGIN_PATH:
            self._console_login()
            return
        if not self._console_gate():
            return
        if path.startswith(CONSOLE_ASSET_PREFIX):
            asset = CONSOLE_ASSETS.get(path[len(CONSOLE_ASSET_PREFIX):])   # exact name, never a filesystem path
            if asset is not None:
                worker = CONSOLE_WORKER_RE.fullmatch(path[len(CONSOLE_ASSET_PREFIX):])
                self._console_send(200, asset[0], asset[1], cache=CONSOLE_ASSET_CACHE,
                                   security=CONSOLE_WORKER_HEADERS if worker else CONSOLE_SECURITY_HEADERS)
                return
        self._console_error(404, "not_found", "Not Found")

    def _console_login(self) -> None:
        """GET /_console/login?code=: gojo hands this URL to the OS opener, so the
        navigation arrives with Sec-Fetch-Site `none` (or none at all). Cross-site and
        same-site requests are refused BEFORE the code is looked at, so they never count
        as failed sign-ins. Needs auth on + a loopback bind, not the console bundle
        (dest artifacts works with --no-console)."""
        if not self._host_ok():
            self._console_error(403, "forbidden_origin", "Host must be loopback on the gateway port")
            return
        available, code, reason = sessions_state()
        if not available:
            self._console_error(403, code, reason)
            return
        origin = self.headers.get("Origin")
        if origin is not None and origin != self._own_origin():
            self._console_error(403, "forbidden_origin", "cross-origin requests are refused")
            return
        site = self.headers.get("Sec-Fetch-Site")
        if site is not None and site not in ("none", "same-origin"):
            self._console_error(403, "forbidden_origin", "sign-in links only work when gojo opens them")
            return
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        grant, problem = redeem_login_code((query.get("code") or [""])[0])
        if problem == "rate_limited":
            self._console_send(429, CONSOLE_LOGIN_LIMITED_PAGE, "text/html; charset=utf-8",
                               extra=(("Retry-After", str(LOGIN_BLOCK_SECONDS)),))
            return
        if grant is None:
            self._console_send(401, CONSOLE_LOGIN_INVALID_PAGE, "text/html; charset=utf-8")
            return
        log.info("browser session started (%s)", grant["dest"])
        if grant["dest"] == "artifacts":
            target = f"{ARTIFACTS_MOUNT}/{grant['workspace']}/" if grant["workspace"] else ARTIFACTS_MOUNT + "/"
        elif grant["dest"] == "docs":   # both checked when the code was made: URL-safe characters only
            target = "/#/docs" + (f"/{grant['workspace']}" if grant["workspace"] else "") + \
                (f"/repo/{grant['repository']}" if grant["repository"] else "")
        else:
            target = "/#csrf=" + grant["csrf"]
        self._console_send(200, login_bounce_page(target), "text/html; charset=utf-8",
                           extra=self._session_cookies(grant["sid"]))

    def _console_api(self, method: str, sub: str) -> None:
        write = method != "GET"
        if not self._console_gate(write):
            return
        found = self._console_session()
        if found is None:
            self._console_error(401, "unauthorized", "no console session; sign in with: gojo console open")
            return
        key, session = found
        body: object = {}
        if write:
            if not self._csrf_ok(session):
                self._console_error(403, "csrf", "missing or invalid CSRF headers")
                return
            if not take_write_slot(session):
                self._console_error(429, "rate_limited", "too many console changes; wait a minute")
                return
            try:
                body = self._json_body(CONSOLE_BODY_MAX)
            except _BodyError as exc:
                self.close_connection = True
                self._console_error(exc.status, "too_large" if exc.status == 413 else "bad_request", str(exc))
                return
            if not isinstance(body, dict):
                self._console_error(400, "bad_request", "the request body must be a JSON object")
                return
        parts = sub.split("/")
        try:
            self._console_route(method, parts, key, session, body)
        except ConsoleError as exc:
            self._console_error(exc.status, exc.code, exc.message)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception as exc:  # noqa: BLE001
            # A request that carried values logs the exception type only: a repr could quote one.
            detail = type(exc).__name__ if request_secret_values() else scrub(repr(exc))[:300]
            log.warning("console %s /%s failed: %s", method, console_route_shape(sub), detail)   # C26: shape only
            self._console_error(500, "internal", "internal error (see the gateway log)")
        finally:
            clear_request_secrets()

    def _console_route(self, method: str, parts: list[str], key: str, session: dict, body: dict) -> None:
        # C26: no reply quotes a client-chosen string unless it equals a known workspace,
        # route, catalog variable name or client id (the bridge vouches for those); replies
        # are scrubbed, so an echo would confirm a guessed stored value as `<redacted>`.
        def name(value: str) -> str:
            if not ROUTE_NAME_RE.fullmatch(value):
                raise ConsoleError(400, "bad_request", "invalid workspace or server name in the request path")
            return value

        if method == "GET":
            if parts == ["session"]:
                self._console_json(session_document(session))
            elif parts == ["overview"]:
                self._console_json(overview_document(run_bridge("overview")))
            elif parts[0] == "docs":
                self._console_docs(parts[1:])
            elif len(parts) == 2 and parts[0] == "workspaces":
                ws = name(parts[1])
                nonce = secrets.token_hex(32)
                doc = run_bridge("workspace", ws=ws, payload={"nonce": nonce})
                digests = doc.pop("env_digests", None)   # first: digests reach no reply, log or job
                self._console_json(workspace_document(ws, doc, nonce, digests))
            elif len(parts) == 2 and parts[0] == "jobs" and re.fullmatch(r"j_[0-9a-f]{8}", parts[1]):
                job = job_snapshot(parts[1])
                if job is None:
                    raise ConsoleError(404, "not_found", "no such job")
                self._console_json({"schema": 1, "job": job})
            else:
                raise ConsoleError(404, "not_found", "Not Found")
            return
        if parts == ["logout"]:
            end_session(key)
            self._console_json({"ok": True}, extra=(
                ("Set-Cookie", f"{CONSOLE_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"),))
            return
        if len(parts) < 3 or parts[0] != "workspaces":
            raise ConsoleError(404, "not_found", "Not Found")
        ws, rest = name(parts[1]), parts[2:]
        if rest == ["doctor"]:
            doctor = clean_doctor(run_bridge("doctor", ws=ws).get("doctor"))
            if doctor is None:
                raise ConsoleError(500, "internal", "gojo doctor returned no result")
            doctor = scrub(doctor)
            remember_doctor(ws, doctor)
            # Wrapped like the bridge op (Contract changes, 2026-12-22, ui; plan 3.3 had the bare object).
            self._console_json({"schema": 1, "doctor": doctor})
        elif rest == ["refresh"]:
            self._console_json({"schema": 1, "job": start_refresh_job(ws)}, 202)
        elif rest == ["env"]:
            # Before anything can relay or log: every incoming value joins this request's scrub set.
            if isinstance(body.get("set"), dict):
                add_request_secrets(body["set"].values())
            to_set, to_clear = parse_env_request(body)
            nonce = secrets.token_hex(32)
            try:
                doc = run_bridge("env-set", ws=ws, payload={"set": to_set, "clear": to_clear, "nonce": nonce})
            except ConsoleError as exc:
                if exc.code in ("timeout", "internal"):
                    mark_console_written([*to_set, *to_clear])   # the store may have changed: assume it did
                raise
            digests = doc.pop("env_digests", None)   # first: digests reach no reply, log or job
            remember_submitted_secrets(to_set.values())   # C15(a), C23: stored, so scrubbed for the process life
            mark_console_written([*to_set, *to_clear])
            self._console_json(env_set_document(ws, doc, nonce, digests))
            log.info("console env (workspace %s): set %s; cleared %s", ws,
                     ", ".join(sorted(to_set)) or "-", ", ".join(sorted(to_clear)) or "-")
        elif rest == ["mcp", "clients", "sync"]:
            doc = _CLIENTS_SYNC_DOC(run_bridge("clients-sync", ws=ws))
            self._console_json({"schema": 1, **doc})
        elif len(rest) == 4 and rest[0] == "mcp" and rest[2] == "clients":
            server, client = name(rest[1]), rest[3]
            if client not in CLIENT_IDS:
                raise ConsoleError(400, "bad_request", f"unknown client (one of: {', '.join(CLIENT_IDS)})")
            if not isinstance(body.get("enabled"), bool):
                raise ConsoleError(400, "bad_request", 'the body must be {"enabled": true|false}')
            doc = _CLIENT_SET_DOC(run_bridge("client-set", ws=ws, payload={
                "server": server, "client": client, "enabled": body["enabled"]}))
            self._console_json({"schema": 1, **doc})
        else:
            raise ConsoleError(404, "not_found", "Not Found")

    def _console_docs(self, parts: list[str]) -> None:
        """GET docs: the workspaces that have a docs folder now; docs/<ws>: its files; docs/<ws>/context|wiki/<path>
        and docs/<ws>/draft/<session>/<path>: one file. Names are looked up in the map, never used as paths."""
        known = docs_workspaces()
        if not parts:
            shown = sorted((n for n, d in known.items() if os.path.isdir(d.context) or os.path.isdir(d.wiki)), key=str.lower)
            self._console_json({"schema": 1, "workspaces": [{"name": n} for n in shown]}, scrubbed=False)
            return
        docs = known.get(parts[0])
        if docs is None:
            raise ConsoleError(404, "not_found", "no workspace with docs has that name")
        if len(parts) == 1:
            # Not _console_json: a long file list may pass its 1 MiB limit, and it has its own (DOCS_MAX_FILES).
            self._console_send(200, json.dumps(docs_document(parts[0], docs)).encode("utf-8"), "application/json")
            return
        area, rest = parts[1], parts[2:]
        root = {"context": docs.context, "wiki": docs.wiki}.get(area, "")
        if area == "draft" and rest:
            root, rest = docs.sessions[rest[0]].root if rest[0] in docs.sessions else "", rest[1:]
        try:
            path = _artifact_parts("/" + "/".join(rest), "") if root else None
            body = _docs_read(root, path) if path else None
        except UnicodeDecodeError:
            body = None
        except _BodyError as exc:
            raise ConsoleError(413, "too_large", str(exc)) from None
        if body is None:
            raise ConsoleError(404, "not_found", "no such document")
        if urllib.parse.urlsplit(self.path).query == "download":
            self._console_send(200, body, "application/octet-stream", security=DOCS_HEADERS, extra=(("Content-Disposition", "attachment"),))
            return
        problem = undrawable(path[-1], body)
        if problem:
            raise ConsoleError(422, "not_drawn", problem)
        self._console_send(200, body, _docs_type(path[-1]), security=DOCS_HEADERS)

    # -- POST /__control/* (Bearer only, even with client auth off) ------------ #
    def _control(self, path: str) -> None:
        if not self._request_allowed(shutdown=True):
            self.close_connection = True
            return
        try:
            body = self._json_body(CONSOLE_BODY_MAX)
        except _BodyError as exc:
            self.close_connection = True
            self._send_json({"error": {"code": "too_large" if exc.status == 413 else "bad_request",
                                       "message": str(exc)}}, exc.status)
            return
        if not isinstance(body, dict):
            self._send_json({"error": {"code": "bad_request", "message": "the body must be a JSON object"}}, 400)
            return
        if path == CONTROL_ARTIFACTS_PATH:
            try:
                mount = set_artifacts(body.get("enabled"), body.get("dir"), body.get("map"))
            except ValueError as exc:
                self._send_json({"error": {"code": "bad_request", "message": str(exc)}}, 400)
                return
            self._send_json({"artifacts": mount})
            return
        if path == CONTROL_CONSOLE_LOGIN_PATH:
            dest = body.get("dest", "console")
            workspace = body.get("workspace", "")
            repository = body.get("repository", "")
            if (set(body) - {"dest", "workspace", "repository"} or dest not in LOGIN_DESTS or not isinstance(workspace, str)
                    or ("workspace" in body and dest == "console")
                    or ("repository" in body and (dest != "docs" or not workspace or not isinstance(repository, str)
                                                  or not _DOCS_REPOSITORY_RE.fullmatch(repository)))):
                self._send_json({"error": {"code": "bad_request", "message":
                                           'the body is {}, {"dest": "console"|"artifacts"|"docs"}, '
                                           '{"dest": "artifacts"|"docs", "workspace": "<name>"} or '
                                           '{"dest": "docs", "workspace": "<name>", "repository": "<group>/<repo>"}'}}, 400)
                return
            enabled, code, reason = sessions_state() if dest == "artifacts" else console_state()
            if enabled and dest == "docs":
                if not DOCS_MAP:
                    enabled, code, reason = False, "not_found", "this gateway serves no docs"
                elif workspace and workspace not in docs_workspaces():   # only a known name, never a path
                    enabled, code, reason = False, "not_found", "this gateway knows no docs of that workspace"
            if enabled and dest == "artifacts":
                live = artifacts_mount()
                if live is None:
                    enabled, code, reason = False, "not_found", "no artifacts folder is mounted on this gateway"
                elif workspace and workspace not in (live.workspaces or {}):   # only a known name, never a path
                    enabled, code, reason = False, "not_found", "this gateway serves no artifacts for that workspace"
            if not enabled:
                self._send_json({"error": {"code": code, "message": reason}}, 403 if code == "auth_off" else 404)
                return
            login = mint_login_code(dest, workspace, repository)
            self._send_json({"code": login, "expires_in": CODE_TTL, "dest": dest,
                             "path": f"{CONSOLE_LOGIN_PATH}?code={login}"})
            return
        self._send_json({"error": {"code": "not_found", "message": "unknown control endpoint"}}, 404)

    def do_GET(self) -> None:
        path_only = self.path.split("?", 1)[0]
        # one mount per request, even if it changes meanwhile
        mount = artifacts_mount() if _is_artifacts_path(path_only) else None
        if mount is not None:
            if self._request_allowed(artifacts=True):
                self._serve_artifact(mount)
            return
        shared = _ORGANIZATION_PATH_RE.match(path_only)
        mount = artifacts_mount() if shared else None
        if shared and mount is not None and mount.workspaces is not None:
            if self._request_allowed(artifacts=True):
                self._serve_organization_artifact(mount, shared.group(1))
            return
        trimmed = path_only.rstrip("/")
        if trimmed == "":
            self._negotiate("health")
            return
        if trimmed == MOUNT_PREFIX:
            self._negotiate("catalog")
            return
        if path_only.startswith(CONSOLE_PREFIX + "/") or path_only == CONSOLE_PREFIX:
            self._console_get(path_only)
            return
        if not self._request_allowed():
            return
        if trimmed in MANIFEST_PATHS:
            self._send_manifest()
            return
        if self._send_route_refusal():
            return
        name = self._server_name()
        if name is None:
            self._send_status(404, "Not Found")
            return
        cfg = CATALOG[name]
        if is_http_upstream(cfg):
            self._proxy_http(name, cfg)
            return
        session = self._session_from_header(name)
        if session is None:
            self._send_status(404 if self.headers.get("Mcp-Session-Id") else 405,
                              "Unknown or expired session" if self.headers.get("Mcp-Session-Id") else "Method Not Allowed")
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.end_headers()
        try:
            while session.alive:
                try:
                    msg = session.inbound.get(timeout=15)
                except queue.Empty:
                    self.wfile.write(b": keep-alive\n\n")
                    self.wfile.flush()
                    continue
                self.wfile.write(f"data: {json.dumps(msg)}\n\n".encode("utf-8"))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_DELETE(self) -> None:
        if not self._request_allowed():
            return
        if self._send_route_refusal():
            return
        name = self._server_name()
        if name is not None and is_http_upstream(CATALOG[name]):
            self._proxy_http(name, CATALOG[name])
            return
        if name is None:
            self._send_status(404, "Not Found")
            return
        sid = self.headers.get("Mcp-Session-Id")
        if not sid:
            self._send_status(400, "Mcp-Session-Id required")
            return
        session = self._session_from_header(name)
        if session is None:
            self._send_status(404, "Unknown or expired session")
            return
        with SESSIONS_LOCK:
            SESSIONS.pop(session.id, None)
        session.close()
        self._send_status(200, "OK")

    def do_POST(self) -> None:
        path_only = self.path.split("?", 1)[0]
        if path_only.startswith(CONTROL_PREFIX):
            self._control(path_only)
            return
        if path_only.startswith(CONSOLE_API_PREFIX):
            self._console_api("POST", path_only[len(CONSOLE_API_PREFIX):])
            return
        if path_only.startswith(CONSOLE_PREFIX + "/"):
            if self._console_gate(write=True):
                self._console_error(404, "not_found", "Not Found")
            return
        if not self._request_allowed(shutdown=path_only == SHUTDOWN_PATH):
            return
        if path_only == SHUTDOWN_PATH:
            SHUTTING_DOWN.set()   # authorized: no new bridge from here on (stop_live_bridges kills the rest)
            self._send_status(200, "Shutting down")
            try:
                self.wfile.flush()
            except Exception:  # noqa: BLE001
                pass
            log.info("shutdown requested via control endpoint")

            def _die():
                time.sleep(0.2)
                try:
                    with SESSIONS_LOCK:
                        children = list(SESSIONS.values())
                    with WARM_LOCK:
                        children += [s for s in WARM.values() if s is not None]
                    for s in children:
                        try:
                            s.close()
                        except Exception:  # noqa: BLE001
                            pass
                except Exception:  # noqa: BLE001
                    pass
                stop_live_bridges()   # a console refresh must not outlive the gateway
                _remove_own_pidfile()
                os._exit(0)
            threading.Thread(target=_die, daemon=True).start()
            return

        name = self._server_name()
        if name is None:
            if not self._send_route_refusal():
                self._send_status(404, "Not Found")
            return
        cfg = CATALOG[name]
        try:
            raw = self._body()
        except _BodyError as exc:
            self._send_status(exc.status, str(exc))
            return
        if is_http_upstream(cfg):
            self._proxy_http(name, cfg, raw)
            return

        try:
            message = json.loads(raw) if raw else None
        except json.JSONDecodeError:
            self._send_json({"jsonrpc": "2.0", "id": None,
                             "error": {"code": -32700, "message": "Parse error"}}, 400)
            return
        if not isinstance(message, dict):
            self._send_json({"jsonrpc": "2.0", "id": None,
                             "error": {"code": -32600, "message": "Invalid Request"}}, 400)
            return
        if not valid_tool_call(message):
            self._send_json({"jsonrpc": "2.0", "id": message.get("id"),
                             "error": {"code": -32602, "message": "Invalid tools/call params"}}, 400)
            return

        sid = self.headers.get("Mcp-Session-Id")
        new_session = False
        if sid:
            session = _lookup_session(sid, name)
            if session is None:
                self._send_status(404, "Unknown, expired, or cross-route session")
                return
        else:
            if message.get("method") != "initialize" or message.get("id") is None:
                self._send_status(400, "initialize is required before using a stdio session")
                return
            try:
                session = _claim_warm(name) or _spawn_session(name, cfg)
                new_session = True
            except Exception as exc:  # noqa: BLE001
                log.warning("[%s] stdio spawn failed: %s", name, _redact(exc, _route_secret_values(cfg)))
                self._send_status(502, "could not start stdio server")
                return

        message = apply_tool_defaults(cfg, message)
        if not allowed_call(cfg, message):
            self._send_json({"jsonrpc": "2.0", "id": message.get("id"),
                             "error": {"code": -32601, "message": "tool not allowed by gateway policy"}})
            return

        if message.get("id") is None:
            try:
                session.notify(message)
            except (BrokenPipeError, ConnectionResetError, OSError):
                self._send_status(502, "stdio server is not writable")
                return
            self.send_response(202)
            self.send_header("Mcp-Session-Id", session.id)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        resp = session.request(message)
        session_ready = not new_session
        if message.get("method") == "initialize" and isinstance(resp, dict) and "result" in resp:
            if new_session:
                with SESSIONS_LOCK:
                    SESSIONS[session.id] = session
                session_ready = True
            ensure_auto_init(session, cfg)
        if new_session and not session_ready:
            # A rejected/failed initialize never publishes a usable session.
            session.close()
        resp = filter_tools(resp, set(cfg["allow_tools"])) if resp is not None and cfg.get("allow_tools") else resp
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        if session_ready:
            self.send_header("Mcp-Session-Id", session.id)
        body = b"" if resp is None else json.dumps(resp).encode("utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # -- streamable-HTTP upstream passthrough ------------------------------- #
    def _proxy_http(self, name: str, cfg: dict, raw: bytes | None = None) -> None:
        try:
            upstream = urllib.parse.urlsplit(str(cfg["url"]))
            if upstream.scheme.lower() not in ("http", "https") or not upstream.hostname:
                raise ValueError("upstream URL must use http or https")
            if upstream.username is not None or upstream.password is not None:
                raise ValueError("upstream URL must not contain credentials")
        except ValueError as exc:
            self._send_json({"jsonrpc": "2.0", "id": None,
                             "error": {"code": -32000, "message": str(exc)}}, 502)
            return
        headers = {"Accept": self.headers.get("Accept") or "application/json, text/event-stream"}
        for key in ("Content-Type", "Mcp-Session-Id", "Last-Event-ID"):
            if self.headers.get(key):
                headers[key] = self.headers[key]
        configured = upstream_headers(cfg)
        headers.update(configured)
        body = raw if raw is not None else (self._body() if self.command in ("POST", "PUT", "PATCH") else None)
        req = urllib.request.Request(cfg["url"], data=body, headers=headers, method=self.command)
        opener = urllib.request.build_opener(_SafeRedirectHandler(configured))
        try:
            resp = opener.open(req, timeout=REQUEST_TIMEOUT)
        except urllib.error.HTTPError as exc:
            resp = exc
        except Exception as exc:  # noqa: BLE001
            self._send_json({"jsonrpc": "2.0", "id": None,
                             "error": {"code": -32000, "message": f"upstream error: {exc}"}}, 502)
            return
        self.send_response(resp.status)
        for key, value in resp.headers.items():
            if key.lower() in ("content-length", "transfer-encoding", "connection"):
                continue
            self.send_header(key, value)
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            while True:
                chunk = resp.read(8192)
                if not chunk:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass


# --------------------------------------------------------------------------- #
# process control
# --------------------------------------------------------------------------- #
def _secure_log_open():
    fd = os.open(LOG_FILE, os.O_WRONLY | os.O_CREAT | os.O_APPEND | NO_FOLLOW, 0o600)
    if hasattr(os, "fchmod"):
        os.fchmod(fd, 0o600)
    else:
        os.chmod(LOG_FILE, 0o600)
    return os.fdopen(fd, "a", encoding="utf-8")


def _rotate_log_if_oversized() -> bool:
    try:
        fd = os.open(LOG_FILE, os.O_WRONLY | NO_FOLLOW)
    except FileNotFoundError:
        return False
    with os.fdopen(fd, "a", encoding="utf-8"):
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise OSError(f"gateway log is not a regular file: {LOG_FILE}")
        if info.st_size <= LOG_MAX_BYTES:
            return False
        if hasattr(os, "fchmod"):
            os.fchmod(fd, 0o600)
    # os.replace keeps exactly one generation and replaces a symlink at the
    # backup path itself rather than following it.
    os.replace(LOG_FILE, LOG_FILE + ".1")
    return True


class _RotatingLogStream:
    """Text stream that rotates after a write takes the log past its limit."""

    def __init__(self):
        self._lock = threading.Lock()
        self._file = None
        self._open()

    def _open(self):
        self._file = _secure_log_open()

    @property
    def closed(self):
        return self._file is None or self._file.closed

    @property
    def encoding(self):
        return "utf-8"

    def writable(self):
        return True

    def fileno(self):
        return self._file.fileno()

    def write(self, text):
        with self._lock:
            if self.closed:
                raise ValueError("write to closed gateway log")
            written = self._file.write(text)
            self._file.flush()
            if os.fstat(self._file.fileno()).st_size > LOG_MAX_BYTES:
                self._file.close()
                _rotate_log_if_oversized()
                self._open()
            return written

    def flush(self):
        with self._lock:
            if not self.closed:
                self._file.flush()

    def close(self):
        with self._lock:
            if not self.closed:
                self._file.close()


def _open_log_append():
    os.makedirs(LOG_DIR, exist_ok=True)
    _rotate_log_if_oversized()
    return _RotatingLogStream()


def _setup_logging() -> None:
    stream = _open_log_append()
    logging.basicConfig(stream=stream, level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")


def port_in_use(host: str | None = None, port: int | None = None) -> bool:
    # Defaults are read at call time: --host/--port change HOST/PORT after import.
    host = HOST if host is None else host
    port = PORT if port is None else port
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError:
        return False
    for family, kind, proto, _canon, address in infos:
        with socket.socket(family, kind, proto) as s:
            s.settimeout(0.5)
            if s.connect_ex(address) == 0:
                return True
    return False


def _process_start_time(pid: int) -> float | None:
    """Best-effort OS process start time, used to reject stale/reused PIDs."""
    try:
        if sys.platform.startswith("linux"):
            text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
            fields = text[text.rfind(")") + 2:].split()
            ticks = int(fields[19])
            boot = next(float(line.split()[1]) for line in Path("/proc/stat").read_text().splitlines()
                        if line.startswith("btime "))
            return boot + ticks / os.sysconf("SC_CLK_TCK")
        if os.name == "nt":
            out = subprocess.run(["powershell", "-NoProfile", "-Command",
                                  f"(Get-Process -Id {int(pid)}).StartTime.ToFileTime()"],
                                 capture_output=True, text=True, timeout=5, **_no_window_kwargs())
            value = int((out.stdout or "").strip())
            return (value - 116444736000000000) / 10_000_000 if value else None
        out = subprocess.run(["ps", "-o", "lstart=", "-p", str(int(pid))],
                             capture_output=True, text=True, timeout=5, **_no_window_kwargs())
        text = (out.stdout or "").strip()
        if not text:
            return None
        parsed = datetime.datetime.strptime(text, "%a %b %d %H:%M:%S %Y")
        return time.mktime(parsed.timetuple())
    except (OSError, ValueError, IndexError, StopIteration, subprocess.SubprocessError):
        return None


def _atomic_write_text(path: Path, text: str, mode: int = 0o600) -> None:
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        if hasattr(os, "fchmod"):
            os.fchmod(fd, mode)
        else:
            os.chmod(tmp, mode)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


def _write_pidfile() -> None:
    started = _process_start_time(os.getpid())
    if started is None:
        raise ConfigError("cannot determine gateway process start time; refusing to write a kill-capable pidfile")
    record = {"pid": os.getpid(), "started": started, "token": GATEWAY_TOKEN}
    _atomic_write_text(Path(PID_FILE), json.dumps(record) + "\n", 0o600)


def _read_pidfile() -> dict | None:
    try:
        fd = os.open(PID_FILE, os.O_RDONLY | NO_FOLLOW | NONBLOCK)
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            info = os.fstat(fh.fileno())
            _validate_private_file(info, Path(PID_FILE), "gateway pidfile")
            if info.st_size > 8192:
                return None
            record = json.load(fh)
        return record if isinstance(record, dict) else None
    except (OSError, ValueError, ConfigError, json.JSONDecodeError):
        return None


def _verified_pid(record: dict | None, token: str | None) -> int | None:
    if not record or not token:
        return None
    try:
        pid = int(record["pid"])
        started = float(record["started"])
        recorded_token = str(record["token"])
    except (KeyError, TypeError, ValueError):
        return None
    if pid <= 0 or not secrets.compare_digest(recorded_token, token):
        return None
    current_start = _process_start_time(pid)
    return pid if current_start is not None and abs(current_start - started) <= 2.0 else None


def _remove_own_pidfile() -> None:
    record = _read_pidfile()
    if record and record.get("pid") == os.getpid() and secrets.compare_digest(str(record.get("token", "")), GATEWAY_TOKEN):
        try:
            os.remove(PID_FILE)
        except OSError:
            pass


def _kill_pid(pid: int) -> None:
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(pid), "/F", "/T"], capture_output=True)
        else:
            os.kill(pid, 15)
    except Exception as exc:  # noqa: BLE001
        log.info("failed to kill pid %s: %s", pid, exc)


def stop_running(timeout: float = 6.0) -> bool:
    if not port_in_use():
        return True
    try:
        token = _read_token()
    except ConfigError:
        token = None
    try:
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        req = urllib.request.Request(f"{_gateway_base()}{SHUTDOWN_PATH}", method="POST", headers=headers)
        urllib.request.urlopen(req, timeout=2)
    except Exception:  # noqa: BLE001
        pass
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not port_in_use():
            return True
        time.sleep(0.2)
    pid = _verified_pid(_read_pidfile(), token)
    if pid:
        _kill_pid(pid)
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not port_in_use():
            return True
        time.sleep(0.2)
    return not port_in_use()


def run_server() -> None:
    global GATEWAY_TOKEN
    if REQUIRE_TOKEN_ERROR:
        fail(REQUIRE_TOKEN_ERROR)
    if HOST.lower() not in LOOPBACK_HOSTS and not ALLOW_REMOTE:
        fail("refusing to bind a non-loopback host; set GOJO_MCP_ALLOW_REMOTE=1 to opt in")
    overridden = _enforce_host_policy()
    _setup_logging()
    if overridden:
        log.warning(overridden)
    if not REQUIRE_TOKEN:
        log.warning("client Bearer auth is DISABLED (GOJO_MCP_REQUIRE_TOKEN=0): any local process can call every route; "
                    "unset it to require the gateway token")
    try:
        GATEWAY_TOKEN = _ensure_token()
        server_class = ThreadingHTTPServer
        if ":" in HOST:
            class IPv6ThreadingHTTPServer(ThreadingHTTPServer):
                address_family = socket.AF_INET6
            server_class = IPv6ThreadingHTTPServer
        httpd = server_class((HOST, PORT), Handler)
    except OSError as exc:
        log.info("could not bind %s:%s (%s); assuming already running", HOST, PORT, exc)
        return
    except ConfigError as exc:
        fail(str(exc))
    httpd.daemon_threads = True
    try:
        _write_pidfile()
    except (OSError, ConfigError) as exc:
        httpd.server_close()
        fail(str(exc))
    threading.Thread(target=_reap_idle_sessions, daemon=True).start()
    if PREWARM_STDIO:
        prewarm_all()
    if any(c.get("auth") == "google-adc" or c.get("google_auth") for c in CATALOG.values()):
        threading.Thread(target=google_access_token, daemon=True).start()
    if os.name != "nt" and threading.current_thread() is threading.main_thread():
        def _on_sigterm(signum, _frame):
            stop_live_bridges()
            signal.signal(signum, signal.SIG_DFL)
            os.kill(os.getpid(), signum)   # then end exactly as an unhandled SIGTERM would
        signal.signal(signal.SIGTERM, _on_sigterm)
    global STARTED_AT
    STARTED_AT = time.time()
    for warning in STARTUP_WARNINGS:
        log.warning(warning)
    enabled, _code, reason = console_state()
    log.info("gojo-mcp listening on http://%s:%s (routes: %s%s; console: %s)", HOST, PORT,
             ", ".join(sorted(CATALOG)) or "none", "; --no-mcp-routes" if NO_MCP_ROUTES else "",
             "/" if enabled else reason)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        _remove_own_pidfile()


def launch_detached(args) -> None:
    out = _open_log_append()
    argv = [sys.executable, os.path.abspath(__file__), "--serve", "--log-dir", LOG_DIR, "--port", str(PORT),
            "--host", HOST]
    for catalog in args.catalog:
        argv += ["--catalog", catalog]
    for alias in args.route_alias or []:
        argv += ["--route-alias", alias]
    for flag, value in (("--package-dir", args.package_dir), ("--bundle-cache", BUNDLE_CACHE),
                        ("--env-file", args.env_file), ("--token-file", TOKEN_FILE),
                        ("--manifest", MANIFEST_FILE), ("--artifacts", ARTIFACTS_DIR),
                        ("--artifacts-map", ARTIFACTS_MAP), ("--docs-map", DOCS_MAP),
                        ("--console-dir", getattr(args, "console_dir", "")),
                        ("--console-bridge-file", os.path.abspath(args.console_bridge_file)
                         if getattr(args, "console_bridge_file", "") else "")):
        if value:
            argv += [flag, value]
    for selection in args.routes or []:
        argv += ["--routes", selection]
    if args.no_env_file:
        argv.append("--no-env-file")
    if args.no_sync_clients:
        argv.append("--no-sync-clients")
    if getattr(args, "no_mcp_routes", False):
        argv.append("--no-mcp-routes")
    if getattr(args, "no_console", False):
        argv.append("--no-console")
    kwargs = {"stdin": subprocess.DEVNULL, "stdout": out, "stderr": out}
    if os.name == "nt":
        kwargs["creationflags"] = 0x00000008 | 0x00000200 | 0x00080000
    else:
        kwargs["start_new_session"] = True
    try:
        subprocess.Popen(argv, **kwargs)
    finally:
        out.close()


# --------------------------------------------------------------------------- #
# client config sync (Cursor / Claude Desktop by default; hooks may extend)
# --------------------------------------------------------------------------- #
def _entry_url(name: str, url: str) -> dict:
    entry = {"url": url}
    if REQUIRE_TOKEN:
        entry["headers"] = {"Authorization": f"Bearer {_ensure_token()}"}
    return entry


# Claude Code reads headers from a command, so .mcp.json never holds the token.
# The helper's command line always names the token file by absolute path.
HEADER_HELPER_MARK = "mcp token --header-json --token-file"


def _entry_code(url: str, helper: str) -> dict:
    entry = {"type": "http", "url": url}
    if REQUIRE_TOKEN:
        entry["headersHelper"] = helper
    return entry


def _entry_mcp_remote(name: str, url: str) -> dict:
    args = ["-y", MCP_REMOTE_PACKAGE]
    if REQUIRE_TOKEN:
        args += ["--header", f"Authorization: Bearer {_ensure_token()}"]
    args.append(url)
    if os.name == "nt":
        return {"command": "cmd", "args": ["/c", "npx", *args]}
    return {"command": "npx", "args": args}


def _claude_desktop_config_path() -> str | None:
    home = os.path.expanduser("~")
    if os.name == "nt":
        base = os.environ.get("APPDATA", os.path.join(home, "AppData", "Roaming"))
        return os.path.join(base, "Claude", "claude_desktop_config.json")
    if sys.platform == "darwin":
        return os.path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
    base = os.environ.get("XDG_CONFIG_HOME", os.path.join(home, ".config"))
    return os.path.join(base, "Claude", "claude_desktop_config.json")


def _codex_config_path() -> str:
    home = os.environ.get("CODEX_HOME") or os.path.join(os.path.expanduser("~"), ".codex")
    return os.path.join(home, "config.toml")


def _client_targets() -> list:
    hook = _hook("client_targets")
    if callable(hook):
        return list(hook() or [])
    home = os.path.expanduser("~")
    targets = [(os.path.join(home, ".cursor", "mcp.json"), "url", True)]
    desktop = _claude_desktop_config_path()
    if desktop:
        targets.append((desktop, "mcp-remote", False))
    return targets


def _read_client_config(path: Path) -> tuple[dict, int]:
    if path.is_symlink():
        raise ValueError("config is a symbolic link; left untouched")
    fd = os.open(path, os.O_RDONLY | NO_FOLLOW | NONBLOCK)
    with os.fdopen(fd, "r", encoding="utf-8-sig") as fh:
        info = os.fstat(fh.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("config is not a regular file; left untouched")
        data = json.load(fh)
        mode = stat.S_IMODE(info.st_mode)
    if not isinstance(data, dict):
        raise ValueError("expected a JSON object; left untouched")
    return data, mode


def _write_client_backup(source: Path, backup: Path, mode: int) -> None:
    try:
        info = os.lstat(backup)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("client config backup is not a regular file; left untouched")
    except FileNotFoundError:
        pass
    fd = os.open(source, os.O_RDONLY | NO_FOLLOW | NONBLOCK)
    with os.fdopen(fd, "rb") as src:
        if not stat.S_ISREG(os.fstat(src.fileno()).st_mode):
            raise ValueError("client config is not a regular file; left untouched")
        tmp_fd, tmp = tempfile.mkstemp(prefix=f".{backup.name}.", dir=backup.parent)
        try:
            if hasattr(os, "fchmod"):
                os.fchmod(tmp_fd, mode)
            else:
                os.chmod(tmp, mode)
            with os.fdopen(tmp_fd, "wb") as dst:
                shutil.copyfileobj(src, dst)
                dst.flush()
                os.fsync(dst.fileno())
            os.replace(tmp, backup)
        finally:
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass


def _write_client_config(path: Path, data: dict, mode: int | None, backup: bool = False,
                         secret: bool | None = None) -> None:
    """Write a client config; `secret` (default: whenever auth is on) forces mode 0600."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise ValueError("config is a symbolic link; left untouched")
    if secret is None:
        secret = REQUIRE_TOKEN
    if mode is None:
        mode = 0o600 if secret else 0o644
    if secret:
        mode = 0o600
    if backup and os.path.exists(path):
        _write_client_backup(path, Path(str(path) + ".bak"), mode)
    _atomic_write_text(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n", mode)


def _gateway_owned_entry(name: str, kind: str, entry: object) -> bool:
    """Recognize our own legacy entries so security updates are not 'conflicts'."""
    if not isinstance(entry, dict):
        return False
    if kind == "url":
        value = entry.get("url")
    else:
        args = entry.get("args")
        if not isinstance(args, list) or not any(
                arg == "mcp-remote" or (isinstance(arg, str) and arg.startswith("mcp-remote@")) for arg in args):
            return False
        value = next((arg for arg in reversed(args) if isinstance(arg, str) and arg.startswith("http")), None)
    if not isinstance(value, str):
        return False
    try:
        parsed = urllib.parse.urlsplit(value)
        path = parsed.path.rstrip("/")
        # Any loopback port: a standalone gateway moved to another port still owns its entries.
        return (parsed.scheme == "http" and parsed.hostname in LOOPBACK_HOSTS
                and (path == f"{MOUNT_PREFIX}/{name}" or _gojo_profile_route_path(path, name)))
    except ValueError:
        return False


def _sync_one_config(path: str, kind: str, create_if_missing: bool) -> None:
    target = Path(path)
    try:
        data, mode = _read_client_config(target)
    except FileNotFoundError:
        if not create_if_missing or not target.parent.is_dir():
            return
        data, mode = {}, None
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        log.warning("client config %s is unusable, leaving it untouched: %s", path, exc)
        return
    if not isinstance(data.get("mcpServers", {}), dict):
        log.warning("client config %s has invalid mcpServers, leaving it untouched", path)
        return
    servers = data.get("mcpServers", {})
    render = _entry_url if kind == "url" else _entry_mcp_remote
    changed = False
    for name in CATALOG:
        desired = render(name, route_url(name))
        if name not in servers:
            servers[name] = desired
            changed = True
        elif servers[name] != desired:
            if _gateway_owned_entry(name, kind, servers[name]):
                servers[name] = desired
                changed = True
            else:
                log.warning("client config %s keeps conflicting route %s", path, name)
    if REQUIRE_TOKEN and mode is not None and mode != 0o600:
        changed = True  # rewrite even an idempotent config to protect its bearer
    if not changed:
        return
    data["mcpServers"] = servers
    _write_client_config(target, data, mode, backup=True)
    log.info("synced MCP routes into %s", path)


def _read_codex_config(path: Path) -> tuple[str, dict, dict, int]:
    """Read Codex TOML without following links or blocking on special files."""
    import tomllib
    if path.is_symlink():
        raise ValueError("config is a symbolic link; left untouched")
    fd = os.open(path, os.O_RDONLY | NO_FOLLOW | NONBLOCK)
    with os.fdopen(fd, "r", encoding="utf-8-sig") as fh:
        info = os.fstat(fh.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("config is not a regular file; left untouched")
        text = fh.read()
        mode = stat.S_IMODE(info.st_mode)
    data = tomllib.loads(text)
    servers = data.get("mcp_servers", {})
    if not isinstance(servers, dict) or any(not isinstance(entry, dict) for entry in servers.values()):
        raise ValueError("expected mcp_servers to contain TOML tables; left untouched")
    return text, data, servers, mode


def _codex_client_definition(entry: dict) -> dict:
    """Translate Codex's TOML keys to the client-definition shape used by mcp move."""
    out = {}
    for key in ("url", "command", "args", "env", "cwd"):
        if key in entry:
            out[key] = entry[key]
    headers = dict(entry.get("http_headers") or {})
    for header, variable in (entry.get("env_http_headers") or {}).items():
        if isinstance(variable, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", variable):
            headers[header] = "${" + variable + "}"
    if isinstance(entry.get("bearer_token_env_var"), str):
        headers["Authorization"] = "Bearer ${" + entry["bearer_token_env_var"] + "}"
    if headers:
        out["headers"] = headers
    return out


CODEX_FOREIGN_KEYS = ("bearer_token_env_var", "http_headers", "env_http_headers", "command", "args", "env", "cwd")


def _insert_codex_bearer(text: str, data: dict, name: str) -> str:
    """Add the token variable to gojo's own standalone [mcp_servers.<name>] table, keeping every other byte."""
    import copy
    import tomllib
    lines = text.splitlines(keepends=True)
    at = [i for i, line in enumerate(lines) if _codex_header_path(line) == ["mcp_servers", name]]
    if len(at) != 1:
        raise ValueError(f"Codex route {name} is not a standalone table")
    index = at[0]
    if not lines[index].endswith("\n"):
        lines[index] += "\n"
    lines.insert(index + 1, f"bearer_token_env_var = {json.dumps(CODEX_TOKEN_ENV)}\n")
    candidate = "".join(lines)
    expected = copy.deepcopy(data)
    expected["mcp_servers"][name]["bearer_token_env_var"] = CODEX_TOKEN_ENV
    if tomllib.loads(candidate) != expected:
        raise ValueError(f"Codex route {name} would change more than its token variable")
    return candidate


def _remove_codex_bearer(text: str, data: dict, name: str) -> str:
    """Drop the generated `bearer_token_env_var = "GOJO_MCP_GATEWAY_TOKEN"` line of gojo's own table."""
    import copy
    import tomllib
    lines = text.splitlines(keepends=True)
    at = [i for i, line in enumerate(lines) if _codex_header_path(line) == ["mcp_servers", name]]
    if len(at) != 1:
        raise ValueError(f"Codex route {name} is not a standalone table")
    line_re = re.compile(r'^\s*bearer_token_env_var\s*=\s*"' + re.escape(CODEX_TOKEN_ENV) + r'"\s*(#.*)?$')
    found = []
    for i in range(at[0] + 1, len(lines)):
        if re.match(r"^\s*\[", lines[i]):
            break
        if line_re.match(lines[i].rstrip("\r\n")):
            found.append(i)
    if len(found) != 1:
        raise ValueError(f"Codex route {name} token variable is not a standalone line")
    del lines[found[0]]
    candidate = "".join(lines)
    expected = copy.deepcopy(data)
    del expected["mcp_servers"][name]["bearer_token_env_var"]
    if tomllib.loads(candidate) != expected:
        raise ValueError(f"Codex route {name} would change more than its token variable")
    return candidate


_CODEX_URL_LINE = re.compile(r"""^(\s*url\s*=\s*)("(?:[^"\\]|\\.)*"|'[^']*')(\s*(?:#.*)?)$""")


def _rewrite_codex_url(text: str, data: dict, name: str, url: str) -> str:
    """Point gojo's own standalone [mcp_servers.<name>] table at `url`, changing only that value.

    The table must have exactly one plain `url = "..."` (or '...') line; its
    indentation and trailing comment are kept. The result must parse to `data`
    with only this url changed, or the route is left untouched (ValueError).
    """
    import copy
    import tomllib
    lines = text.splitlines(keepends=True)
    at = [i for i, line in enumerate(lines) if _codex_header_path(line) == ["mcp_servers", name]]
    if len(at) != 1:
        raise ValueError(f"Codex route {name} is not a standalone table")
    found = []
    for i in range(at[0] + 1, len(lines)):
        if re.match(r"^\s*\[", lines[i]):
            break
        if _CODEX_URL_LINE.match(lines[i].rstrip("\r\n")):
            found.append(i)
    if len(found) != 1:
        raise ValueError(f"Codex route {name} url is not a standalone line")
    line = lines[found[0]]
    body = line.rstrip("\r\n")
    match = _CODEX_URL_LINE.match(body)
    lines[found[0]] = match.group(1) + json.dumps(url, ensure_ascii=False) + match.group(3) + line[len(body):]
    candidate = "".join(lines)
    expected = copy.deepcopy(data)
    expected["mcp_servers"][name]["url"] = url
    if tomllib.loads(candidate) != expected:
        raise ValueError(f"Codex route {name} would change more than its url")
    return candidate


def _sync_codex_config(path: Path, base: str, names: list[str], profile: str = "") -> tuple[int, list[str]]:
    """(tables added or upgraded, conflicts); see _sync_codex_tables."""
    added, upgraded, conflicts = _sync_codex_tables(path, base, names, profile)
    return added + upgraded, conflicts


def _sync_codex_tables(path: Path, base: str, names: list[str], profile: str = "") -> tuple[int, int, list[str]]:
    """Append missing Codex tables and upgrade gojo's own in place; (added, upgraded, conflicts).

    Every existing byte is kept except, in a table gojo wrote (any of its URL
    forms, at most its own token variable, no other auth key): the `url` value
    moves to the current form, and the generated `bearer_token_env_var` line is
    added when auth is on or removed when auth is opted out. Codex options such
    as enabled and startup_timeout_sec stay. A user's own variable name or any
    other auth key makes the route a conflict. config.toml.bak (same mode)
    holds the previous file whenever a table changes in place.
    """
    import copy
    try:
        text, data, servers, mode = _read_codex_config(path)
    except FileNotFoundError:
        text, data, servers, mode = "", {}, {}, None
    owned = lambda route: (lambda url: _owned_route_url(base, route, url))  # noqa: E731
    additions = []
    planned = []   # (name, desired url, bearer: "add" | "remove" | None, url changes)
    conflicts = []
    for name in names:
        desired = {"url": f"{base}{route_path(name, profile)}"}
        if REQUIRE_TOKEN:
            desired["bearer_token_env_var"] = CODEX_TOKEN_ENV
        if name in servers:
            existing = servers[name]
            if _codex_entry_owned(existing, owned(name)):
                change_url = existing.get("url") != desired["url"]
                bearer = ("add" if REQUIRE_TOKEN and "bearer_token_env_var" not in existing
                          else "remove" if not REQUIRE_TOKEN and "bearer_token_env_var" in existing else None)
                if change_url or bearer:
                    planned.append((name, desired["url"], bearer, change_url))
                continue
            # Not in gojo's shape: fine as long as gojo's URL and auth reference match.
            if any(existing.get(key) != value for key, value in desired.items()):
                conflicts.append(name)
            continue
        # JSON strings are also TOML basic strings. Quoting the key handles
        # every route character accepted by the client-sync argument parser.
        table = f"[mcp_servers.{json.dumps(name, ensure_ascii=False)}]\n"
        table += f"url = {json.dumps(desired['url'], ensure_ascii=False)}\n"
        if REQUIRE_TOKEN:
            table += f"bearer_token_env_var = {json.dumps(CODEX_TOKEN_ENV)}\n"
        additions.append(table)
    rendered = text
    changed = []
    for name, url, bearer, change_url in planned:
        # One route at a time, on copies: a step that fails leaves this route untouched.
        candidate, expected = rendered, copy.deepcopy(data)
        try:
            if change_url:
                candidate = _rewrite_codex_url(candidate, expected, name, url)
                expected["mcp_servers"][name]["url"] = url   # the bearer helpers compare against this
            if bearer == "add":
                candidate = _insert_codex_bearer(candidate, expected, name)
                expected["mcp_servers"][name]["bearer_token_env_var"] = CODEX_TOKEN_ENV
            elif bearer == "remove":
                candidate = _remove_codex_bearer(candidate, expected, name)
                del expected["mcp_servers"][name]["bearer_token_env_var"]
        except (ImportError, ValueError):
            conflicts.append(name)
            continue
        rendered, data = candidate, expected
        changed.append(name)
    if not additions and not changed:
        return 0, 0, conflicts
    if additions:
        if rendered and not rendered.endswith("\n"):
            rendered += "\n"
        if rendered.strip():
            rendered += "\n"
        rendered += "\n".join(additions)
    try:
        import tomllib
        parsed = tomllib.loads(rendered)
    except (ImportError, ValueError) as exc:
        raise ValueError(f"could not append Codex MCP tables safely: {exc}; left untouched") from exc
    tables = parsed.get("mcp_servers", {})
    if any(name not in tables for name in names if name not in conflicts):
        raise ValueError("Codex MCP tables would not be distinct; left untouched")
    if any(tables.get(name) != data["mcp_servers"][name] for name in changed):
        raise ValueError("Codex MCP tables would not upgrade cleanly; left untouched")
    path.parent.mkdir(parents=True, exist_ok=True)
    if changed and mode is not None:
        _write_client_backup(path, Path(str(path) + ".bak"), mode)
    _atomic_write_text(path, rendered, mode if mode is not None else 0o644)
    return len(additions), len(changed), conflicts


def _codex_header_path(line: str) -> list[str] | None:
    """Parse one TOML table header into its key path (or None)."""
    import tomllib
    if not re.match(r"^\s*\[[^\[]", line):
        return None
    try:
        value = tomllib.loads(line)
    except ValueError:
        return None
    path = []
    while isinstance(value, dict) and len(value) == 1:
        key, value = next(iter(value.items()))
        path.append(key)
        if value == {}:
            return path
    return None


def _remove_codex_route(path: Path, name: str) -> None:
    """Remove one standard [mcp_servers.<name>] table, including child tables."""
    import copy
    text, data, servers, mode = _read_codex_config(path)
    if name not in servers:
        return
    expected = copy.deepcopy(data)
    del expected["mcp_servers"][name]
    lines = text.splitlines(keepends=True)
    headers = [(i, _codex_header_path(line)) for i, line in enumerate(lines)]
    headers = [(i, value) for i, value in headers if value is not None]
    import tomllib
    for start, key_path in headers:
        if key_path != ["mcp_servers", name]:
            continue
        ends = [i for i, _ in headers if i > start] + [len(lines)]
        for end in ends:
            candidate = "".join(lines[:start] + lines[end:])
            try:
                actual = tomllib.loads(candidate)
                actual.setdefault("mcp_servers", {})
                if actual == expected:
                    _atomic_write_text(path, candidate, mode)
                    return
            except ValueError:
                pass
    raise ValueError(f"Codex route {name} is not a standalone table; left untouched")

def _gojo_profile_route_path(path: str, name: str) -> bool:
    """True for /profile/<q>/mcp/<name>, with q any valid profile name (not only the served one)."""
    parts = path.split("/")
    return (len(parts) == 5 and not parts[0] and parts[1] == "profile" and parts[3] == MOUNT_PREFIX[1:]
            and parts[4] == name and PROFILE_URL_RE.fullmatch(parts[2]) is not None)


def _owned_route_url(base: str, name: str, url: object) -> bool:
    """A URL gojo may have written for this route at this gateway, in any of its forms.

    Exactly {base}/<name>, {base}/mcp/<name> or {base}/profile/<q>/mcp/<name>,
    where q is any profile: a profile switch upgrades entries instead of
    leaving permanent conflicts in the machine-wide clients.
    """
    if not isinstance(url, str) or not url.startswith(base + "/"):
        return False
    path = url[len(base):]
    return path in (f"/{name}", f"{MOUNT_PREFIX}/{name}") or _gojo_profile_route_path(path, name)


def _url_matcher(route):
    """A predicate from a URL, a set of URLs or a predicate."""
    if callable(route):
        return route
    accepted = {route} if isinstance(route, str) else set(route)
    return lambda url: url in accepted


def _codex_entry_owned(entry: object, accepted) -> bool:
    """gojo's own Codex table: its URL (any form) and at most gojo's token variable; user options may remain."""
    matches = _url_matcher(accepted)
    return (isinstance(entry, dict) and matches(entry.get("url"))
            and entry.get("bearer_token_env_var", CODEX_TOKEN_ENV) == CODEX_TOKEN_ENV
            and not any(key in entry for key in CODEX_FOREIGN_KEYS if key != "bearer_token_env_var"))


def _remove_codex_owned(path: Path, base: str, names: list[str]) -> tuple[int, list[str]]:
    """Remove gojo's own Codex tables for `names`; (removed, kept as not gojo's)."""
    if not names:
        return 0, []
    try:
        _text, _data, servers, _mode = _read_codex_config(path)
    except FileNotFoundError:
        return 0, []
    removed, kept = 0, []
    for name in names:
        if name not in servers:
            continue
        if not _codex_entry_owned(servers[name], lambda url, route=name: _owned_route_url(base, route, url)):
            kept.append(name)
            continue
        _remove_codex_route(path, name)
        removed += 1
    return removed, kept


def _legacy_entry_owned(kind: str, entry: object, route) -> bool:
    """True only for an entry of exactly the shape a gojo wrote for this route.

    `route` is the URL, a set of URLs, or a predicate over URLs that gojo may
    have written (every form: /<name>, /mcp/<name> and /profile/<q>/mcp/<name>,
    so switching the URL style or the profile upgrades entries instead of
    reporting conflicts). Anything else (extra keys, another URL, a foreign
    command, a user's own headers) is the user's and is never rewritten or removed.
    """
    accepted = _url_matcher(route)
    if not isinstance(entry, dict):
        return False
    keys = set(entry)
    if kind == "code":
        if not keys <= {"type", "url", "headersHelper", "headers"} or entry.get("type") != "http" \
                or not accepted(entry.get("url")):
            return False
        helper = entry.get("headersHelper")
        if "headers" in entry:
            # only the literal bearer an earlier gojo could have written; any other header is the user's
            headers = entry["headers"]
            return (helper is None and isinstance(headers, dict) and set(headers) == {"Authorization"}
                    and isinstance(headers["Authorization"], str)
                    and re.fullmatch(r"Bearer \S+", headers["Authorization"]) is not None)
        return helper is None or (isinstance(helper, str) and HEADER_HELPER_MARK in helper)
    if kind == "url":
        if not keys <= {"url", "headers"} or not accepted(entry.get("url")):
            return False
        if "headers" not in entry:
            return True
        headers = entry["headers"]
        return (isinstance(headers, dict) and set(headers) == {"Authorization"}
                and isinstance(headers["Authorization"], str)
                and re.fullmatch(r"Bearer \S+", headers["Authorization"]) is not None)
    if keys != {"command", "args"}:
        return False
    args = entry["args"]
    if not isinstance(args, list) or not all(isinstance(arg, str) for arg in args):
        return False
    head = {"npx": ["-y"], "cmd": ["/c", "npx", "-y"]}.get(entry["command"])
    if head is None or args[:len(head)] != head:
        return False
    rest = args[len(head):]
    if not rest or not (rest[0] == "mcp-remote" or rest[0].startswith("mcp-remote@")):
        return False
    tail = rest[1:]
    if len(tail) == 1 and accepted(tail[0]):
        return True
    return (len(tail) == 3 and tail[0] == "--header" and accepted(tail[2])
            and re.fullmatch(r"Authorization: Bearer \S+", tail[1]) is not None)


def sync_workspace_clients(workspace: Path, base: str, names: list[str] | None, skip_code: bool = False,
                           code_helper: str = "", enable: dict | None = None, disable: dict | None = None,
                           code_urls: str = "profile", profile: str = "") -> int:
    """Configure the standard clients without launching a gateway or a profile hook.

    With auth on, Cursor and Claude Desktop keep their 0600 literal-token entries,
    Codex gets bearer_token_env_var and Claude Code gets a `headersHelper`
    command (`code_helper`) so .mcp.json never holds the token. Entries gojo
    itself wrote earlier (any URL form, any profile) are upgraded in place;
    every other entry is kept.

    Per client: `names` is the default route set for every client;
    `enable` {client id: [names]} replaces one client's set; `disable`
    {client id: [names]} removes gojo's own entries of those names from that
    client (and drops them from its default set). With names=None only the
    clients named in enable/disable are touched.

    URLs: /profile/<profile>/mcp/<name> when `profile` is set, else
    /mcp/<name>. `code_urls` picks Claude Code's form: "profile" (that same
    canonical form), "mcp" (/mcp/<name> always) or "legacy" (the deprecated
    /<name>, never for a reserved name).
    """
    enable, disable = dict(enable or {}), dict(disable or {})
    from urllib.parse import urlsplit

    try:
        url = urlsplit(base)
        port = url.port
    except ValueError:
        fail("invalid loopback gateway URL")
    if (url.scheme != "http" or url.hostname not in ("127.0.0.1", "localhost", "::1")
            or url.username is not None or url.password is not None
            or url.path not in ("", "/") or url.query or url.fragment):
        fail("client sync requires a loopback HTTP gateway URL without credentials or a path")
    host = "[::1]" if url.hostname == "::1" else url.hostname
    base = f"http://{host}{f':{port}' if port is not None else ''}"
    if profile and not PROFILE_URL_RE.fullmatch(profile):
        fail("invalid --profile-name value")
    if code_urls not in ("profile", "mcp", "legacy"):
        fail("invalid Claude Code URL style")
    owned = lambda route: (lambda value: _owned_route_url(base, route, value))  # noqa: E731
    desktop = Path(_claude_desktop_config_path())
    paths = {"claude-code": workspace / ".mcp.json", "cursor": Path.home() / ".cursor" / "mcp.json",
             "claude-desktop": desktop, "codex": Path(_codex_config_path())}
    failures = 0
    if REQUIRE_TOKEN:
        try:
            _ensure_token()  # the helper and the clients read this file; create it before pointing at it
        except (OSError, ConfigError) as exc:
            print(f"could not prepare the gateway token: {exc}")
            return 1
    for client_id in CLIENT_IDS:
        label, path, kind = CLIENT_LABELS[client_id], paths[client_id], CLIENT_KINDS[client_id]
        if names is None and client_id not in enable and client_id not in disable:
            continue
        removing = sorted(set(disable.get(client_id, [])))
        wanted = sorted(set(enable[client_id]) if client_id in enable else set(names or []) - set(removing))
        if kind == "code" and skip_code:
            continue
        if kind == "code" and REQUIRE_TOKEN and not code_helper and wanted:
            failures += 1
            print(f"{label}: could not configure {path}: gateway auth is on but no header helper command was supplied")
            continue
        counts = lambda added, upgraded=0, removed=0: f"{added} added" + (  # noqa: E731
            f", {upgraded} upgraded" if upgraded else "") + (f", {removed} removed" if removed else "")
        try:
            if kind == "codex":
                added, upgraded, conflicts = _sync_codex_tables(path, base, wanted, profile) if wanted else (0, 0, [])
                removed, kept = _remove_codex_owned(path, base, removing)
                print(f"{label}: {len(wanted) - len(conflicts)}/{len(wanted)} routes configured "
                      f"({counts(added, upgraded, removed)}) — {path}")
                if REQUIRE_TOKEN and wanted:
                    print(f"{label}: set {CODEX_TOKEN_ENV} to the gateway Bearer token before launching Codex "
                          "(the token is not written to config.toml)")
                if conflicts:
                    failures += 1
                    print(f"{label}: kept conflicting entries: {', '.join(conflicts)}")
                for name in kept:
                    print(f"{label}: kept entry {client_id}:{name} (not written by gojo)")
                continue
            try:
                data, mode = _read_client_config(path)
            except FileNotFoundError:
                data, mode = {}, None
            if not isinstance(data.get("mcpServers", {}), dict):
                raise ValueError("expected a JSON object with an mcpServers object; left untouched")
            if kind == "desktop":
                preferences = data.get("preferences")
                restrictions = preferences.get("orgRestrictions") if isinstance(preferences, dict) else None
                off = restrictions.get("off") if isinstance(restrictions, dict) else None
                if isinstance(off, list) and "local_mcp" in off:
                    print(f"{label}: skipped (organization policy disables local MCPs)")
                    continue
            servers = data.get("mcpServers", {})
            conflicts, kept = [], []
            added = upgraded = removed = 0
            holds_token = False
            for name in wanted:
                if kind == "code" and code_urls == "legacy" and name not in RESERVED_ALIAS_NAMES:
                    route = f"{base}/{name}"
                elif kind == "code" and code_urls == "mcp":
                    route = f"{base}{MOUNT_PREFIX}/{name}"
                else:
                    route = f"{base}{route_path(name, profile)}"
                if kind == "code":
                    desired = _entry_code(route, code_helper)
                elif kind == "url":
                    desired = _entry_url(name, route)
                else:
                    desired = _entry_mcp_remote(name, route)
                if name not in servers:
                    servers[name] = desired
                    added += 1
                elif servers[name] == desired:
                    holds_token = holds_token or kind != "code"
                elif _legacy_entry_owned(kind, servers[name], owned(name)):
                    # gojo's own entry (any URL form): moves to the current URL style, profile and auth setting
                    servers[name] = desired
                    upgraded += 1
                else:
                    conflicts.append(name)
            for name in removing:
                if name not in servers:
                    continue
                if _legacy_entry_owned(kind, servers[name], owned(name)):
                    del servers[name]
                    removed += 1
                else:
                    kept.append(name)
            secret = kind != "code"
            if added or upgraded or removed:
                data["mcpServers"] = servers
                _write_client_config(path, data, mode,
                                     backup=bool(upgraded or removed) and secret and mode is not None,
                                     secret=secret and REQUIRE_TOKEN)
            elif REQUIRE_TOKEN and secret and holds_token and mode is not None and mode != 0o600 and os.name != "nt":
                os.chmod(path, 0o600)  # protect an existing bearer without rewriting the user's file
            print(f"{label}: {len(wanted) - len(conflicts)}/{len(wanted)} routes configured "
                  f"({counts(added, upgraded, removed)}) — {path}")
            if conflicts:
                failures += 1
                print(f"{label}: kept conflicting entries: {', '.join(conflicts)}")
            for name in kept:
                print(f"{label}: kept entry {client_id}:{name} (not written by gojo)")
        except ImportError:
            print(f"{label}: skipped (Codex TOML support needs Python 3.11 or newer)")
        except (OSError, ValueError) as exc:
            failures += 1
            print(f"{label}: could not configure {path}: {exc}")
    return int(bool(failures))


def _hook_sync_clients() -> None:
    hook = _hook("sync_clients")
    if callable(hook):
        try:
            hook(route_url, sorted(CATALOG))
        except Exception as exc:  # noqa: BLE001
            log.warning("profile client sync skipped: %s", exc)


def sync_client_configs() -> None:
    for path, kind, create_if_missing in _client_targets():
        try:
            _sync_one_config(path, kind, create_if_missing)
        except Exception as exc:  # noqa: BLE001
            log.warning("client config sync skipped for %s: %s", path, exc)


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def _check_routes(names: list[str]) -> int:
    import urllib.request
    bad = 0
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "gojo", "version": "1"}}})
    for name in names:
        if name in UNAVAILABLE:
            print(f"FAIL {name} unavailable: {UNAVAILABLE[name]}")
            bad += 1
            continue
        headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
        if REQUIRE_TOKEN:
            headers["Authorization"] = f"Bearer {_read_token() or ''}"
        req = urllib.request.Request(route_url(name), data=body.encode(), headers=headers)
        try:
            text = urllib.request.urlopen(req, timeout=90).read().decode("utf-8", "replace")
            msg = None
            for line in (text.strip().splitlines() or [text]):
                try:
                    candidate = json.loads(line[5:] if line.startswith("data:") else line)
                except json.JSONDecodeError:
                    continue
                if isinstance(candidate, dict) and candidate.get("id") == 1:
                    msg = candidate
                    break
            ok = bool(msg and msg.get("result"))
            detail = (msg or {}).get("result", {}).get("serverInfo", {}).get("name") if ok else (
                ((msg or {}).get("error") or {}).get("message") or "no initialize result")
        except Exception as exc:  # noqa: BLE001
            ok, detail = False, str(exc)
        print(f"{'ok  ' if ok else 'FAIL'} {name} {detail}")
        if not ok:
            bad += 1
    return 1 if bad else 0


def main() -> int:
    global PORT, HOST, TOKEN_FILE, REQUIRE_TOKEN, MANIFEST_FILE, ARTIFACTS_DIR, ARTIFACTS_MAP, DOCS_MAP, CONSOLE_OFF, BRIDGE_PROBLEM
    global SERVED_PROFILE, SERVED_PROFILE_DIR
    ap = argparse.ArgumentParser(description="gojo MCP gateway engine")
    ap.add_argument("--serve", action="store_true")
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--stop", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--check", nargs="*", metavar="ROUTE")
    ap.add_argument("--sync-clients", action="store_true")
    ap.add_argument("--client-workspace", type=Path)
    ap.add_argument("--skip-code-client", action="store_true")
    ap.add_argument("--client-base-url", default="http://127.0.0.1:3100")
    ap.add_argument("--client-routes", nargs="+", metavar="ROUTE")
    ap.add_argument("--client-header-helper", default="", metavar="COMMAND", help=argparse.SUPPRESS)
    ap.add_argument("--client-enable", action="append", default=None, metavar="ID=a,b",
                    help="client sync: exactly these routes for one client (claude-code, cursor, claude-desktop, codex)")
    ap.add_argument("--client-disable", action="append", default=None, metavar="ID=a,b",
                    help="client sync: remove gojo's own entries of these routes from one client")
    ap.add_argument("--client-code-urls", choices=("profile", "mcp", "legacy"), default="profile",
                    help="client sync: Claude Code URL style, the canonical /profile/<p>/mcp/<name> (default; "
                         "/mcp/<name> without --profile-name), /mcp/<name>, or the deprecated /<name>")
    ap.add_argument("--profile-name", default=None, metavar="NAME",
                    help="the gojo profile served (routes at /profile/NAME/mcp/<name>), or written into client URLs")
    ap.add_argument("--profile-dir", default=None, metavar="DIR",
                    help="with --profile-name: that profile's directory (part of the catalog fingerprint)")
    # Internal transport for the Node client's Codex TOML
    # discovery/removal adapter. These never load or launch a gateway catalog.
    ap.add_argument("--codex-config", type=Path, help=argparse.SUPPRESS)
    ap.add_argument("--codex-list", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--codex-remove", metavar="ROUTE", help=argparse.SUPPRESS)
    ap.add_argument("--catalog", action="append", default=None,
                    help="catalog JSON; repeat to add routes (default: GOJO_MCP_CATALOG, os.pathsep-separated)")
    ap.add_argument("--route-alias", action="append", default=None, metavar="CATALOG:OLD=NEW",
                    help="expose one catalog route under another name; repeat for colliding catalogs")
    ap.add_argument("--routes", action="extend", nargs="+", default=None, metavar="NAME",
                    help="serve only these catalog routes; use spaces, repeats, or commas")
    ap.add_argument("--token-file", default=os.environ.get("GOJO_MCP_TOKEN_FILE", ""),
                    help="per-install gateway token (default: <state>/gateway/token)")
    ap.add_argument("--manifest", default=os.environ.get("GOJO_MCP_MANIFEST", ""), metavar="FILE",
                    help="combined MCP manifest gojo writes; served as is at /manifest.json")
    ap.add_argument("--artifacts", default=os.environ.get("GOJO_MCP_ARTIFACTS", ""), metavar="DIR",
                    help="also serve this directory read-only under /artifacts (same port, same token)")
    ap.add_argument("--artifacts-map", default="", metavar="FILE",
                    help="serve the artifacts folder of every workspace in this JSON file under "
                         "/artifacts/<workspace>/; the file is read again when it changes")
    ap.add_argument("--docs-map", default="", metavar="FILE",
                    help="serve the docs of every workspace in this file (written by gojo) to the console's Docs view")
    ap.add_argument("--no-mcp-routes", action="store_true",
                    help="serve no MCP route (catalogs are ignored): an artifacts- or console-only gateway")
    ap.add_argument("--console-dir", default="", metavar="DIR",
                    help="console bundle (index.html, assets/, build-info.json), hash-checked and kept in memory")
    ap.add_argument("--no-console", action="store_true", help="disable the console (also GOJO_MCP_CONSOLE=0)")
    ap.add_argument("--console-bridge-file", default="", metavar="PATH",
                    help='how the console runs gojo: a 0600 file holding {"argv": [...], "env": {...}, "api": 1}')
    ap.add_argument("--console-bridge-json", default="", metavar="JSON",
                    help="the same object inline; for tests only (argv is visible to other local users)")
    ap.add_argument("--bundle-cache", default="", help="where .mcpb bundles are unpacked")
    ap.add_argument("--describe", action="store_true")
    ap.add_argument("--inspect-bundle", default="", metavar="FILE")
    ap.add_argument("--log-dir", default="")
    ap.add_argument("--env-file", default=os.environ.get("GOJO_MCP_ENV_FILE", ""))
    ap.add_argument("--no-env-file", action="store_true", help="do not load any dotenv credential file")
    ap.add_argument("--no-sync-clients", action="store_true")
    ap.add_argument("--package-dir", default="")
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--host", default="")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    if REQUIRE_TOKEN_ERROR:
        fail(REQUIRE_TOKEN_ERROR)
    if args.profile_name is not None:
        # argv only (no environment fallback); the value is never echoed back.
        if not PROFILE_URL_RE.fullmatch(args.profile_name):
            fail("invalid --profile-name value (1-64 characters: letters, digits, . _ -, "
                 "starting with a letter or digit)")
        SERVED_PROFILE = args.profile_name
    if args.profile_dir is not None:
        if not SERVED_PROFILE:
            fail("--profile-dir needs --profile-name")
        if not args.profile_dir or not os.path.isdir(args.profile_dir):
            fail("--profile-dir is not a directory")
        SERVED_PROFILE_DIR = os.path.realpath(args.profile_dir)
    if args.catalog is None:
        args.catalog = [p for p in os.environ.get("GOJO_MCP_CATALOG", "").split(os.pathsep) if p]
    if args.port:
        PORT = args.port
    if args.host:
        HOST = args.host
    if args.token_file:
        TOKEN_FILE = args.token_file
    if args.manifest:
        MANIFEST_FILE = os.path.abspath(args.manifest)
    if args.artifacts:
        ARTIFACTS_DIR = os.path.abspath(args.artifacts)
        if not os.path.isdir(ARTIFACTS_DIR):
            fail(f"--artifacts {args.artifacts} is not a directory")
    if args.artifacts_map:
        # The folder from --artifacts (or its environment variable) gives way: one form at a time.
        ARTIFACTS_DIR, ARTIFACTS_MAP = "", os.path.abspath(args.artifacts_map)
    if args.docs_map:
        DOCS_MAP = os.path.abspath(args.docs_map)
    _enforce_host_policy()

    if args.codex_config is not None:
        if args.codex_list == bool(args.codex_remove):
            fail("Codex config adapter requires exactly one of list or remove")
        try:
            if args.codex_list:
                _text, _data, servers, _mode = _read_codex_config(args.codex_config)
                print(json.dumps({"mcpServers": {name: _codex_client_definition(entry)
                                                  for name, entry in servers.items()}}))
            else:
                if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", args.codex_remove):
                    fail("invalid Codex route name")
                _remove_codex_route(args.codex_config, args.codex_remove)
        except (OSError, ValueError, TypeError) as exc:
            fail(f"Codex config was left untouched: {exc}")
        return 0

    if args.client_workspace is not None:
        enable = _client_lists(args.client_enable, "--client-enable")
        disable = _client_lists(args.client_disable, "--client-disable")
        for client in sorted(set(enable) & set(disable)):
            both = sorted(set(enable[client]) & set(disable[client]))
            if both:
                fail(f"client sync: {client} both enables and disables {', '.join(both)}")
        names = None
        if args.client_routes is not None:
            names = sorted(set(args.client_routes))
            if not names or not all(ROUTE_NAME_RE.fullmatch(name) for name in names):
                fail("client sync requires valid route names")
        elif not enable and not disable:
            fail("client sync requires valid route names")
        helper = args.client_header_helper
        if helper and (HEADER_HELPER_MARK not in helper or "\n" in helper or "\r" in helper):
            fail("invalid Claude Code header helper command")
        return sync_workspace_clients(args.client_workspace, args.client_base_url, names, args.skip_code_client,
                                      helper, enable=enable, disable=disable, code_urls=args.client_code_urls,
                                      profile=SERVED_PROFILE)

    if args.inspect_bundle:
        try:
            print(json.dumps(bundle_summary(Path(args.inspect_bundle).resolve()), indent=2))
        except (ConfigError, OSError) as exc:
            fail(str(exc))
        return 0

    try:
        configure(args)
    except ConfigError as exc:
        fail(str(exc))
    # A route named artifacts (or mcp, manifest.json) is served at /mcp/<name>
    # only; its single-segment alias is disabled, so it never meets the mount.
    if args.no_console:
        CONSOLE_OFF = True
    if args.serve:
        if args.console_dir and not CONSOLE_OFF:
            problem = load_console(os.path.abspath(args.console_dir))
            if problem:
                STARTUP_WARNINGS.append(f"console disabled: {problem}")
        if args.console_bridge_file:
            if args.console_bridge_json:
                STARTUP_WARNINGS.append("--console-bridge-json ignored: --console-bridge-file was given")
            text, problem = read_bridge_file(os.path.abspath(args.console_bridge_file))
            if text is not None:
                problem = configure_bridge(text, "--console-bridge-file")
            else:
                BRIDGE_PROBLEM = problem
            if problem:
                STARTUP_WARNINGS.append(f"console bridge unavailable: {problem}")
        elif args.console_bridge_json:
            problem = configure_bridge(args.console_bridge_json)
            if problem:
                STARTUP_WARNINGS.append(f"console bridge unavailable: {problem}")
        elif console_state()[0]:
            STARTUP_WARNINGS.append(f"console bridge unavailable: {BRIDGE_PROBLEM}; "
                                    "the console API answers 503 until gojo restarts the gateway")

    if args.describe:
        print(json.dumps({"fingerprint": FINGERPRINT, "servers": sorted(CATALOG), "unknown": sorted(UNKNOWN_ROUTES),
                          "unavailable": UNAVAILABLE, "bundles": BUNDLES,
                          "catalogs": [str(Path(c).resolve()) for c in args.catalog],
                          "profile": SERVED_PROFILE or None}, indent=2))
        return 0

    if args.status:
        running = port_in_use()
        info = {}
        if running:
            try:
                headers = {}
                if REQUIRE_TOKEN:
                    headers["Authorization"] = f"Bearer {_read_token() or ''}"
                info = json.loads(urllib.request.urlopen(urllib.request.Request(
                    f"{_gateway_base()}/", headers=headers), timeout=5).read())
            except Exception:  # noqa: BLE001
                info = {}
        if args.json:
            print(json.dumps({"running": running, "info": info, "auth_required": REQUIRE_TOKEN,
                              "fingerprint": FINGERPRINT, "pidfile": PID_FILE}))
        else:
            print("running" if running else "stopped")
        return 0

    if args.stop:
        if stop_running():
            print("stopped")
            return 0
        print("could not stop the gateway", file=sys.stderr)
        return 1

    if args.check is not None:
        names = args.check or sorted(CATALOG)
        return _check_routes(names)

    if args.serve:
        run_server()
        return 0

    if args.sync_clients:
        _setup_logging()
        if not args.no_sync_clients:
            sync_client_configs()
            _hook_sync_clients()
        return 0

    if args.force and port_in_use():
        if not stop_running():
            fail(f"could not free port {PORT}; not restarting")
    if port_in_use():
        print(f"gojo-mcp: gateway already running on {_gateway_base()}")
        return 0
    launch_detached(args)
    print(f"gojo-mcp: started on {_gateway_base()} ({len(CATALOG)} routes)")
    if not args.no_sync_clients and os.environ.get("GOJO_MCP_SYNC_CLIENTS", "1") not in ("0", "false", "no"):
        sync_client_configs()
        _hook_sync_clients()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
