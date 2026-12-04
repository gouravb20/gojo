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
import glob
import hashlib
import json
import logging
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = os.environ.get("GOJO_MCP_HOST", "127.0.0.1")
PORT = int(os.environ.get("GOJO_MCP_PORT", "3100"))
MOUNT_PREFIX = "/mcp"
SHUTDOWN_PATH = "/__shutdown"
REQUEST_TIMEOUT = 300
IDLE_TIMEOUT = 600
REAP_INTERVAL = 60
PREWARM_STDIO = os.environ.get("GOJO_MCP_PREWARM", "1") not in ("0", "false", "no")
LOG_DIR = os.environ.get("GOJO_MCP_LOG_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "logs"))
LOG_FILE = ""
PID_FILE = ""

CATALOG_PATH = ""
PROFILE_DIR = ""
CATALOG: dict[str, dict] = {}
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


def route_url(name: str) -> str:
    return f"http://{HOST}:{PORT}{MOUNT_PREFIX}/{name}"


def claude_code_url(name: str) -> str:
    return f"http://{HOST}:{PORT}/{name}"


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


def load_profile(catalog_paths) -> tuple[dict, object, str, dict, dict]:
    """Load every catalog; return (routes, hooks, fingerprint, unavailable, bundles)."""
    global PROFILE_DIR, PACKAGES_DIR
    if isinstance(catalog_paths, (str, os.PathLike)):
        catalog_paths = [catalog_paths]
    paths = [Path(p).resolve() for p in catalog_paths if p]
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
        digest.update(raw_bytes)
        base = str(path.parent)
        raw = doc.get("servers", doc)
        if not isinstance(raw, dict):
            raise ConfigError(f"{path}: 'servers' must be an object")
        for name, cfg in raw.items():
            if raw is doc and name == "hooks":
                continue
            _validate_route(name, cfg)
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
            hooks = _load_hooks(module_path)
            digest.update(Path(module_path).read_bytes())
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
        info, resolved, reason = resolve_bundle(name, expand_env(cfg), base)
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
    if name.startswith("/") or ".." in parts or (parts and re.fullmatch(r"[A-Za-z]:", parts[0])):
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
    if not path.is_file():
        raise ConfigError(f"route {name}: bundle not found: {path}")
    sha = _sha256_file(path)
    pinned = str(cfg.get("sha256") or "").lower()
    if pinned and pinned != sha:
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


def configure(args) -> None:
    global CATALOG, HOOKS, FINGERPRINT, LOG_DIR, LOG_FILE, PID_FILE
    if args.log_dir:
        LOG_DIR = args.log_dir
    LOG_FILE = os.path.join(LOG_DIR, "custom-mcps.log")
    PID_FILE = os.path.join(LOG_DIR, "custom-mcps.pid")
    env_file = args.env_file or os.path.join(LOG_DIR, ".env")
    load_dotenv(Path(env_file))
    global PACKAGES_DIR, BUNDLE_CACHE, UNAVAILABLE, BUNDLES
    if args.package_dir:
        PACKAGES_DIR = args.package_dir
    if args.bundle_cache:
        BUNDLE_CACHE = args.bundle_cache
    if args.catalog:
        CATALOG, HOOKS, FINGERPRINT, UNAVAILABLE, BUNDLES = load_profile(args.catalog)
    elif args.serve or args.check or args.sync_clients or args.describe:
        fail("--catalog is required (or set GOJO_MCP_CATALOG)")


def is_http_upstream(cfg: dict) -> bool:
    return "url" in cfg


# --------------------------------------------------------------------------- #
# stdio sessions + warm pool
# --------------------------------------------------------------------------- #
class McpSession:
    def __init__(self, name: str, command: list[str], env: dict[str, str], cwd: str | None = None):
        self.name = name
        self.id = uuid.uuid4().hex
        exe = shutil.which(command[0]) or command[0]
        argv = [exe, *command[1:]]
        proc_env = os.environ.copy()
        proc_env.update(env or {})
        log.info("[%s] spawning session %s: %s", name, self.id, argv)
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
                log.warning("[%s] non-JSON stdout: %s", self.name, line[:200])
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
            log.warning("[%s] stderr: %s", self.name, line.rstrip()[:500])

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
            except Exception:  # noqa: BLE001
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


def _stdio_routes() -> list[str]:
    return [n for n, c in CATALOG.items() if not is_http_upstream(c)]


def _spawn_warm(name: str) -> McpSession | None:
    cfg = CATALOG.get(name)
    if cfg is None or is_http_upstream(cfg):
        return None
    try:
        s = McpSession(name, list(cfg["command"]), dict(cfg.get("env", {})), cfg.get("cwd"))
    except Exception as exc:  # noqa: BLE001
        log.warning("[%s] pre-warm spawn failed: %s", name, exc)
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
    params = message.get("params") or {}
    tdef = defaults_map.get(params.get("name"))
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
            log.warning("[%s] auto-init %s failed: %s", session.name, tool, str(resp)[:200])


def filter_tools(obj: object, allowed: set[str]) -> object:
    """Drop tools outside allow_tools from a tools/list result."""
    if not isinstance(obj, dict):
        return obj
    result = obj.get("result")
    if isinstance(result, dict) and isinstance(result.get("tools"), list):
        result["tools"] = [t for t in result["tools"] if isinstance(t, dict) and t.get("name") in allowed]
    return obj


def allowed_call(cfg: dict, message: dict) -> bool:
    allowed = cfg.get("allow_tools")
    if not allowed:
        return True
    if message.get("method") != "tools/call":
        return True
    return (message.get("params") or {}).get("name") in allowed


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


# --------------------------------------------------------------------------- #
# HTTP handler
# --------------------------------------------------------------------------- #
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # route logs to our logger, not stderr
        log.info("%s %s", self.address_string(), fmt % args)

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
        length = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(length) if length else b""

    def _session_from_header(self) -> McpSession | None:
        sid = self.headers.get("Mcp-Session-Id")
        if not sid:
            return None
        with SESSIONS_LOCK:
            return SESSIONS.get(sid)

    def do_GET(self) -> None:
        if self._send_unavailable():
            return
        name = self._server_name()
        if name is None:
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
                "unavailable": UNAVAILABLE,
                "bundles": {n: {k: b[k] for k in ("name", "version", "type", "sha256")} for n, b in BUNDLES.items()},
                "endpoint": route_url("<mcp-name>"),
                "claude_code_endpoint": claude_code_url("<mcp-name>"),
            })
            return
        cfg = CATALOG[name]
        if is_http_upstream(cfg):
            self._proxy_http(name, cfg)
            return
        session = self._session_from_header()
        if session is None:
            self._send_status(405, "Method Not Allowed")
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
        name = self._server_name()
        if name is not None and is_http_upstream(CATALOG[name]):
            self._proxy_http(name, CATALOG[name])
            return
        session = self._session_from_header()
        if session is not None:
            with SESSIONS_LOCK:
                SESSIONS.pop(session.id, None)
            session.close()
        self._send_status(200, "OK")

    def do_POST(self) -> None:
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
                try:
                    os.remove(PID_FILE)
                except OSError:
                    pass
                os._exit(0)
            threading.Thread(target=_die, daemon=True).start()
            return

        name = self._server_name()
        if name is None:
            if not self._send_unavailable():
                self._send_status(404, "Not Found")
            return
        cfg = CATALOG[name]
        raw = self._body()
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

        session = self._session_from_header()
        if session is None:
            session = _claim_warm(name) or McpSession(name, list(cfg["command"]), dict(cfg.get("env", {})), cfg.get("cwd"))
            with SESSIONS_LOCK:
                SESSIONS[session.id] = session

        message = apply_tool_defaults(cfg, message)
        if not allowed_call(cfg, message):
            self._send_json({"jsonrpc": "2.0", "id": message.get("id"),
                             "error": {"code": -32601, "message": "tool not allowed by gateway policy"}})
            return

        resp = session.request(message) if message.get("id") is not None else session.notify(message) or None
        if message.get("method") == "initialize" and isinstance(resp, dict) and "result" in resp:
            ensure_auto_init(session, cfg)
        resp = filter_tools(resp, set(cfg["allow_tools"])) if resp is not None and cfg.get("allow_tools") else resp
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Mcp-Session-Id", session.id)
        body = b"" if resp is None else json.dumps(resp).encode("utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # -- streamable-HTTP upstream passthrough ------------------------------- #
    def _proxy_http(self, name: str, cfg: dict, raw: bytes | None = None) -> None:
        headers = {"Accept": self.headers.get("Accept") or "application/json, text/event-stream"}
        for key in ("Content-Type", "Mcp-Session-Id", "Last-Event-ID"):
            if self.headers.get(key):
                headers[key] = self.headers[key]
        headers.update(upstream_headers(cfg))
        body = raw if raw is not None else (self._body() if self.command in ("POST", "PUT", "PATCH") else None)
        req = urllib.request.Request(cfg["url"], data=body, headers=headers, method=self.command)
        try:
            resp = urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT)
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
def _setup_logging() -> None:
    os.makedirs(LOG_DIR, exist_ok=True)
    logging.basicConfig(filename=LOG_FILE, level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")


def port_in_use(host: str = HOST, port: int = PORT) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex((host, port)) == 0


def _read_pidfile() -> int | None:
    try:
        return int(Path(PID_FILE).read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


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
        req = urllib.request.Request(f"http://{HOST}:{PORT}{SHUTDOWN_PATH}", method="POST")
        urllib.request.urlopen(req, timeout=2)
    except Exception:  # noqa: BLE001
        pass
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not port_in_use():
            return True
        time.sleep(0.2)
    pid = _read_pidfile()
    if pid:
        _kill_pid(pid)
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not port_in_use():
            return True
        time.sleep(0.2)
    return not port_in_use()


def run_server() -> None:
    _setup_logging()
    try:
        httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError as exc:
        log.info("could not bind %s:%s (%s); assuming already running", HOST, PORT, exc)
        return
    httpd.daemon_threads = True
    try:
        Path(PID_FILE).write_text(str(os.getpid()), encoding="utf-8")
    except OSError:
        pass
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
        try:
            os.remove(PID_FILE)
        except OSError:
            pass


def launch_detached(args) -> None:
    os.makedirs(LOG_DIR, exist_ok=True)
    out = open(LOG_FILE, "a", encoding="utf-8")
    argv = [sys.executable, os.path.abspath(__file__), "--serve", "--log-dir", LOG_DIR, "--port", str(PORT),
            "--host", HOST]
    for catalog in args.catalog:
        argv += ["--catalog", catalog]
    for flag, value in (("--package-dir", args.package_dir), ("--bundle-cache", BUNDLE_CACHE),
                        ("--env-file", args.env_file)):
        if value:
            argv += [flag, value]
    if args.no_sync_clients:
        argv.append("--no-sync-clients")
    kwargs = {"stdin": subprocess.DEVNULL, "stdout": out, "stderr": out}
    if os.name == "nt":
        kwargs["creationflags"] = 0x00000008 | 0x00000200 | 0x00080000
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen(argv, **kwargs)


# --------------------------------------------------------------------------- #
# client config sync (Cursor / Claude Desktop by default; hooks may extend)
# --------------------------------------------------------------------------- #
def _entry_url(name: str, url: str) -> dict:
    return {"url": url}


def _entry_mcp_remote(name: str, url: str) -> dict:
    if os.name == "nt":
        return {"command": "cmd", "args": ["/c", "npx", "-y", "mcp-remote", url]}
    return {"command": "npx", "args": ["-y", "mcp-remote", url]}


def _claude_desktop_config_path() -> str | None:
    home = os.path.expanduser("~")
    if os.name == "nt":
        base = os.environ.get("APPDATA", os.path.join(home, "AppData", "Roaming"))
        return os.path.join(base, "Claude", "claude_desktop_config.json")
    if sys.platform == "darwin":
        return os.path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
    base = os.environ.get("XDG_CONFIG_HOME", os.path.join(home, ".config"))
    return os.path.join(base, "Claude", "claude_desktop_config.json")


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


def _sync_one_config(path: str, kind: str, create_if_missing: bool) -> None:
    if not os.path.exists(path) and (not create_if_missing or not os.path.isdir(os.path.dirname(path))):
        return
    data = {}
    if os.path.exists(path):
        try:
            data = json.loads(Path(path).read_text(encoding="utf-8")) or {}
        except (OSError, json.JSONDecodeError) as exc:
            log.warning("client config %s is unusable, leaving it untouched: %s", path, exc)
            return
    if not isinstance(data, dict):
        return
    servers = data.get("mcpServers") if isinstance(data.get("mcpServers"), dict) else {}
    render = _entry_url if kind == "url" else _entry_mcp_remote
    changed = False
    for name in CATALOG:
        desired = render(name, route_url(name))
        if servers.get(name) != desired:
            servers[name] = desired
            changed = True
    if not changed:
        return
    data["mcpServers"] = servers
    tmp = f"{path}.tmp"
    mode = (os.stat(path).st_mode & 0o777) if os.path.exists(path) else 0o644
    Path(tmp).write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.chmod(tmp, mode)
    if os.path.exists(path):
        shutil.copy2(path, f"{path}.bak")
    os.replace(tmp, path)
    log.info("synced MCP routes into %s", path)


def sync_workspace_clients(workspace: Path, base: str, names: list[str], skip_code: bool = False) -> int:
    """Configure the standard clients without launching a gateway or a profile hook."""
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
               ("Claude Desktop", desktop, "desktop")]
    failures = 0
    for label, path, kind in targets:
        if kind == "code" and skip_code:
            continue
        try:
            if path.is_symlink():
                raise ValueError("config is a symbolic link; left untouched")
            try:
                data = json.loads(path.read_text(encoding="utf-8-sig"))
            except FileNotFoundError:
                data = {}
            if not isinstance(data, dict) or not isinstance(data.get("mcpServers", {}), dict):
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
            changed = 0
            for name in names:
                route = f"{base}/{'mcp/' if kind != 'code' else ''}{name}"
                if kind == "code":
                    desired = {"type": "http", "url": route}
                elif kind == "url":
                    desired = _entry_url(name, route)
                else:
                    desired = _entry_mcp_remote(name, route)
                if name in servers and servers[name] != desired:
                    conflicts.append(name)
                elif name not in servers:
                    servers[name] = desired
                    changed += 1
            if changed:
                path.parent.mkdir(parents=True, exist_ok=True)
                data["mcpServers"] = servers
                fd, tmp = tempfile.mkstemp(prefix=".gojo-", dir=path.parent)
                try:
                    with os.fdopen(fd, "w", encoding="utf-8") as f:
                        json.dump(data, f, indent=2, ensure_ascii=False)
                        f.write("\n")
                    os.replace(tmp, path)
                finally:
                    Path(tmp).unlink(missing_ok=True)
            print(f"{label}: {len(names) - len(conflicts)}/{len(names)} routes configured ({changed} added) — {path}")
            if conflicts:
                failures += 1
                print(f"{label}: kept conflicting entries: {', '.join(conflicts)}")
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
        req = urllib.request.Request(f"http://{HOST}:{PORT}/{name}", data=body.encode(),
                                     headers={"Content-Type": "application/json",
                                              "Accept": "application/json, text/event-stream"})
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
    ap.add_argument("--catalog", action="append", default=None,
                    help="catalog JSON; repeat to add routes (default: GOJO_MCP_CATALOG, os.pathsep-separated)")
    ap.add_argument("--bundle-cache", default="", help="where .mcpb bundles are unpacked")
    ap.add_argument("--describe", action="store_true")
    ap.add_argument("--inspect-bundle", default="", metavar="FILE")
    ap.add_argument("--log-dir", default="")
    ap.add_argument("--env-file", default=os.environ.get("GOJO_MCP_ENV_FILE", ""))
    ap.add_argument("--no-sync-clients", action="store_true")
    ap.add_argument("--package-dir", default="")
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--host", default="")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    if args.catalog is None:
        args.catalog = [p for p in os.environ.get("GOJO_MCP_CATALOG", "").split(os.pathsep) if p]

    if args.client_workspace is not None:
        names = sorted(set(args.client_routes or []))
        if not names or not all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", name) for name in names):
            fail("client sync requires valid route names")
        return sync_workspace_clients(args.client_workspace, args.client_base_url, names, args.skip_code_client)

    if args.inspect_bundle:
        try:
            print(json.dumps(bundle_summary(Path(args.inspect_bundle).resolve()), indent=2))
        except (ConfigError, OSError) as exc:
            fail(str(exc))
        return 0

    global PORT, HOST
    if args.port:
        PORT = args.port
    if args.host:
        HOST = args.host

    try:
        configure(args)
    except ConfigError as exc:
        fail(str(exc))

    if args.describe:
        print(json.dumps({"fingerprint": FINGERPRINT, "servers": sorted(CATALOG), "unavailable": UNAVAILABLE,
                          "bundles": BUNDLES, "catalogs": [str(Path(c).resolve()) for c in args.catalog]}, indent=2))
        return 0

    if args.status:
        running = port_in_use()
        info = {}
        if running:
            try:
                info = json.loads(urllib.request.urlopen(f"http://{HOST}:{PORT}/", timeout=5).read())
            except Exception:  # noqa: BLE001
                info = {}
        if args.json:
            print(json.dumps({"running": running, "info": info,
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
        print(f"gojo-mcp: gateway already running on http://{HOST}:{PORT}")
        return 0
    launch_detached(args)
    print(f"gojo-mcp: started on http://{HOST}:{PORT} ({len(CATALOG)} routes)")
    if not args.no_sync_clients and os.environ.get("GOJO_MCP_SYNC_CLIENTS", "1") not in ("0", "false", "no"):
        sync_client_configs()
        _hook_sync_clients()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
