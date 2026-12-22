#!/usr/bin/env python3
"""gojo MCP gateway engine -- a local, organization-neutral MCP multiplexer.

One loopback HTTP server exposes every configured MCP server over the MCP
"Streamable HTTP" transport, each under two equivalent paths:

    http://127.0.0.1:3100/mcp/<name>   Cursor, Claude Desktop (and other clients)
    http://127.0.0.1:3100/<name>       Claude Code (its managed allowlist only
                                       matches a single path segment)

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
"""
from __future__ import annotations

import argparse
import datetime
import glob
import hashlib
import html
import mimetypes
import json
import logging
import os
import queue
import re
import secrets
import shutil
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
import zipfile
from http import cookies as http_cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = os.environ.get("GOJO_MCP_HOST", "127.0.0.1")
PORT = int(os.environ.get("GOJO_MCP_PORT", "3100"))
MOUNT_PREFIX = "/mcp"
SHUTDOWN_PATH = "/__shutdown"
# The combined manifest gojo writes (already redacted) is served as is at these
# paths. The engine never builds it: it only reads the file Node passed with
# --manifest, so no route configuration can reach the response.
MANIFEST_PATHS = {"/manifest.json", "/.well-known/gojo-mcp-manifest.json"}
MANIFEST_FILE = os.environ.get("GOJO_MCP_MANIFEST", "")
MANIFEST_MAX_BYTES = 4 * 1024 * 1024
# Read-only file server for the workspace's artifacts repository (--artifacts DIR),
# on the same port and under the same token as the MCP routes.
ARTIFACTS_MOUNT = "/artifacts"
ARTIFACTS_DIR = ""
ARTIFACTS_COOKIE = "gojo_artifacts"
ARTIFACTS_COOKIE_SECONDS = 8 * 3600
ARTIFACTS_MAX_BYTES = int(os.environ.get("GOJO_ARTIFACTS_MAX_BYTES", str(100 * 1024 * 1024)))
ARTIFACTS_MAX_LISTING = 5000
# Served documents run sandboxed (an opaque origin): scripts in an artifact can
# neither read the access cookie nor call the gateway's MCP routes.
ARTIFACTS_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; frame-ancestors 'none'"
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


def route_url(name: str) -> str:
    return f"{_gateway_base()}{MOUNT_PREFIX}/{name}"


def claude_code_url(name: str) -> str:
    return f"{_gateway_base()}/{name}"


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
        if reason:
            unavailable[name] = reason
        else:
            servers[name] = resolved
    return servers, hooks, digest.hexdigest(), unavailable, bundles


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


def read_bundle_manifest(path: Path) -> dict:
    """Validate the archive layout and return its manifest, without unpacking."""
    try:
        with zipfile.ZipFile(path) as zf:
            _bundle_members(zf)
            try:
                raw = zf.read("manifest.json")
            except KeyError:
                raise ConfigError(f"{path.name}: no manifest.json at the bundle root") from None
    except zipfile.BadZipFile as exc:
        raise ConfigError(f"{path.name}: not a valid .mcpb (zip) archive: {exc}") from exc
    try:
        manifest = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ConfigError(f"{path.name}: manifest.json is not valid JSON: {exc}") from exc
    return _validate_manifest(manifest, path.name)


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
    manifest = read_bundle_manifest(path)
    server = manifest["server"]
    platforms = (manifest.get("compatibility") or {}).get("platforms") or []
    fields = ("type", "title", "description", "required", "sensitive", "default", "multiple", "min", "max")
    return {
        "sha256": _sha256_file(path),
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
    if args.catalog:
        selected = _route_selection(getattr(args, "routes", None))
        CATALOG, HOOKS, FINGERPRINT, UNAVAILABLE, BUNDLES = load_profile(
            args.catalog, allow_hooks=bool(args.serve), routes=selected,
            aliases=_route_aliases(getattr(args, "route_alias", None)))
        if selected is not None:
            UNKNOWN_ROUTES = selected - set(CATALOG) - set(UNAVAILABLE)
    elif args.serve or args.check or args.sync_clients or args.describe:
        fail("--catalog is required (or set GOJO_MCP_CATALOG)")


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
# HTTP handler
# --------------------------------------------------------------------------- #
class _BodyError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _artifacts_enabled() -> bool:
    return bool(ARTIFACTS_DIR)


def _is_artifacts_path(path: str) -> bool:
    return _artifacts_enabled() and (path == ARTIFACTS_MOUNT or path.startswith(ARTIFACTS_MOUNT + "/"))


def _artifact_parts(raw_path: str) -> list[str] | None:
    """The path below the mount as safe components, or None when it is not servable.

    Decoded once; a component may not be empty, "." or "..", start with "." (so
    .git and friends are never served), or contain a separator or NUL.
    """
    rel = urllib.parse.unquote(raw_path[len(ARTIFACTS_MOUNT):], errors="strict")
    if "\x00" in rel or "\\" in rel:
        return None
    parts = [p for p in rel.split("/") if p != ""]
    for part in parts:
        if part in (".", "..") or part.startswith("."):
            return None
    return parts


def _artifact_open(parts: list[str]):
    """Open the file or directory without following symlinks; (fd, stat) or None.

    Each component is opened relative to its parent directory with O_NOFOLLOW, so
    a symlink anywhere on the path (even one that points inside the tree) is not
    followed. Where dir_fd is unsupported, a realpath containment check stands in.
    """
    root = ARTIFACTS_DIR
    if os.open in os.supports_dir_fd and NO_FOLLOW:
        dir_flag = getattr(os, "O_DIRECTORY", 0)
        try:
            fd = os.open(root, os.O_RDONLY | dir_flag)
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


def _artifact_listing(fd: int, parts: list[str]) -> bytes:
    rows = []
    try:
        names = os.listdir(fd) if os.listdir in os.supports_fd else os.listdir(os.path.join(ARTIFACTS_DIR, *parts))
    except OSError:
        names = []
    for name in sorted(names, key=str.lower)[:ARTIFACTS_MAX_LISTING]:
        if name.startswith("."):
            continue
        try:
            info = os.stat(name, dir_fd=fd, follow_symlinks=False) if os.stat in os.supports_dir_fd \
                else os.lstat(os.path.join(ARTIFACTS_DIR, *parts, name))
        except OSError:
            continue
        if stat.S_ISDIR(info.st_mode):
            rows.append((0, name + "/", ""))
        elif stat.S_ISREG(info.st_mode):
            rows.append((1, name, f"{info.st_size:,} bytes"))
    rows.sort(key=lambda r: (r[0], r[1].lower()))
    shown = "/".join(parts)
    title = html.escape(f"artifacts/{shown}".rstrip("/") + "/")
    items = "".join(
        f'<li><a href="{html.escape(urllib.parse.quote(name))}">{html.escape(name)}</a>'
        f'{" <small>" + html.escape(size) + "</small>" if size else ""}</li>'
        for _kind, name, size in rows
    ) or "<li><em>empty</em></li>"
    up = '<p><a href="../">../</a></p>' if parts else ""
    page = (f'<!doctype html><meta charset="utf-8"><title>{title}</title>'
            '<style>body{font:15px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:48rem;padding:0 1rem}'
            'li{margin:.15rem 0}small{color:#666}</style>'
            f'<h1>{title}</h1>{up}<ul>{items}</ul>')
    return page.encode("utf-8")


def _artifact_content_type(name: str) -> str:
    guessed, _enc = mimetypes.guess_type(name)
    kind = guessed or "application/octet-stream"
    if kind.startswith("text/") or kind in ("application/json", "application/javascript", "image/svg+xml"):
        return kind + "; charset=utf-8"
    return kind


def _redact_log_text(text: str) -> str:
    return re.sub(r"([?&]token=)[^\s&\"]+", r"\1<redacted>", text)



class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # route logs to our logger, not stderr
        log.info("%s %s", self.address_string(), _redact_log_text(fmt % args))

    def _artifacts_cookie_ok(self, expected: str) -> bool:
        raw = self.headers.get("Cookie")
        if not raw:
            return False
        try:
            jar = http_cookies.SimpleCookie()
            jar.load(raw)
        except http_cookies.CookieError:
            return False
        morsel = jar.get(ARTIFACTS_COOKIE)
        return bool(morsel) and secrets.compare_digest(morsel.value, expected)

    def _artifacts_login(self, expected: str) -> bool:
        """?token=<gateway token> sets the access cookie and redirects to the clean URL."""
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        supplied = (query.get("token") or [""])[0]
        if not supplied or not secrets.compare_digest(supplied, expected):
            return False
        if not re.fullmatch(r"[A-Za-z0-9_.~+=-]+", expected):
            self._send_status(500, "the gateway token cannot be stored in a cookie")
            return True
        split = urllib.parse.urlsplit(self.path)
        rest = [(k, v) for k, v in urllib.parse.parse_qsl(split.query) if k != "token"]
        location = split.path + (("?" + urllib.parse.urlencode(rest)) if rest else "")
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Set-Cookie", f"{ARTIFACTS_COOKIE}={expected}; Path={ARTIFACTS_MOUNT}; HttpOnly; SameSite=Strict; Max-Age={ARTIFACTS_COOKIE_SECONDS}")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Length", "0")
        self.end_headers()
        return True

    def _request_allowed(self, shutdown: bool = False, artifacts: bool = False) -> bool:
        if self.headers.get("Origin") is not None:
            self._send_status(403, "Origin headers are not allowed")
            return False
        host = self.headers.get("Host", "")
        try:
            parsed = urllib.parse.urlsplit("http://" + host)
            valid_host = (bool(host) and not any(c.isspace() for c in host)
                          and parsed.username is None and parsed.password is None
                          and parsed.path in ("", "/") and not parsed.query and not parsed.fragment
                          and (parsed.hostname or "").lower() in LOOPBACK_HOSTS
                          and parsed.port == PORT)
        except ValueError:
            valid_host = False
        if not valid_host:
            self._send_status(403, "Host must be loopback on the gateway port")
            return False
        if shutdown or REQUIRE_TOKEN:
            try:
                expected = GATEWAY_TOKEN or _read_token() or ""
            except ConfigError:
                expected = ""
            if artifacts and expected and not _token_matches(self.headers.get("Authorization"), expected):
                if self._artifacts_cookie_ok(expected):
                    return True
                if self._artifacts_login(expected):
                    return False
                self._send_status(401, "Bearer token required (gojo artifacts open signs a browser in)")
                return False
            if not expected or not _token_matches(self.headers.get("Authorization"), expected):
                self._send_status(401, "Bearer token required")
                return False
        return True

    def _route_name(self) -> str | None:
        path = self.path.split("?", 1)[0].rstrip("/")
        if path.startswith(MOUNT_PREFIX + "/"):
            return path[len(MOUNT_PREFIX) + 1:]
        if path.count("/") == 1 and path != "/":
            return path[1:]
        return None

    def _server_name(self) -> str | None:
        name = self._route_name()
        return name if name in CATALOG else None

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
        return self.rfile.read(length) if length else b""

    def _session_from_header(self, name: str) -> McpSession | None:
        sid = self.headers.get("Mcp-Session-Id")
        return _lookup_session(sid, name) if sid else None

    def _send_manifest(self) -> None:
        """Serve the manifest file byte for byte; 404 (JSON) when there is none."""
        missing = {"error": "no MCP manifest has been written yet",
                   "hint": "run gojo mcp manifest --all --out <state>/mcp/manifest.json, or gojo mcp up"}
        if not MANIFEST_FILE:
            self._send_json(missing, 404)
            return
        try:
            fd = os.open(MANIFEST_FILE, os.O_RDONLY | NO_FOLLOW | NONBLOCK)
        except OSError:
            self._send_json(missing, 404)
            return
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size > MANIFEST_MAX_BYTES:
                self._send_json({"error": "the MCP manifest is not a regular file of a sane size"}, 500)
                return
            with os.fdopen(fd, "rb", closefd=False) as handle:
                body = handle.read(MANIFEST_MAX_BYTES + 1)
        finally:
            os.close(fd)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _serve_artifact(self) -> None:
        """GET <mount>/...: a read-only file or directory listing from the artifacts repository."""
        raw = self.path.split("?", 1)[0]
        try:
            parts = _artifact_parts(raw)
        except UnicodeDecodeError:
            parts = None
        if parts is None:
            self._send_status(404, "Not Found")
            return
        opened = _artifact_open(parts)
        if opened is None:
            self._send_status(404, "Not Found")
            return
        fd, info = opened
        try:
            if stat.S_ISDIR(info.st_mode):
                if not raw.endswith("/"):
                    self.send_response(302)
                    self.send_header("Location", raw + "/")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                index = _artifact_open(parts + ["index.html"])
                if index is not None and stat.S_ISREG(index[1].st_mode):
                    os.close(fd)
                    fd, info, parts = index[0], index[1], parts + ["index.html"]
                else:
                    if index is not None:
                        os.close(index[0])
                    body = _artifact_listing(fd, parts)
                    self._artifact_headers(200, "text/html; charset=utf-8", len(body), html_doc=True)
                    self.wfile.write(body)
                    return
            if info.st_size > ARTIFACTS_MAX_BYTES:
                self._send_status(413, "artifact is larger than the serving limit")
                return
            ctype = _artifact_content_type(parts[-1])
            self._artifact_headers(200, ctype, info.st_size, html_doc=ctype.startswith(("text/html", "image/svg", "application/xhtml")))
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

    def _artifact_headers(self, code: int, ctype: str, length: int, html_doc: bool = False) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        if html_doc:
            self.send_header("Content-Security-Policy", ARTIFACTS_CSP)
        self.end_headers()

    def do_GET(self) -> None:
        path_only = self.path.split("?", 1)[0]
        if _is_artifacts_path(path_only):
            if self._request_allowed(artifacts=True):
                self._serve_artifact()
            return
        if not self._request_allowed():
            return
        if self.path.split("?", 1)[0].rstrip("/") in MANIFEST_PATHS:
            self._send_manifest()
            return
        if self._send_unavailable():
            return
        name = self._server_name()
        if name is None:
            if self._route_name() is not None:
                self._send_status(404, "Not Found")
                return
            self._send_json({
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
                "artifacts": ARTIFACTS_MOUNT if _artifacts_enabled() else None,
                "bundles": {n: {k: b[k] for k in ("name", "version", "type", "sha256")} for n, b in BUNDLES.items()},
                "endpoint": route_url("<mcp-name>"),
                "claude_code_endpoint": claude_code_url("<mcp-name>"),
            })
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
        if self._send_unavailable():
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
        if not self._request_allowed(shutdown=self.path == SHUTDOWN_PATH):
            return
        if self.path == SHUTDOWN_PATH:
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
                _remove_own_pidfile()
                os._exit(0)
            threading.Thread(target=_die, daemon=True).start()
            return

        name = self._server_name()
        if name is None:
            if not self._send_unavailable():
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


def port_in_use(host: str = HOST, port: int = PORT) -> bool:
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
    log.info("gojo-mcp listening on http://%s:%s (routes: %s)", HOST, PORT, ", ".join(sorted(CATALOG)))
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
                        ("--manifest", MANIFEST_FILE), ("--artifacts", ARTIFACTS_DIR)):
        if value:
            argv += [flag, value]
    for selection in args.routes or []:
        argv += ["--routes", selection]
    if args.no_env_file:
        argv.append("--no-env-file")
    if args.no_sync_clients:
        argv.append("--no-sync-clients")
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
        return (parsed.scheme == "http" and parsed.hostname in LOOPBACK_HOSTS
                and parsed.path.rstrip("/") == f"{MOUNT_PREFIX}/{name}")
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


def _sync_codex_config(path: Path, base: str, names: list[str]) -> tuple[int, list[str]]:
    """Append missing Codex tables, preserving every existing byte and conflict.

    The only in-place changes, each one line: gojo's own `url = ...` table gains
    `bearer_token_env_var` when auth is on, and loses its generated
    GOJO_MCP_GATEWAY_TOKEN line when auth is opted out. A user's own variable
    name or any other auth key makes the route a conflict.
    """
    try:
        text, data, servers, mode = _read_codex_config(path)
    except FileNotFoundError:
        text, data, servers, mode = "", {}, {}, None
    additions = []
    upgrades = []
    downgrades = []
    conflicts = []
    for name in names:
        desired = {"url": f"{base}/mcp/{name}"}
        if REQUIRE_TOKEN:
            desired["bearer_token_env_var"] = CODEX_TOKEN_ENV
        if name in servers:
            existing = servers[name]
            # Codex options such as enabled and startup_timeout_sec belong to
            # the user. Only gojo's URL and optional auth reference define a
            # matching route; any other existing values remain untouched.
            if (not REQUIRE_TOKEN and existing.get("url") == desired["url"]
                    and existing.get("bearer_token_env_var") == CODEX_TOKEN_ENV
                    and not any(key in existing for key in CODEX_FOREIGN_KEYS if key != "bearer_token_env_var")):
                downgrades.append(name)  # the line gojo generated; auth is off now
                continue
            if any(existing.get(key) != value for key, value in desired.items()):
                if (REQUIRE_TOKEN and existing.get("url") == desired["url"]
                        and not any(key in existing for key in CODEX_FOREIGN_KEYS)):
                    upgrades.append(name)
                else:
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
    upgraded = 0
    for name in upgrades:
        try:
            rendered = _insert_codex_bearer(rendered, data, name)
            data["mcp_servers"][name]["bearer_token_env_var"] = CODEX_TOKEN_ENV
            upgraded += 1
        except (ImportError, ValueError):
            conflicts.append(name)
    for name in downgrades:
        try:
            rendered = _remove_codex_bearer(rendered, data, name)
            del data["mcp_servers"][name]["bearer_token_env_var"]
            upgraded += 1
        except (ImportError, ValueError):
            conflicts.append(name)
    if not additions and not upgraded:
        return 0, conflicts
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
    if any(name not in parsed.get("mcp_servers", {}) for name in names if name not in conflicts):
        raise ValueError("Codex MCP tables would not be distinct; left untouched")
    path.parent.mkdir(parents=True, exist_ok=True)
    _atomic_write_text(path, rendered, mode if mode is not None else 0o644)
    return len(additions) + upgraded, conflicts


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

def _legacy_entry_owned(kind: str, entry: object, route: str) -> bool:
    """True only for an entry of exactly the shape an earlier gojo wrote for this route.

    Anything else (extra keys, another URL, a foreign command, a user's own
    headers) is the user's and is never rewritten.
    """
    if not isinstance(entry, dict):
        return False
    keys = set(entry)
    if kind == "code":
        if not keys <= {"type", "url", "headersHelper", "headers"} or entry.get("type") != "http" or entry.get("url") != route:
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
        if not keys <= {"url", "headers"} or entry.get("url") != route:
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
    if tail == [route]:
        return True
    return (len(tail) == 3 and tail[0] == "--header" and tail[2] == route
            and re.fullmatch(r"Authorization: Bearer \S+", tail[1]) is not None)


def sync_workspace_clients(workspace: Path, base: str, names: list[str], skip_code: bool = False,
                           code_helper: str = "") -> int:
    """Configure the standard clients without launching a gateway or a profile hook.

    With auth on, Cursor and Claude Desktop keep their 0600 literal-token entries,
    Codex gets bearer_token_env_var and Claude Code gets a `headersHelper`
    command (`code_helper`) so .mcp.json never holds the token. Entries gojo
    itself wrote earlier are upgraded in place; every other entry is kept.
    """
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
    desktop = Path(_claude_desktop_config_path())
    targets = [("Claude Code", workspace / ".mcp.json", "code"),
               ("Cursor", Path.home() / ".cursor" / "mcp.json", "url"),
               ("Claude Desktop", desktop, "desktop"),
               ("Codex", Path(_codex_config_path()), "codex")]
    failures = 0
    if REQUIRE_TOKEN:
        try:
            _ensure_token()  # the helper and the clients read this file; create it before pointing at it
        except (OSError, ConfigError) as exc:
            print(f"could not prepare the gateway token: {exc}")
            return 1
    for label, path, kind in targets:
        if kind == "code" and skip_code:
            continue
        if kind == "code" and REQUIRE_TOKEN and not code_helper:
            failures += 1
            print(f"{label}: could not configure {path}: gateway auth is on but no header helper command was supplied")
            continue
        try:
            if kind == "codex":
                changed, conflicts = _sync_codex_config(path, base, names)
                print(f"{label}: {len(names) - len(conflicts)}/{len(names)} routes configured "
                      f"({changed} added) — {path}")
                if REQUIRE_TOKEN:
                    print(f"{label}: set {CODEX_TOKEN_ENV} to the gateway Bearer token before launching Codex "
                          "(the token is not written to config.toml)")
                if conflicts:
                    failures += 1
                    print(f"{label}: kept conflicting entries: {', '.join(conflicts)}")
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
            conflicts = []
            added = upgraded = 0
            holds_token = False
            for name in names:
                route = f"{base}/{'mcp/' if kind != 'code' else ''}{name}"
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
                elif _legacy_entry_owned(kind, servers[name], route):
                    # gojo's own entry: moves to the current auth setting, on or off
                    servers[name] = desired
                    upgraded += 1
                else:
                    conflicts.append(name)
            secret = kind != "code"
            if added or upgraded:
                data["mcpServers"] = servers
                _write_client_config(path, data, mode, backup=bool(upgraded) and secret and mode is not None,
                                     secret=secret and REQUIRE_TOKEN)
            elif REQUIRE_TOKEN and secret and holds_token and mode is not None and mode != 0o600 and os.name != "nt":
                os.chmod(path, 0o600)  # protect an existing bearer without rewriting the user's file
            counts = f"{added} added" + (f", {upgraded} upgraded" if upgraded else "")
            print(f"{label}: {len(names) - len(conflicts)}/{len(names)} routes configured ({counts}) — {path}")
            if conflicts:
                failures += 1
                print(f"{label}: kept conflicting entries: {', '.join(conflicts)}")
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
        req = urllib.request.Request(f"{_gateway_base()}/{name}", data=body.encode(), headers=headers)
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
    global PORT, HOST, TOKEN_FILE, REQUIRE_TOKEN, MANIFEST_FILE, ARTIFACTS_DIR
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
        names = sorted(set(args.client_routes or []))
        if not names or not all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", name) for name in names):
            fail("client sync requires valid route names")
        helper = args.client_header_helper
        if helper and (HEADER_HELPER_MARK not in helper or "\n" in helper or "\r" in helper):
            fail("invalid Claude Code header helper command")
        return sync_workspace_clients(args.client_workspace, args.client_base_url, names, args.skip_code_client,
                                      helper)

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
    if ARTIFACTS_DIR and ("artifacts" in CATALOG or "artifacts" in UNAVAILABLE):
        fail("an MCP route named 'artifacts' conflicts with the /artifacts file mount; rename the route or drop --artifacts")

    if args.describe:
        print(json.dumps({"fingerprint": FINGERPRINT, "servers": sorted(CATALOG), "unknown": sorted(UNKNOWN_ROUTES),
                          "unavailable": UNAVAILABLE, "bundles": BUNDLES,
                          "catalogs": [str(Path(c).resolve()) for c in args.catalog]}, indent=2))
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
