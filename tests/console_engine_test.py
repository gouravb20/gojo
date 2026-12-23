#!/usr/bin/env python3
"""gojo console, gateway side (plan sections 2.1, 2.2, 2.5, 3, 6).

Real engine processes on ephemeral loopback ports, each with a temp HOME, state,
token file and log dir; a stub console bundle generated here; and a stub bridge
(tests/fixtures/console_bridge_stub.py, copied into the temp dir) instead of
`node gojo.mjs`, so the engine's own rules are tested without Node.

Canary values (route env, required env, bundle user_config, upstream header and
URL token) and the gateway token must never appear in any response body or
header, and this script never prints them either (safe()).

Every check is counted; a crashing section is reported and the rest still run.
Exit 1 when anything failed.
"""
from __future__ import annotations

import atexit
import hashlib
import http.client as httpclient
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
from pathlib import Path

SOURCE = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parents[1]
ENGINE = SOURCE / "mcp" / "engine.py"
FIXTURES = SOURCE / "tests" / "fixtures"
PY = sys.executable

# ── contract constants (plan 2.1 / 2.2 / 2.5 / 3) ─────────────────────────────
CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; "
       "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
COOKIE = "gojo_console"
CSRF_HEADER = "X-Gojo-CSRF"
XRW = ("X-Requested-With", "gojo-console")
API = "/_console/api/v1"
CLIENT_IDS = ["claude-code", "cursor", "claude-desktop", "codex"]
SERVER_KEYS = {"name", "url", "mcp_url", "legacy_url", "kind", "served", "unavailable", "selected", "configured",
               "required_env", "tools", "bundle", "clients"}
LOGIN_TTL = 60
SESSION_MAX_AGE = 28800
MAX_SESSIONS = 8
CONSOLE_BODY_MAX = 64 * 1024
WRITES_PER_MINUTE = 30
FAILED_LOGINS_PER_MINUTE = 10
STATE_TIMEOUT = 20       # bridge timeout for state ops (overview/workspace)
MUTATION_WAIT = 10       # client-set / clients-sync wait this long for a running change

CANARY = {
    "route_secret": "canary-route-secret-8d1f6a2b",
    "route_literal": "canary-route-literal-3c9e7d41",
    "argv_secret": "canary-argv-secret-5b2a9e07",
    "bundle_token": "canary-bundle-token-1e4f8c3d",
    "header_secret": "canary-upstream-header-6a7b3f90",
    "url_token": "canary-url-token-2d8c5e14",
    # Phase M: every value set through the console carries this (random per run), so
    # safe(), leaks() and the final gateway-log sweep cover it too.
    "env_sentinel": "gojoSENTINEL_" + os.urandom(8).hex(),
}
ENV_SENTINEL = CANARY["env_sentinel"]


def envv(tag: str) -> str:
    """A console-set value: the run's sentinel plus a tag."""
    return f"{ENV_SENTINEL}_{tag}"

# ── reporting ─────────────────────────────────────────────────────────────────
PASSED = 0
FAILED: list[str] = []
TOKENS: list[str] = []  # gateway tokens of every engine started here


def safe(value) -> str:
    text = value if isinstance(value, str) else (value.decode("utf-8", "replace") if isinstance(value, bytes) else repr(value))
    for secret in [*CANARY.values(), *TOKENS]:
        if secret:
            text = text.replace(secret, "<SECRET>")
    return text[:1500]


def check(cond: bool, name: str, detail: object = "") -> bool:
    global PASSED
    if cond:
        PASSED += 1
        print(f"ok {PASSED + len(FAILED)} - {name}", flush=True)
    else:
        FAILED.append(name)
        print(f"not ok {PASSED + len(FAILED)} - {name}" + (f"\n    {safe(detail)}" if detail != "" else ""), flush=True)
    return cond


class section:
    def __init__(self, name):
        self.name = name

    def __enter__(self):
        print(f"# {self.name}", flush=True)
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc_type is None or issubclass(exc_type, (SystemExit, KeyboardInterrupt)):
            return False  # a signal (see _exit_on_signal) or Ctrl-C ends the run; main() still reaps
        FAILED.append(f"{self.name}: crashed")
        print(f"not ok {PASSED + len(FAILED)} - {self.name}: section crashed\n    "
              + safe("".join(traceback.format_exception(exc_type, exc, tb))[-1500:]), flush=True)
        return True


# ── HTTP ──────────────────────────────────────────────────────────────────────
class Resp:
    def __init__(self, status, headers, raw):
        self.status = status
        self.header_list = headers  # [(lower name, value)], duplicates kept
        self.headers = {k: v for k, v in headers}
        self.raw = raw

    def h(self, name):
        return self.headers.get(name.lower())

    def all(self, name):
        return [v for k, v in self.header_list if k == name.lower()]

    @property
    def text(self):
        return self.raw.decode("utf-8", "replace")

    def json(self):
        try:
            return json.loads(self.raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return None

    def error_code(self):
        doc = self.json()
        return ((doc or {}).get("error") or {}).get("code") if isinstance(doc, dict) else None

    def __repr__(self):
        return f"<{self.status} {self.text[:300]!r}>"


def http(port, method, path, body=None, headers=None, timeout=10):
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    conn = httpclient.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.putrequest(method, path, skip_host="Host" in hdrs, skip_accept_encoding=True)
        for k, v in hdrs.items():
            conn.putheader(k, v)
        if data is not None and "Content-Length" not in hdrs:
            conn.putheader("Content-Length", str(len(data)))
        try:
            conn.endheaders(data)
        except (BrokenPipeError, ConnectionResetError):
            pass
        r = conn.getresponse()
        raw = r.read()
        return Resp(r.status, [(k.lower(), v) for k, v in r.getheaders()], raw)
    finally:
        conn.close()


def free_port():
    while True:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        if port != 3100:
            return port


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


INIT = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "console-test", "version": "1"}}}
RPC_HEADERS = {"Accept": "application/json, text/event-stream"}

# ── fixtures ──────────────────────────────────────────────────────────────────
TEMP = tempfile.TemporaryDirectory(prefix="gojo-console-gw-")
PROCS: list = []  # every engine process this run started (subprocess.Popen)
ROOT = Path(os.path.realpath(TEMP.name))
HOME = ROOT / "home"
for d in (HOME, ROOT / "state", ROOT / "config", HOME / ".claude", HOME / ".codex"):
    d.mkdir(parents=True, exist_ok=True)


def build_info_key(rel: str) -> str:
    """How build-info.json names a shipped file (relative path inside the console dir)."""
    return rel


def make_console(directory: Path, tamper: str | None = None) -> dict:
    """A stub console bundle: index.html + hashed JS/CSS + build-info.json."""
    js = b"document.getElementById('root').textContent='gojo console stub';\n"
    css = b"body{margin:0;font-family:sans-serif}\n"
    js_name, css_name = f"app-{sha256(js)[:8]}.js", f"app-{sha256(css)[:8]}.css"
    index = ("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>gojo console</title>"
             f"<link rel=\"stylesheet\" href=\"/_console/assets/{css_name}\"></head><body><div id=\"root\"></div>"
             f"<script type=\"module\" src=\"/_console/assets/{js_name}\"></script></body></html>\n").encode()
    files = {"index.html": index, f"assets/{js_name}": js, f"assets/{css_name}": css}
    (directory / "assets").mkdir(parents=True, exist_ok=True)
    for rel, data in files.items():
        (directory / rel).write_bytes(data)
    info = {"schema": 1, "sourceDigest": "0" * 64,
            "files": {build_info_key(rel): {"sha256": sha256(data), "bytes": len(data)} for rel, data in files.items()},
            "versions": {"react": "0.0.0-stub", "esbuild": "0.0.0-stub"}}
    (directory / "build-info.json").write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")
    (directory / "THIRD-PARTY-LICENSES.txt").write_text("stub\n", encoding="utf-8")
    if tamper == "js":
        (directory / f"assets/{js_name}").write_bytes(js + b"/* tampered */\n")
    elif tamper == "index":
        (directory / "index.html").write_bytes(index.replace(b"<title>", b"<title>x"))
    return {"js": js_name, "css": css_name, "js_bytes": js, "css_bytes": css, "index": index}


def make_catalog(directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    fake = str(FIXTURES / "fake_mcp_server.py")
    bundles = directory / "bundles"
    bundles.mkdir(exist_ok=True)
    subprocess.run([PY, "-I", str(FIXTURES / "make_bundle.py"), str(bundles / "bun.mcpb"), "--name", "bun-bundle",
                    "--version", "1.2.0"], check=True, capture_output=True)
    subprocess.run([PY, "-I", str(FIXTURES / "make_bundle.py"), str(bundles / "winonly.mcpb"), "--name", "win-bundle",
                    "--platforms", "win32"], check=True, capture_output=True)
    servers = {
        "alpha": {"command": [PY, fake, "alpha-fake", "--token", CANARY["argv_secret"]],
                  "env": {"ALPHA_LITERAL": CANARY["route_literal"]},
                  "requiredEnv": ["ALPHA_SECRET"], "allow_tools": ["one"]},
        "beta": {"command": [PY, fake, "beta-fake"]},
        "mcp": {"command": [PY, fake, "route-named-mcp"]},
        "web": {"url": f"http://127.0.0.1:9/mcp?access_token={CANARY['url_token']}",
                "headers": {"Authorization": f"Bearer {CANARY['header_secret']}"}},
        "bun": {"mcpb": "./bundles/bun.mcpb", "sha256": sha256((bundles / "bun.mcpb").read_bytes()),
                "user_config": {"api_token": "${BUN_TOKEN}"}, "requiredEnv": ["BUN_TOKEN"]},
        # pinned, so it is unavailable only because the bundle is win32-only
        "winonly": {"mcpb": "./bundles/winonly.mcpb", "sha256": sha256((bundles / "winonly.mcpb").read_bytes())},
    }
    path = directory / "mcp-catalog.json"
    path.write_text(json.dumps({"servers": servers}, indent=2) + "\n", encoding="utf-8")
    return path


def make_manifest(path: Path) -> Path:
    def entry(name, kind, enabled=True, configured=True, clients=None):
        return {"name": name, "kind": kind, "enabled": enabled, "configured": configured, "requiredEnv": [],
                "source": "profile", "clients": clients or {c: True for c in CLIENT_IDS}}
    doc = {"schemaVersion": 1, "fingerprint": "stub", "workspace": {"name": "wsone"},
           "servers": [entry("alpha", "stdio", clients={"claude-code": True, "cursor": False,
                                                        "claude-desktop": True, "codex": True}),
                       entry("beta", "stdio", enabled=False), entry("mcp", "stdio"),
                       entry("web", "url", configured=False), entry("bun", "mcpb"), entry("winonly", "mcpb")]}
    path.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    return path


BRIDGE_ENV = {
    "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(HOME), "LANG": "C",
    "GOJO_STATE_DIR": str(ROOT / "state"), "GOJO_CONFIG_HOME": str(ROOT / "config"),
    "GOJO_SECRETS_FILE": str(ROOT / "secrets.json"), "CLAUDE_CONFIG_DIR": str(HOME / ".claude"),
    "CODEX_HOME": str(HOME / ".codex"),
}
# Python itself may add these to its own environment (PEP 538, macOS CoreFoundation).
ENV_NOISE = {"LC_CTYPE", "__CF_USER_TEXT_ENCODING", "PWD", "SHLVL", "_"}


class Engine:
    def __init__(self, name, *, console=True, tamper=None, bridge=True, host="127.0.0.1", env=None,
                 extra=(), console_dir=None, expect_status=200, bridge_file_mode=None):
        self.name = name
        self.dir = ROOT / name
        self.dir.mkdir()
        self.port = free_port()
        self.host = host
        self.token_file = self.dir / "token"
        self.log_dir = self.dir / "logs"
        self.catalog = make_catalog(self.dir / "profile")
        self.manifest = make_manifest(self.dir / "manifest.json")
        self.console_dir = console_dir if console_dir is not None else self.dir / "console"
        self.bundle = make_console(self.console_dir, tamper) if console and console_dir is None else None
        self.bridge_dir = self.dir / "bridge"
        self.bridge_dir.mkdir()
        self.stub = self.bridge_dir / "gojo-stub.py"
        shutil.copy2(FIXTURES / "console_bridge_stub.py", self.stub)
        self.bridge_env = dict(BRIDGE_ENV, GOJO_MCP_TOKEN_FILE=str(self.token_file), GOJO_MCP_PORT=str(self.port))
        args = [PY, "-I", str(ENGINE), "--serve", "--catalog", str(self.catalog), "--host", host,
                "--port", str(self.port), "--log-dir", str(self.log_dir), "--token-file", str(self.token_file),
                "--bundle-cache", str(self.dir / "bundle-cache"), "--no-sync-clients", "--no-env-file",
                "--manifest", str(self.manifest)]
        if console:
            args += ["--console-dir", str(self.console_dir)]
        spec = json.dumps({"argv": [PY, "-I", str(self.stub)], "env": self.bridge_env, "api": 1})
        if bridge:
            args += ["--console-bridge-json", spec]
        if bridge_file_mode is not None:   # the real launch path (S5): a 0600 file instead of argv
            self.bridge_file = self.dir / "console-bridge.json"
            self.bridge_file.write_text(spec, encoding="utf-8")
            os.chmod(self.bridge_file, bridge_file_mode)
            args += ["--console-bridge-file", str(self.bridge_file)]
        args += list(extra)
        self.env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(HOME), "LANG": "C",
                    "PYTHONDONTWRITEBYTECODE": "1",
                    "ALPHA_SECRET": CANARY["route_secret"], "BUN_TOKEN": CANARY["bundle_token"],
                    **(env or {})}
        self.out = open(self.dir / "engine.out", "w", encoding="utf-8")
        self.proc = subprocess.Popen(args, stdout=self.out, stderr=self.out, env=self.env, cwd=str(self.dir))
        PROCS.append(self.proc)  # reaped by reap_all() whatever happens next
        self.token = ""
        try:
            self._wait_ready(name, expect_status)
        except BaseException:
            # Not yet in ENGINES, so main()'s cleanup cannot see it: never leave it running.
            if self.proc.poll() is None:
                self.proc.kill()
                self.proc.wait(timeout=5)
            self.out.close()
            raise

    def _wait_ready(self, name, expect_status):
        deadline = time.time() + 30
        while time.time() < deadline:
            if self.proc.poll() is not None:
                break
            if self.token_file.exists() and self.token_file.read_text().strip():
                self.token = self.token_file.read_text().strip()
                if self.token not in TOKENS:
                    TOKENS.append(self.token)
                try:
                    if http(self.port, "GET", "/", headers=self.bearer(), timeout=2).status == expect_status:
                        return
                except OSError:
                    pass
            time.sleep(0.1)
        raise AssertionError(f"engine {name} did not start: " + safe(self.output()))

    def output(self):
        self.out.flush()
        text = (self.dir / "engine.out").read_text(encoding="utf-8", errors="replace")
        log = self.log_dir / "custom-mcps.log"
        if log.exists():
            text += log.read_text(encoding="utf-8", errors="replace")
        return text

    def log_text(self):
        log = self.log_dir / "custom-mcps.log"
        return (log.read_text(encoding="utf-8", errors="replace") if log.exists() else "") + \
            (self.dir / "engine.out").read_text(encoding="utf-8", errors="replace")

    def bearer(self, extra=None):
        return {"Authorization": f"Bearer {self.token}", **(extra or {})}

    def origin(self):
        return f"http://127.0.0.1:{self.port}"

    def get(self, path, headers=None, **kw):
        return http(self.port, "GET", path, headers=headers, **kw)

    def post(self, path, body=None, headers=None, **kw):
        return http(self.port, "POST", path, body=body, headers=headers, **kw)

    def calls(self):
        log = self.bridge_dir / "bridge-calls.jsonl"
        if not log.exists():
            return []
        return [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines() if line.strip()]

    def set_mode(self, mode: dict):
        (self.bridge_dir / "bridge-mode.json").write_text(json.dumps(mode), encoding="utf-8")

    def mint(self, dest=None):
        r = self.post("/__control/console-login", {} if dest is None else {"dest": dest}, headers=self.bearer())
        doc = r.json() or {}
        return r, doc.get("code")

    def login(self):
        """A fresh console session: (sid, csrf). The sign-in page (200, meta refresh to
        /#csrf=<token>) is the only place the CSRF token is ever handed out (S3)."""
        _r, code = self.mint()
        assert code, "console-login minted no code"
        r = self.get(f"/_console/login?code={urllib.parse.quote(code)}")
        sid = cookie_value(r, COOKIE)
        target = bounce_target(r) or ""
        csrf = target[len("/#csrf="):] if target.startswith("/#csrf=") else ""
        assert r.status == 200 and sid and csrf, f"login failed: {r.status} {target!r}"
        return sid, csrf

    def cookie(self, sid, extra=None):
        return {"Cookie": f"{COOKIE}={sid}", **(extra or {})}

    def write_headers(self, sid, csrf, extra=None):
        return {"Cookie": f"{COOKIE}={sid}", "Content-Type": "application/json", CSRF_HEADER: csrf,
                XRW[0]: XRW[1], "Origin": self.origin(), "Sec-Fetch-Site": "same-origin", **(extra or {})}

    def alive(self):
        return self.proc.poll() is None

    def stop(self):
        if self.alive():
            try:
                http(self.port, "POST", "/__shutdown", {}, headers=self.bearer(), timeout=3)
                self.proc.wait(timeout=8)
            except Exception:  # noqa: BLE001
                pass
        if self.alive():
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        self.out.close()


def cookie_value(resp: Resp, name: str):
    for header in resp.all("set-cookie"):
        first = header.split(";", 1)[0].strip()
        if first.startswith(name + "="):
            return first[len(name) + 1:]
    return None


def bounce_target(resp: Resp):
    """The URL of the sign-in page's <meta http-equiv="refresh" content="0;url=...">, or None."""
    m = re.search(r'<meta http-equiv="refresh" content="0;\s*url=([^"]*)">', resp.text, re.I)
    return m.group(1) if m else None


def cookie_header(resp: Resp, name: str):
    for header in resp.all("set-cookie"):
        if header.strip().startswith(name + "="):
            return header
    return None


def leaks(resp: Resp, engine: Engine | None = None) -> list[str]:
    """Which secrets appear anywhere in a response (status line excluded)."""
    blob = resp.raw.decode("utf-8", "replace") + "\n" + "\n".join(f"{k}: {v}" for k, v in resp.header_list)
    found = [k for k, v in CANARY.items() if v in blob]
    if engine is not None and engine.token in blob:
        found.append("gateway token")
    return found


def security_headers_ok(resp: Resp, asset=False):
    want = {"x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
            "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin",
            "content-security-policy": CSP}
    problems = [f"{k}: {resp.h(k)!r}" for k, v in want.items() if (resp.h(k) or "") != v]
    cache = resp.h("cache-control") or ""
    if asset:
        if "immutable" not in cache or "max-age=31536000" not in cache:
            problems.append(f"cache-control: {cache!r}")
    elif "no-store" not in cache:
        problems.append(f"cache-control: {cache!r}")
    return problems


ARTIFACTS_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; frame-ancestors 'none'"


def artifacts_headers_ok(resp: Resp, engine_page=False) -> bool:
    """S1 (R2): every /artifacts response carries exactly one CSP, nosniff and NO
    Cross-Origin-Resource-Policy (a sandboxed page has an opaque origin; CORP would
    block its own subresources). Served content gets the sandbox CSP. The one
    exception (engine's decisions entry, 2026-12-23) is the engine's own script-free
    legacy ?token= sign-in page: the console header set minus CORP."""
    csps = resp.all("content-security-policy")
    if len(csps) != 1 or resp.h("x-content-type-options") != "nosniff" or resp.h("cross-origin-resource-policy"):
        return False
    if engine_page:
        return (csps[0] == CSP and resp.h("referrer-policy") == "no-referrer" and resp.h("x-frame-options") == "DENY"
                and resp.h("cross-origin-opener-policy") == "same-origin")
    return csps[0] == ARTIFACTS_CSP


def raw_exchange(port: int, data: bytes, timeout=4.0) -> bytes:
    """Send raw bytes on one connection; read until the server closes it or goes quiet."""
    s = socket.create_connection(("127.0.0.1", port), timeout=timeout)
    chunks = []
    try:
        s.sendall(data)
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                b = s.recv(65536)
            except socket.timeout:
                break
            if not b:
                break
            chunks.append(b)
    finally:
        s.close()
    return b"".join(chunks)


def smuggle_checks(E, auth_on: bool):
    """S2 regression: a rejected request whose body is a whole second request must
    not get that inner request executed (it would skip the outer Origin/Host/auth
    checks). Exactly one response comes back, and the connection closes."""
    host = f"127.0.0.1:{E.port}"
    inner_headers = f"Host: {host}\r\n" + (f"Authorization: Bearer {E.token}\r\n" if auth_on else "")
    inner = (f"GET /mcp HTTP/1.1\r\n{inner_headers}\r\n").encode()
    outers = [("an evil Origin", "POST", "/mcp/alpha", "Origin: http://evil.example\r\n"),
              ("a non-loopback Host", "POST", "/mcp/alpha", None),
              ("an unknown path", "POST", "/no-such-route", "")]
    if auth_on:
        outers.append(("no Bearer", "POST", "/mcp/alpha", ""))
    for label, method, path, extra in outers:
        head_host = "evil.example" if extra is None else host
        head = (f"{method} {path} HTTP/1.1\r\nHost: {head_host}\r\n{extra or ''}"
                f"Content-Type: application/json\r\nContent-Length: {len(inner)}\r\n\r\n").encode()
        out = raw_exchange(E.port, head + inner)
        statuses = re.findall(rb"HTTP/1\.[01] (\d{3})", out)
        check(len(statuses) == 1 and statuses[0] in (b"401", b"403", b"404"),
              f"auth {'on' if auth_on else 'off'}, {label}: one refusal, the smuggled inner request never runs",
              [s.decode() for s in statuses])


def procs_with(text: str) -> list:
    """PIDs (other than ours) whose command line contains text."""
    try:
        out = subprocess.run(["ps", "-axo", "pid=,args="], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired):
        return []
    pids = []
    for line in out.splitlines():
        pid, _, args = line.strip().partition(" ")
        if pid.isdigit() and int(pid) != os.getpid() and text in args and pid_running(int(pid)):
            pids.append(int(pid))
    return pids


def pid_running(pid: int) -> bool:
    """True while pid is a live process. A killed orphan can linger as a zombie until
    PID 1 reaps it (a container's PID 1 may never do so), and that counts as dead."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    try:
        state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True,
                               timeout=5).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return True
    return bool(state) and not state.startswith("Z")


ENGINES: list[Engine] = []


def reap_all() -> None:
    """Stop every engine this run started: gracefully when it is a registered Engine,
    then kill and wait for any process still alive (also those whose start crashed)."""
    for e in ENGINES:
        try:
            e.stop()
        except Exception:  # noqa: BLE001
            pass
    for proc in PROCS:
        if proc.poll() is None:
            try:
                proc.kill()
                proc.wait(timeout=5)
            except Exception:  # noqa: BLE001
                pass
    # Bridge stubs (own process group, so an engine stop does not reach an in-flight
    # one) and their grandchildren all carry this run's temp dir in their argv.
    try:
        out = subprocess.run(["pgrep", "-f", "--", TEMP.name], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired):
        out = ""
    for word in out.split():
        if word.isdigit() and int(word) != os.getpid():
            try:
                os.kill(int(word), signal.SIGKILL)
            except OSError:
                pass


def _exit_on_signal(signum, _frame):
    # SIGTERM/SIGHUP (run.sh's watchdog, a closed terminal) become SystemExit so the
    # finally block in main() and atexit still stop every engine.
    raise SystemExit(128 + signum)


atexit.register(reap_all)


def start(*a, **kw) -> Engine:
    e = Engine(*a, **kw)
    ENGINES.append(e)
    return e


# ══════════════════════════════════════════════════════════════════════════════
def main_engine_checks(E: Engine):
    B = E.bearer
    with section("request smuggling over a raw socket (auth on)"):
        smuggle_checks(E, auth_on=True)

    with section("health and negotiation for / and /mcp"):
        r = E.get("/", headers=B())
        h = r.json() or {}
        check(r.status == 200 and h.get("engine") == "gojo-mcp", "GET / with the Bearer is the health JSON", r)
        check(h.get("console") == "/" and (h.get("features") or {}).get("console") is True,
              "health reports the console at / and features.console=true", h.get("features"))
        check((h.get("api") or {}).get("console") == 1, "health reports api.console=1", h.get("api"))
        check((h.get("features") or {}).get("console_login_bounce") is True,
              "health advertises features.console_login_bounce (safe sign-in)", h.get("features"))
        check(h.get("endpoint") == f"http://127.0.0.1:{E.port}/mcp/<mcp-name>"
              and h.get("claude_code_endpoint") == h.get("endpoint")
              and h.get("legacy_endpoint") == f"http://127.0.0.1:{E.port}/<mcp-name>",
              "health endpoints: /mcp/<name> for every client, legacy_endpoint names the alias", h)
        check(h.get("profile") is None and h.get("mcp_endpoint") == h.get("endpoint"),
              "without --profile-name: health profile is null and mcp_endpoint is the same /mcp/<name> (0.39)", h)
        check((h.get("features") or {}).get("mcp_routes") == len(h.get("servers") or []) > 0
              and (h.get("features") or {}).get("artifacts") is False and "legacy_aliases" in h,
              "health features: mcp_routes counts served routes, artifacts off, legacy_aliases present", h)
        check(not leaks(r, E), "health JSON leaks no secret", leaks(r, E))

        r = E.get("/", headers=B({"Accept": "text/html,application/xhtml+xml"}))
        check(r.status == 200 and isinstance(r.json(), dict) and r.json().get("engine") == "gojo-mcp",
              "a Bearer wins over Accept: text/html (JSON, so gwInfo/curl keep working)", r)
        r = E.get("/", headers={"Accept": "text/html"})
        check(r.status == 401 and "text/html" in (r.h("content-type") or ""), "browser without a session: 401 HTML page", r)
        check("<script" not in r.text.lower() and "gojo console open" in r.text,
              "the login-needed page has no script and names gojo console open", r)
        check(not security_headers_ok(r), "the login-needed page carries the console security headers", security_headers_ok(r))
        r = E.get("/", headers={"Accept": "*/*"})
        check(r.status == 401, "curl-style request without credentials: 401 as before", r)
        for path in ("/mcp", "/mcp/"):
            r = E.get(path, headers=B())
            doc = r.json() or {}
            check(r.status == 200 and doc.get("schema") == 1 and isinstance(doc.get("servers"), list),
                  f"GET {path} with the Bearer is the catalog JSON", r)
            r = E.get(path, headers={"Accept": "text/html"})
            check(r.status == 401 and "<script" not in r.text.lower(), f"GET {path} in a browser without a session: 401 page", r)
            r = E.get(path)
            check(r.status == 401, f"GET {path} without credentials: 401", r)

    with section("catalog shape and redaction (GET /mcp)"):
        r = E.get("/mcp", headers=B())
        doc = r.json() or {}
        check(not leaks(r, E), "the catalog leaks no secret (env, argv, user_config, header, URL token, gateway token)", leaks(r, E))
        check("access_token" not in r.text and "127.0.0.1:9" not in r.text,
              "no upstream URL (or its query) is in the catalog", "upstream URL present")
        check(set(doc) >= {"schema", "gateway", "workspace", "clients", "servers", "warnings"},
              "catalog top-level keys", sorted(doc))
        g = doc.get("gateway") or {}
        check(g.get("base") == f"http://127.0.0.1:{E.port}"
              and g.get("endpoint_template") == f"http://127.0.0.1:{E.port}/mcp/<name>"
              and g.get("auth_required") is True and g.get("fingerprint") and g.get("engine_sha256"),
              "catalog gateway block", g)
        check("profile" in g and g.get("profile") is None, "without --profile-name the catalog gateway.profile is null", g)
        check(doc.get("workspace") == {"name": "wsone"}, "catalog workspace comes from the manifest", doc.get("workspace"))
        check([c.get("id") for c in doc.get("clients") or []] == CLIENT_IDS
              and [c.get("scope") for c in doc["clients"]] == ["workspace", "user", "user", "user"],
              "catalog clients: four ids, Claude Code workspace-scoped", doc.get("clients"))
        servers = {s.get("name"): s for s in doc.get("servers") or []}
        check([s.get("name") for s in doc.get("servers") or []] == sorted(servers)
              and set(servers) == {"alpha", "beta", "mcp", "web", "bun", "winonly"},
              "servers = served routes plus unavailable ones, sorted", sorted(servers))
        extra = {n: sorted(set(s) - SERVER_KEYS) for n, s in servers.items() if set(s) - SERVER_KEYS}
        check(not extra, "every server object carries only allowlisted fields", extra)
        a = servers.get("alpha") or {}
        check(a.get("url") == f"http://127.0.0.1:{E.port}/mcp/alpha" and a.get("legacy_url") == f"http://127.0.0.1:{E.port}/alpha",
              "a server has its /mcp/<name> url and the legacy alias url", a)
        check(a.get("mcp_url") == a.get("url"), "without --profile-name mcp_url equals url (/mcp/<name>)", a)
        check(a.get("kind") == "command" and a.get("served") is True and a.get("unavailable") is None
              and a.get("required_env") == ["ALPHA_SECRET"], "alpha: kind, served, required_env names only", a)
        check(a.get("tools") == {"count": 1, "restricted": True}, "tool count from allow_tools", a.get("tools"))
        check(a.get("selected") is True and a.get("configured") is True
              and a.get("clients") == {"claude-code": True, "cursor": False, "claude-desktop": True, "codex": True},
              "selected/configured/clients come from the manifest", a)
        check((servers.get("beta") or {}).get("selected") is False, "a route the manifest does not enable is selected=false",
              servers.get("beta"))
        check((servers.get("mcp") or {}).get("legacy_url") is None, "a reserved name (mcp) has legacy_url null", servers.get("mcp"))
        w = servers.get("winonly") or {}
        check(w.get("served") is False and isinstance(w.get("unavailable"), str) and w.get("unavailable"),
              "an unavailable route is listed with its reason", w)
        b = servers.get("bun") or {}
        check(b.get("kind") == "mcpb" and isinstance(b.get("bundle"), dict)
              and set(b["bundle"]) <= {"name", "version", "type"} and b["bundle"].get("version") == "1.2.0",
              "a bundle route names its bundle without sha or user_config", b)
        pins = {sha256((E.catalog.parent / "bundles" / f).read_bytes()) for f in ("bun.mcpb", "winonly.mcpb")}
        check(not any(p in json.dumps(doc) for p in pins) and "sha256" not in json.dumps([x.get("bundle") for x in doc.get("servers") or []]),
              "no bundle sha in the catalog",
              [(x.get("name"), [k for k, v in x.items() if "sha256" in json.dumps(v)]) for x in doc.get("servers") or []
               if "sha256" in json.dumps(x)])
        check(b.get("tools") == {"count": 2, "restricted": False}, "tool count from the bundle manifest", b.get("tools"))
        check(((servers.get("beta") or {}).get("tools") or {}).get("count") is None,
              "tool count is null when neither allow_tools nor a bundle says", (servers.get("beta") or {}).get("tools"))
        check((b.get("bundle") or {}).get("name") == "bun-bundle", "bundle name from its manifest", b.get("bundle"))

    with section("canonical routes and the deprecated alias"):
        r = E.post("/mcp/alpha", INIT, headers=B(RPC_HEADERS))
        check(r.status == 200 and "alpha-fake" in r.text and not r.h("deprecation"),
              "/mcp/<name> serves the route without deprecation headers", r)
        r = E.post("/alpha", INIT, headers=B(RPC_HEADERS))
        link = r.h("link") or ""
        check(r.status == 200 and "alpha-fake" in r.text and r.h("deprecation") == "true"
              and "/mcp/alpha>" in link and 'rel="successor-version"' in link,
              "/<name> still works, with Deprecation: true and a successor Link", (r, r.headers))
        r = E.post("/mcp/mcp", INIT, headers=B(RPC_HEADERS))
        check(r.status == 200 and "route-named-mcp" in r.text, "a route named mcp is served at /mcp/mcp", r)
        r = E.post("/mcp", INIT, headers=B(RPC_HEADERS))
        check("route-named-mcp" not in r.text, "POST /mcp never reaches the route named mcp (no alias)", r)
        r = E.get("/manifest.json", headers=B())
        check(r.status == 200 and (r.json() or {}).get("schemaVersion") == 1, "/manifest.json unchanged with the Bearer", r)
        legacy_logs = E.log_text().count("deprecated")
        E.post("/alpha", INIT, headers=B(RPC_HEADERS))
        check(E.log_text().count("deprecated") == legacy_logs, "the deprecation is logged once per route, not per request",
              f"{legacy_logs} -> {E.log_text().count('deprecated')}")

    with section("one-time login code and session cookie"):
        r = E.post("/__control/console-login", {})
        check(r.status == 401, "console-login without the Bearer: 401", r)
        r = E.post("/__control/console-login", {}, headers={"Authorization": "Bearer wrong"})
        check(r.status == 401, "console-login with a wrong Bearer: 401", r)
        r, code = E.mint()
        doc = r.json() or {}
        check(r.status == 200 and isinstance(code, str) and re.fullmatch(r"[A-Za-z0-9_-]{22,}", code or "")
              and doc.get("expires_in") == LOGIN_TTL, "console-login mints a URL-safe 128-bit code valid 60 s", doc)
        check(code != E.token and not leaks(r, E), "the code is not the token and the reply holds no secret", leaks(r, E))
        r = E.get(f"/_console/login?code={code}")
        sid = cookie_value(r, COOKIE)
        raw_cookie = cookie_header(r, COOKIE) or ""
        attrs = {a.strip().split("=", 1)[0].lower(): (a.strip().split("=", 1) + [""])[1] for a in raw_cookie.split(";")[1:]}
        target = bounce_target(r) or ""
        page_csrf = target[len("/#csrf="):] if target.startswith("/#csrf=") else ""
        csrf = page_csrf  # the later sections write with this session
        check(r.status == 200 and not r.h("location") and "text/html" in (r.h("content-type") or "")
              and re.fullmatch(r"[A-Za-z0-9_-]{16,256}", page_csrf) is not None,
              "a valid code answers 200 with a meta refresh to /#csrf=<token> (no 302; the code leaves the URL)", r)
        check(b"<script" not in r.raw.lower() and code not in r.text and E.token not in r.text and not security_headers_ok(r),
              "the sign-in page is script-free, no-store, no-referrer, under the console CSP, without code or token",
              security_headers_ok(r))
        check(bool(sid) and attrs.get("path") == "/" and "httponly" in attrs and attrs.get("samesite", "").lower() == "strict"
              and attrs.get("max-age") == str(SESSION_MAX_AGE), "session cookie: Path=/, HttpOnly, SameSite=Strict, 8 h",
              raw_cookie.replace(sid or "\0", "<sid>"))
        check(bool(sid) and sid != E.token and E.token not in raw_cookie and len(sid) >= 43,
              "the cookie holds a 256-bit random id, never the gateway token", len(sid or ""))
        r2 = E.get(f"/_console/login?code={code}")
        check(r2.status in (401, 403, 404) and not cookie_value(r2, COOKIE), "a code works exactly once", r2)
        r3 = E.get("/_console/login?code=" + "A" * 22)
        check(r3.status in (401, 403, 404) and not cookie_value(r3, COOKIE), "an unknown code is refused without a cookie", r3)
        sid2, _csrf2 = E.login()
        check(sid2 != sid, "each login mints a new session id (no fixation)", "same sid")
        # R1: gojo's opener navigation arrives with Sec-Fetch-Site none (or none at all);
        # cross-site/same-site sign-ins are refused BEFORE the code is looked at.
        _r, xcode = E.mint()
        for site in ("cross-site", "same-site"):
            r = E.get(f"/_console/login?code={xcode}", headers={"Sec-Fetch-Site": site})
            check(r.status == 403 and r.error_code() == "forbidden_origin" and not cookie_value(r, COOKIE),
                  f"a sign-in with Sec-Fetch-Site: {site} is refused (403 forbidden_origin)", r)
        r = E.get(f"/_console/login?code={xcode}", headers={"Sec-Fetch-Site": "none"})
        check(r.status == 200 and cookie_value(r, COOKIE),
              "... without spending the code: it still signs in from an OS-launched navigation (none)", r)
        check(code not in E.log_text() and "code=<redacted>" in E.log_text(),
              "the login code is redacted in the gateway log", "code visible or not redacted")
        check(E.token not in E.log_text(), "the gateway token is never logged", "token in log")

        s = E.get(f"{API}/session", headers=E.cookie(sid))
        sd = s.json() or {}
        check(s.status == 200 and sd.get("schema") == 1 and sd.get("expires_at") and "csrf" not in sd
              and page_csrf not in s.text, "GET session reports expiry but never the CSRF token (cookie alone cannot write)", sd)
        check(page_csrf not in (E.token, sid), "the CSRF token is neither the gateway token nor the session id", "")
        check((sd.get("features") or {}).get("console_login_bounce") is True,
              "session advertises features.console_login_bounce", sd.get("features"))
        gw = sd.get("gateway") or {}
        check(gw.get("port") == E.port and gw.get("auth_required") is True and gw.get("engine_sha256")
              and (sd.get("features") or {}).get("console") is True and (sd.get("features") or {}).get("bridge") is True,
              "session reports gateway and features", sd)
        check(not leaks(s, E) and not security_headers_ok(s) and "application/json" in (s.h("content-type") or ""),
              "session JSON: no secret, console security headers, JSON content type", security_headers_ok(s))
        r = E.get(f"{API}/session")
        check(r.status == 401 and r.error_code() == "unauthorized", "console API without a session: 401 unauthorized", r)
        r = E.get(f"{API}/session", headers=B())
        check(r.status == 401, "the Bearer alone does not open the console API (session required)", r)
        r = E.get(f"{API}/session", headers=E.cookie("forged" + "x" * 40))
        check(r.status == 401, "a forged session id: 401", r)
        r = E.get(f"{API}/session", headers={"Cookie": f"gojo_artifacts={E.token}"})
        check(r.status == 401, "the artifacts cookie does not open the console API", r)

        html = E.get("/", headers=E.cookie(sid, {"Accept": "text/html", "Sec-Fetch-Site": "none"}))
        check(html.status == 200 and html.raw == E.bundle["index"], "browser with a session at / gets index.html", html)
        check(not security_headers_ok(html), "index.html carries CSP and every security header", security_headers_ok(html))
        html = E.get("/mcp", headers=E.cookie(sid, {"Accept": "text/html", "Origin": E.origin()}))
        check(html.status == 200 and html.raw == E.bundle["index"], "browser with a session at /mcp gets the same shell", html)
        j = E.get("/", headers=E.cookie(sid, {"Accept": "application/json"}))
        check(j.status == 200 and (j.json() or {}).get("engine") == "gojo-mcp" and not leaks(j, E),
              "non-HTML GET / with a session: health JSON", j)
        j = E.get("/mcp", headers=E.cookie(sid, {"Accept": "application/json"}))
        check(j.status == 200 and (j.json() or {}).get("schema") == 1 and not leaks(j, E),
              "non-HTML GET /mcp with a session: catalog JSON", j)

    with section("the session cookie opens nothing else"):
        C = E.cookie(sid)
        probes = [("POST", "/mcp/alpha", INIT), ("POST", "/alpha", INIT), ("GET", "/manifest.json", None),
                  ("GET", "/.well-known/gojo-mcp-manifest.json", None), ("POST", "/__control/console-login", {}),
                  ("POST", "/__control/artifacts", {"enabled": False}), ("POST", "/__shutdown", {})]
        for method, path, body in probes:
            r = http(E.port, method, path, body=body, headers=dict(C, **RPC_HEADERS))
            check(r.status == 401, f"session cookie alone: {method} {path} is 401", r)
        check(E.alive(), "the gateway is still running after a cookie-only shutdown attempt", "engine exited")

    with section("Origin, Host and Sec-Fetch-Site"):
        own = E.origin()
        r = E.get(f"{API}/session", headers=E.cookie(sid, {"Origin": own, "Sec-Fetch-Site": "same-origin"}))
        check(r.status == 200, "the console API accepts its own exact origin", r)
        for origin in ("http://evil.example", "null", f"http://localhost:{E.port}", f"https://127.0.0.1:{E.port}",
                       f"http://127.0.0.1:{E.port + 1}", f"http://127.0.0.1:{E.port}/"):
            r = E.get(f"{API}/session", headers=E.cookie(sid, {"Origin": origin}))
            check(r.status == 403 and r.error_code() == "forbidden_origin", f"console API refuses Origin {origin!r}", r)
        r = E.get(f"{API}/session", headers=E.cookie(sid, {"Host": f"localhost:{E.port}", "Origin": f"http://localhost:{E.port}"}))
        check(r.status == 200, "Origin must equal http://<Host> (localhost Host + localhost Origin is fine)", r)
        r = E.get(f"{API}/session", headers=E.cookie(sid, {"Sec-Fetch-Site": "cross-site"}))
        check(r.status == 403, "Sec-Fetch-Site: cross-site is refused", r)
        r = E.get(f"{API}/session", headers=E.cookie(sid, {"Sec-Fetch-Site": "same-site"}))
        check(r.status == 403, "Sec-Fetch-Site: same-site is refused", r)
        for path, body in (("/mcp/alpha", INIT), ("/alpha", INIT)):
            r = E.post(path, body, headers=B(dict(RPC_HEADERS, Origin=own)))
            check(r.status == 403, f"even the console's own Origin is refused on {path}", r)
        for path in ("/manifest.json", "/artifacts/"):
            r = E.get(path, headers=B({"Origin": own}))
            check(r.status == 403, f"own Origin is refused on GET {path}", r)
        for path in ("/__shutdown", "/__control/console-login", "/__control/artifacts"):
            r = E.post(path, {}, headers=B({"Origin": own}))
            check(r.status == 403, f"own Origin is refused on POST {path}", r)
        check(E.alive(), "an Origin-carrying shutdown did not stop the gateway", "engine exited")
        for path in ("/", f"{API}/session", "/_console/login?code=x", f"/_console/assets/{E.bundle['js']}"):
            r = E.get(path, headers=E.cookie(sid, {"Host": f"evil.example:{E.port}", "Accept": "text/html"}))
            check(r.status == 403, f"non-loopback Host is refused on {path.split('?')[0]}", r)
        r = E.get(f"{API}/session", headers=E.cookie(sid, {"Host": f"127.0.0.1:{E.port + 1}"}))
        check(r.status == 403, "a Host with the wrong port is refused", r)

    with section("static assets"):
        r = E.get(f"/_console/assets/{E.bundle['js']}")
        check(r.status == 200 and r.raw == E.bundle["js_bytes"] and "javascript" in (r.h("content-type") or ""),
              "the hashed JS is served without auth, from the verified table", r)
        check(not security_headers_ok(r, asset=True), "assets: immutable cache and security headers", security_headers_ok(r, asset=True))
        r = E.get(f"/_console/assets/{E.bundle['css']}")
        check(r.status == 200 and r.raw == E.bundle["css_bytes"] and "text/css" in (r.h("content-type") or ""),
              "the hashed CSS is served with text/css", r)
        for path in ("/_console/assets/../index.html", "/_console/assets/%2e%2e/index.html",
                     "/_console/assets/..%2f..%2ftoken", "/_console/assets/%2e%2e%2f%2e%2e%2fengine.out",
                     "/_console/assets/../../token", "/_console/assets/nope.js", "/_console/assets/",
                     "/_console/assets/build-info.json", "/_console/assets//etc/passwd", "/_console/assets/%00.js",
                     f"/_console/assets/{E.bundle['js']}/", f"/_console/assets/{E.bundle['js'].upper()}",
                     "/_console/index.html", "/_console/../token"):
            r = http(E.port, "GET", path)
            check(r.status in (400, 401, 403, 404) and E.token not in r.text and "gojo console stub" not in r.text
                  and r.raw != E.bundle["index"], f"asset lookup refuses {path}", r)

    with section("console API through the stub bridge"):
        calls0 = len(E.calls())
        r = E.get(f"{API}/overview", headers=E.cookie(sid))
        doc = r.json() or {}
        check(r.status == 200 and doc.get("schema") == 1, "GET overview answers", r)
        names = [w.get("name") for w in doc.get("workspaces") or []]
        check(names == ["wsone", "wstwo"] and (doc.get("workspaces") or [{}])[0].get("default") is True,
              "overview lists the bridge's workspaces with the default marker", doc.get("workspaces"))
        gw = doc.get("gateway") or {}
        check(gw.get("running") is True and gw.get("port") == E.port and gw.get("auth_required") is True
              and isinstance(gw.get("mcp_routes"), int) and isinstance(gw.get("unavailable"), dict) and "winonly" in gw["unavailable"],
              "overview gateway block is the engine's live state", gw)
        check("profile" in gw and gw.get("profile") is None
              and all("serving" not in row for row in doc.get("profiles") or []),
              "without --profile-name: overview gateway.profile is null and no profile row is marked serving",
              (gw, doc.get("profiles")))
        art = doc.get("artifacts") or {}
        check(art.get("mounted") is False, "overview artifacts block reports the live (absent) mount", art)
        check(not leaks(r, E), "overview leaks nothing", leaks(r, E))
        calls = E.calls()[calls0:]
        check(len(calls) == 1, "one bridge process per state request", len(calls))
        if calls:
            c = calls[-1]
            check(c["argv"][:5] == ["console", "api", "overview", "--api", "1"], "bridge argv: console api overview --api 1", c["argv"])
            env = c["env"]
            extra = sorted(set(env) - set(E.bridge_env) - ENV_NOISE)
            check(not extra, "the bridge env is exactly the --console-bridge-json env (no engine env)", extra)
            check(env.get("HOME") == str(HOME) and env.get("GOJO_CONFIG_HOME") == str(ROOT / "config"),
                  "the bridge gets the temp HOME and registry dir it was given", {k: env.get(k) for k in ("HOME", "GOJO_CONFIG_HOME")})
            secret_hits = [k for k, v in env.items() if any(s in v for s in [*CANARY.values(), E.token])]
            check("ALPHA_SECRET" not in env and "BUN_TOKEN" not in env and not secret_hits,
                  "no route credential or token reaches the bridge env", secret_hits)

        r = E.get(f"{API}/workspaces/wsone", headers=E.cookie(sid))
        doc = r.json() or {}
        check(r.status == 200 and (doc.get("workspace") or {}).get("name") == "wsone" and "doctor" in doc,
              "GET workspaces/<name> answers with a doctor slot", r)
        c = (E.calls() or [{}])[-1]
        check(c.get("argv", [])[:5] == ["console", "api", "workspace", "--api", "1"]
              and "--name" in c["argv"] and c["argv"][c["argv"].index("--name") + 1] == "wsone",
              "bridge argv: console api workspace --api 1 --name wsone", c.get("argv"))

        W = E.write_headers(sid, csrf)
        r = E.post(f"{API}/workspaces/wsone/doctor", {}, headers=W)
        dd = (r.json() or {}).get("doctor") or {}
        check(r.status == 200 and (r.json() or {}).get("schema") == 1 and dd.get("ok") is True
              and isinstance(dd.get("checks"), list),
              "POST doctor with session + CSRF answers {schema:1, doctor:{...}} (contract 2026-12-22)", r)
        c = (E.calls() or [{}])[-1]
        check(c.get("argv") == ["console", "api", "doctor", "--api", "1", "--name", "wsone"],
              "bridge argv for doctor: console api doctor --api 1 --name wsone", c.get("argv"))
        r = E.get(f"{API}/workspaces/wsone", headers=E.cookie(sid))
        check(((r.json() or {}).get("doctor") or {}).get("ok") is True, "the last doctor run is cached on the workspace", r)

        r = E.post(f"{API}/workspaces/wsone/mcp/alpha/clients/cursor", {"enabled": False}, headers=W)
        d = r.json() or {}
        check(r.status == 200 and d.get("server") == "alpha" and d.get("client") == "cursor" and d.get("enabled") is False,
              "client toggle reaches the bridge with server, client and enabled", r)
        c = (E.calls() or [{}])[-1]
        check(c.get("argv") == ["console", "api", "client-set", "--api", "1", "--name", "wsone"],
              "bridge argv for client-set carries only --name (server/client go on stdin)", c.get("argv"))
        stdin_doc = c.get("stdin")
        try:
            stdin_doc = json.loads(stdin_doc) if isinstance(stdin_doc, str) else stdin_doc
        except ValueError:
            pass
        check(stdin_doc == {"server": "alpha", "client": "cursor", "enabled": False},
              'bridge stdin for client-set is exactly {"server","client","enabled"}', c.get("stdin"))
        r = E.post(f"{API}/workspaces/wsone/mcp/clients/sync", {}, headers=W)
        check(r.status == 200 and (r.json() or {}).get("ok") is True and isinstance((r.json() or {}).get("lines"), list),
              "clients sync answers {ok, lines}", r)

        n0 = len(E.calls())
        bad = [("GET", f"{API}/workspaces/..%2f..%2fetc", None), ("GET", f"{API}/workspaces/bad%20name", None),
               ("GET", f"{API}/workspaces/-rf", None), ("GET", f"{API}/workspaces/.hidden", None),
               ("POST", f"{API}/workspaces/wsone/mcp/bad$name/clients/cursor", {"enabled": True}),
               ("POST", f"{API}/workspaces/wsone/mcp/alpha/clients/vscode", {"enabled": True}),
               ("POST", f"{API}/workspaces/wsone/mcp/alpha/clients/cursor", {"enabled": "yes"}),
               ("POST", f"{API}/workspaces/wsone/mcp/alpha/clients/cursor", {}),
               ("POST", f"{API}/workspaces/wsone/mcp/alpha/clients/cursor", [True])]
        for method, path, body in bad:
            r = http(E.port, method, path, body=body, headers=W if method == "POST" else E.cookie(sid))
            check(r.status in (400, 404) and r.error_code() in ("bad_request", "not_found"),
                  f"invalid request is refused before any bridge call: {method} {path.replace(API, '')} {body!r}", r)
        check(len(E.calls()) == n0, "none of the invalid requests spawned the bridge", len(E.calls()) - n0)
        r = E.get(f"{API}/nothing-here", headers=E.cookie(sid))
        check(r.status == 404 and r.error_code() == "not_found", "unknown console API path: 404 not_found", r)
        r = E.get(f"{API}/jobs/j_00000000", headers=E.cookie(sid))
        check(r.status == 404, "an unknown job id: 404", r)

    with section("CSRF matrix on a write"):
        good = E.write_headers(sid, csrf)
        path = f"{API}/workspaces/wsone/doctor"
        n0 = len(E.calls())
        cases = {
            "no CSRF header": ({k: v for k, v in good.items() if k != CSRF_HEADER}, 403, "csrf"),
            "wrong CSRF token": (dict(good, **{CSRF_HEADER: "x" * len(csrf)}), 403, "csrf"),
            "CSRF of another session": (dict(good, **{CSRF_HEADER: E.login()[1]}), 403, "csrf"),
            "no X-Requested-With": ({k: v for k, v in good.items() if k != XRW[0]}, 403, None),
            "wrong X-Requested-With": (dict(good, **{XRW[0]: "XMLHttpRequest"}), 403, None),
            "foreign Origin": (dict(good, Origin="http://evil.example"), 403, "forbidden_origin"),
            "Origin: null": (dict(good, Origin="null"), 403, "forbidden_origin"),
            "no Origin": ({k: v for k, v in good.items() if k != "Origin"}, 403, None),
            "Sec-Fetch-Site: cross-site": (dict(good, **{"Sec-Fetch-Site": "cross-site"}), 403, None),
            "text/plain body": (dict(good, **{"Content-Type": "text/plain"}), None, None),
            "form body": (dict(good, **{"Content-Type": "application/x-www-form-urlencoded"}), None, None),
            "no cookie": ({k: v for k, v in good.items() if k != "Cookie"}, 401, "unauthorized"),
            "Bearer instead of cookie": (dict({k: v for k, v in good.items() if k != "Cookie"}, Authorization=f"Bearer {E.token}"), 401, None),
        }
        for label, (headers, status, code) in cases.items():
            r = E.post(path, {}, headers=headers)
            ok = (r.status == status if status else 400 <= r.status < 500) and (code is None or r.error_code() == code)
            check(ok and isinstance(r.json(), dict) and "error" in r.json(), f"write refused: {label}", r)
        check(len(E.calls()) == n0, "no refused write reached the bridge", len(E.calls()) - n0)
        r = E.post(path, {}, headers=good)
        check(r.status == 200, "the same write with every header passes", r)
        r = http(E.port, "OPTIONS", path, headers={"Origin": "http://evil.example",
                                                    "Access-Control-Request-Method": "POST"})
        check(r.status >= 400 and not r.h("access-control-allow-origin"), "no CORS preflight is ever answered", r)
        r = E.post(path, b"x" * (CONSOLE_BODY_MAX + 1), headers=good)
        check(r.status == 413 and r.error_code() == "too_large", "a console body over 64 KiB: 413 too_large", r)
        r = E.post(path, b"{not json", headers=good)
        check(r.status == 400 and r.error_code() == "bad_request", "malformed JSON body: 400 bad_request", r)

    with section("engine scrubs bridge output"):
        # The canaries ride in allowlisted fields (unknown fields are dropped anyway).
        E.set_mode({"overview": {"raw": json.dumps({"schema": 1, "profiles": [], "workspaces": [{
            "name": "wsone", "path": f"/x/l={CANARY['route_literal']}/a={CANARY['argv_secret']}",
            "team": f"t={E.token} s={CANARY['route_secret']}", "profile": "base", "default": True, "valid": True}]})}})
        r = E.get(f"{API}/overview", headers=E.cookie(sid))
        check(r.status == 200 and not leaks(r, E) and "<redacted>" in r.text,
              "the gateway token and every route secret are scrubbed from bridge output", (r.status, leaks(r, E)))
        E.set_mode({"overview": {"exit": 1, "stdout": "Traceback: boom " + CANARY["route_secret"]}})
        r = E.get(f"{API}/overview", headers=E.cookie(sid))
        check(r.status in (500, 502, 503) and isinstance(r.json(), dict) and "error" in r.json() and not leaks(r, E),
              "a failing bridge yields a JSON error and no raw output", r)
        E.set_mode({"overview": {"exit": 3, "stdout": json.dumps({"error": {"code": "bridge_unavailable",
                                                                           "message": "api mismatch: restart the gateway: gojo mcp restart"}})}})
        r = E.get(f"{API}/overview", headers=E.cookie(sid))
        check(r.status == 503 and r.error_code() == "bridge_unavailable", "an API-version refusal maps to 503 bridge_unavailable", r)
        for code, exit_code, status, want in (("bad_request", 2, 400, "bad_request"), ("not_found", 2, 404, "not_found"),
                                              ("busy", 1, 503, "busy"), ("weird_code", 1, 500, "internal")):
            E.set_mode({"overview": {"exit": exit_code, "stdout": json.dumps({"error": {
                "code": code, "message": f"bridge says no {CANARY['route_secret']}"}})}})
            r = E.get(f"{API}/overview", headers=E.cookie(sid))
            msg = ((r.json() or {}).get("error") or {}).get("message", "") if isinstance(r.json(), dict) else ""
            check(r.status == status and r.error_code() == want and "bridge says no" in msg and not leaks(r, E),
                  f"a bridge {code} error maps to {status} {want}, message kept and scrubbed", r)
        E.set_mode({"overview": {"raw": "not json at all"}})
        r = E.get(f"{API}/overview", headers=E.cookie(sid))
        check(r.status >= 500 and isinstance(r.json(), dict) and "not json at all" not in r.text,
              "non-JSON bridge output is not passed through", r)
        E.set_mode({"overview": {"huge": 1536 * 1024}})
        r = E.get(f"{API}/overview", headers=E.cookie(sid), timeout=30)
        check(r.status >= 500 and len(r.raw) < 1024 * 1024, "a bridge answer over the 1 MiB response cap is refused", (r.status, len(r.raw)))
        E.set_mode({"overview": {"huge": 3 * 1024 * 1024}})
        r = E.get(f"{API}/overview", headers=E.cookie(sid), timeout=30)
        check(r.status >= 500 and len(r.raw) < 1024 * 1024, "bridge stdout over 2 MiB is cut off and refused", (r.status, len(r.raw)))
        E.set_mode({})

    with section("bridge concurrency"):
        E.set_mode({"overview": {"sleep": 2.5}})
        results = []

        def hit():
            try:
                results.append(E.get(f"{API}/overview", headers=E.cookie(sid), timeout=30))
            except Exception as exc:  # noqa: BLE001
                results.append(exc)
        threads = [threading.Thread(target=hit) for _ in range(4)]
        for t in threads:
            t.start()
            time.sleep(0.05)
        for t in threads:
            t.join(timeout=40)
        statuses = sorted(r.status for r in results if isinstance(r, Resp))
        busy = [r for r in results if isinstance(r, Resp) and r.status == 503]
        check(statuses.count(200) >= 1 and statuses.count(200) <= 2 and busy and all(b.error_code() == "busy" for b in busy),
              "at most 2 bridge processes at once; the rest get 503 busy", statuses)
        E.set_mode({})

    with section("refresh job"):
        W = E.write_headers(sid, csrf)
        E.set_mode({"refresh": {"sleep": 1.5}})
        r = E.post(f"{API}/workspaces/wsone/refresh", {}, headers=W)
        job = (r.json() or {}).get("job") or {}
        check(r.status == 202 and re.fullmatch(r"j_[0-9a-f]{8}", job.get("id") or "") and job.get("workspace") == "wsone"
              and job.get("state") in ("queued", "running"), "POST refresh: 202 with a queued job", r)
        r2 = E.post(f"{API}/workspaces/wsone/refresh", {}, headers=W)
        check(r2.status == 409 and r2.error_code() == "busy", "a second refresh for the same workspace: 409 busy", r2)
        final = {}
        for _ in range(100):
            j = E.get(f"{API}/jobs/{job.get('id')}", headers=E.cookie(sid))
            final = (j.json() or {}).get("job") or {}
            if final.get("state") in ("succeeded", "failed"):
                break
            time.sleep(0.2)
        steps = final.get("steps") or []
        check(final.get("state") == "succeeded" and final.get("kind") == "refresh", "the job finishes", final)
        check([s.get("name") for s in steps] == ["sync", "clients", "doctor"] and all(s.get("state") == "ok" for s in steps),
              "the job reports sync, clients and doctor steps", steps)
        check(all(isinstance(s.get("lines"), list) for s in steps) and (final.get("doctor") or {}).get("ok") is True,
              "steps carry their output lines and the job its doctor result", final)
        c = [x for x in E.calls() if x["argv"][2:3] == ["refresh"]]
        check(c and c[-1]["argv"][:5] == ["console", "api", "refresh", "--api", "1"], "bridge argv for refresh", c[-1]["argv"] if c else None)
        other_sid, _ = E.login()
        j = E.get(f"{API}/jobs/{job.get('id')}")
        check(j.status == 401, "job results need a session", j)
        E.set_mode({})

    with section("one change at a time (mutation lock)"):
        msid, mcsrf = E.login()   # its own session: the write budget of the others stays untouched
        MW = E.write_headers(msid, mcsrf)
        E.set_mode({"refresh": {"sleep": 2 * MUTATION_WAIT + 8}})   # long enough for two waits below
        r = E.post(f"{API}/workspaces/wsone/refresh", {}, headers=MW)
        mjob = ((r.json() or {}).get("job") or {}).get("id")
        check(r.status == 202, "a slow refresh starts", r)
        r = E.post(f"{API}/workspaces/wstwo/refresh", {}, headers=MW)
        check(r.status == 409 and r.error_code() == "busy", "a refresh of another workspace meanwhile: 409 busy (one at a time)", r)
        r = E.get(f"{API}/overview", headers=E.cookie(msid))
        check(r.status == 200, "reads still run while a change is in progress", r)
        t0 = time.time()
        r = E.post(f"{API}/workspaces/wsone/mcp/alpha/clients/cursor", {"enabled": False}, headers=MW, timeout=MUTATION_WAIT + 20)
        waited = time.time() - t0
        check(r.status == 409 and r.error_code() == "busy" and MUTATION_WAIT - 1 <= waited < MUTATION_WAIT + 5,
              f"a client toggle during a refresh waits about {MUTATION_WAIT} s, then 409 busy", (r, round(waited, 1)))
        t0 = time.time()
        r = E.post(f"{API}/workspaces/wsone/env", {"set": {"ALPHA_KEY": envv("busy")}}, headers=MW, timeout=MUTATION_WAIT + 20)
        waited = time.time() - t0
        check(r.status == 409 and r.error_code() == "busy" and MUTATION_WAIT - 1 <= waited < MUTATION_WAIT + 5 and not leaks(r, E),
              f"a variable write during a refresh takes the same lock: about {MUTATION_WAIT} s, then 409 busy", (r, round(waited, 1)))
        for _ in range(150):
            j = (E.get(f"{API}/jobs/{mjob}", headers=E.cookie(msid)).json() or {}).get("job") or {}
            if j.get("state") in ("succeeded", "failed"):
                break
            time.sleep(0.2)
        r = E.post(f"{API}/workspaces/wsone/mcp/alpha/clients/cursor", {"enabled": False}, headers=MW)
        check(r.status == 200, "after the refresh the toggle goes through", r)
        E.set_mode({})

    with section("bridge timeout kills the process tree"):
        E.set_mode({"overview": {"sleep": STATE_TIMEOUT + 15, "grandchild": True}})
        t0 = time.time()
        r = E.get(f"{API}/overview", headers=E.cookie(sid), timeout=STATE_TIMEOUT + 30)
        took = time.time() - t0
        check(r.status == 504 and r.error_code() == "timeout" and took < STATE_TIMEOUT + 10,
              f"a state op over {STATE_TIMEOUT} s: 504 timeout", (r, round(took, 1)))
        pid_file = E.bridge_dir / "grandchild.pid"
        alive = pid_file.exists()
        if alive:
            gpid = int(pid_file.read_text())
            deadline = time.time() + 5
            while alive and time.time() < deadline:
                alive = pid_running(gpid)
                if alive:
                    time.sleep(0.2)
        check(pid_file.exists() and not alive, "the bridge's own children are killed too",
              "grandchild still running" if pid_file.exists() else "the stub never started its grandchild")
        if alive:
            try:
                os.kill(int(pid_file.read_text()), signal.SIGKILL)
            except OSError:
                pass
        E.set_mode({})

    with section("write rate limit and logout"):
        sid3, csrf3 = E.login()
        W = E.write_headers(sid3, csrf3)
        statuses = [E.post(f"{API}/workspaces/wsone/doctor", {}, headers=W).status for _ in range(WRITES_PER_MINUTE + 1)]
        check(statuses[:WRITES_PER_MINUTE].count(200) == WRITES_PER_MINUTE and statuses[-1] == 429,
              "30 writes per minute per session, then 429", statuses[-3:])
        r = E.post(f"{API}/workspaces/wsone/doctor", {}, headers=E.write_headers(*E.login()))
        check(r.status == 200, "the limit is per session", r)
        sid4, csrf4 = E.login()
        r = E.post(f"{API}/logout", {}, headers=E.write_headers(sid4, csrf4))
        cleared = cookie_header(r, COOKIE) or ""
        check(r.status == 200 and (r.json() or {}).get("ok") is True and ("max-age=0" in cleared.lower() or "expires=" in cleared.lower()),
              "logout answers ok and clears the cookie", (r, cleared))
        r = E.get(f"{API}/session", headers=E.cookie(sid4))
        check(r.status == 401, "a logged-out session is revoked server-side", r)
        r = E.post(f"{API}/logout", {}, headers={"Cookie": f"{COOKIE}={sid3}", "Content-Type": "application/json"})
        check(r.status in (401, 403) and E.get(f"{API}/session", headers=E.cookie(sid3)).status == 200,
              "logout itself needs CSRF (a bare cross-site POST cannot log the user out)", r)

    with section("session cap"):
        first, _ = E.login()
        for _ in range(MAX_SESSIONS):
            E.login()
        r = E.get(f"{API}/session", headers=E.cookie(first))
        check(r.status == 401, f"at most {MAX_SESSIONS} sessions: the oldest is evicted", r)


def auth_off_checks():
    with section("client auth off: console disabled, / and /mcp as before"):
        E = start("authoff", env={"GOJO_MCP_REQUIRE_TOKEN": "0"})
        r = E.get("/", headers={"Accept": "text/html"})
        check(r.status == 200 and (r.json() or {}).get("engine") == "gojo-mcp", "GET / in a browser stays the health JSON", r)
        check(((r.json() or {}).get("features") or {}).get("console") is False and (r.json() or {}).get("console") is None,
              "health reports the console off", (r.json() or {}).get("features"))
        r = E.get("/mcp")
        check(r.status == 200 and (r.json() or {}).get("schema") == 1 and not leaks(r, E),
              "GET /mcp is the catalog JSON without credentials, as every route is", r)
        for path in (f"{API}/session", "/_console/login?code=x", f"/_console/assets/{E.bundle['js']}", f"{API}/overview"):
            r = E.get(path)
            check(r.status == 403 and r.error_code() == "auth_off", f"{path.split('?')[0]}: 403 auth_off", r)
        r = E.post("/__control/console-login", {}, headers=E.bearer())
        check(r.status == 403 and not (r.json() or {}).get("code"), "no login code is minted when auth is off", r)
        r = E.post("/__shutdown", {})
        check(r.status == 401 and E.alive(), "shutdown still needs the Bearer when auth is off", r)
        smuggle_checks(E, auth_on=False)

    with section("non-loopback bind: console disabled"):
        E = start("remote", host="0.0.0.0", env={"GOJO_MCP_ALLOW_REMOTE": "1", "GOJO_MCP_REQUIRE_TOKEN": "0"})
        r = E.get("/", headers=E.bearer())
        check(r.status == 200 and ((r.json() or {}).get("features") or {}).get("console") is False,
              "a non-loopback gateway reports the console off", r)
        r = E.post("/__control/console-login", {}, headers=E.bearer())
        check(r.status == 403 and not (r.json() or {}).get("code"), "no login code on a non-loopback gateway", r)
        r = E.get(f"{API}/session")
        check(r.status == 403 and r.error_code() == "auth_off", "console API: 403 auth_off", r)


def disabled_console_checks():
    for label, kw, env in (("tampered JS", {"tamper": "js"}, None), ("tampered index.html", {"tamper": "index"}, None),
                           ("missing console dir", {"console_dir": ROOT / "does-not-exist"}, None),
                           ("--no-console", {"extra": ["--no-console"]}, None),
                           ("GOJO_MCP_CONSOLE=0", {}, {"GOJO_MCP_CONSOLE": "0"})):
        with section(f"console disabled: {label}"):
            slug = re.sub(r"[^a-z0-9]+", "-", label.lower()).strip("-")
            E = start(f"off-{slug}", env=env, **kw)
            r = E.get("/", headers=E.bearer())
            h = r.json() or {}
            check(r.status == 200 and (h.get("features") or {}).get("console") is False and h.get("console") is None,
                  f"{label}: the gateway serves MCP but reports the console off", h.get("features"))
            r = E.post("/mcp/alpha", INIT, headers=E.bearer(RPC_HEADERS))
            check(r.status == 200, f"{label}: MCP routes are unaffected", r)
            r, code = E.mint()
            check(r.status == 404 and r.error_code() == "not_found" and not code,
                  f"{label}: console-login answers 404 not_found, no code", r)
            js = (E.bundle or {}).get("js") or "app-00000000.js"
            r = E.get(f"/_console/assets/{js}")
            check(r.status == 404 and b"gojo console stub" not in r.raw, f"{label}: no asset is served (404)", r)
            r = E.get(f"{API}/session")
            check(r.status == 404 and r.error_code() == "not_found", f"{label}: the console API answers 404 not_found", r)
            r = E.get("/", headers={"Accept": "text/html"})
            check(r.status == 401 and "text/html" not in (r.h("content-type") or ""),
                  f"{label}: / in a browser is the plain 401 as before (no HTML)", r)
            if kw.get("tamper") or kw.get("console_dir"):
                check(re.search(r"WARN|warn", E.output()) is not None and "console" in E.output().lower(),
                      f"{label}: one warning names the console", safe(E.output()[-400:]))
            E.stop()


def no_bridge_checks():
    for label, kw in (("no --console-bridge-json", {"bridge": False}),
                      ("invalid --console-bridge-json", {"bridge": False, "extra": ["--console-bridge-json", "{not json"]}),
                      ("bridge argv[0] not absolute", {"bridge": False, "extra": [
                          "--console-bridge-json", json.dumps({"argv": ["python3", "x.py"], "env": {}, "api": 1})]})):
        with section(f"console without a usable bridge: {label}"):
            slug = re.sub(r"[^a-z0-9]+", "-", label.lower()).strip("-")
            E = start(f"nb-{slug}", **kw)
            r = E.get("/", headers=E.bearer())
            check(r.status == 200 and ((r.json() or {}).get("features") or {}).get("console") is True,
                  f"{label}: the engine starts and still serves the console shell", r)
            r = E.post("/mcp/alpha", INIT, headers=E.bearer(RPC_HEADERS))
            check(r.status == 200, f"{label}: MCP routes are unaffected", r)
            sid, _csrf = E.login()
            r = E.get(f"{API}/overview", headers=E.cookie(sid))
            msg = ((r.json() or {}).get("error") or {}).get("message", "") if isinstance(r.json(), dict) else ""
            check(r.status == 503 and r.error_code() == "bridge_unavailable" and "gojo mcp restart" in msg,
                  f"{label}: console API calls answer 503 bridge_unavailable naming gojo mcp restart", r)
            s = E.get(f"{API}/session", headers=E.cookie(sid)).json() or {}
            check((s.get("features") or {}).get("env_write") is not True,
                  f"{label}: the session does not offer env_write (the UI hides the editor)", s.get("features"))
            r = E.post(f"{API}/workspaces/wsone/env", {"set": {"ALPHA_KEY": envv("nb")}}, headers=E.write_headers(sid, _csrf))
            check(r.status == 503 and r.error_code() == "bridge_unavailable" and not leaks(r, E),
                  f"{label}: a variable write answers 503 bridge_unavailable", r)
            check(re.search(r"WARN|warn", E.output()) is not None and "console" in E.output().lower(),
                  f"{label}: one warning names the console", safe(E.output()[-400:]))
            E.stop()


def bridge_file_checks():
    with section("--console-bridge-file (real launches keep the bridge env off argv)"):
        E = start("bfile", bridge=False, bridge_file_mode=0o600)
        sid, _ = E.login()
        r = E.get(f"{API}/overview", headers=E.cookie(sid))
        check(r.status == 200 and (E.calls() or [{}])[-1].get("argv", [])[:3] == ["console", "api", "overview"],
              "a 0600 bridge file drives the bridge", r)
        check(_ps_args(E.proc.pid) and "GOJO_SECRETS_FILE" not in " ".join(_ps_args(E.proc.pid)),
              "the bridge env is not on the engine's command line", "")
        E.stop()
        E = start("bfile-open", bridge=False, bridge_file_mode=0o644)
        sid, _ = E.login()
        r = E.get(f"{API}/overview", headers=E.cookie(sid))
        check(r.status == 503 and r.error_code() == "bridge_unavailable", "a bridge file open to group/other is refused (503)", r)
        check("chmod 600" in E.output() or "group/other" in E.output(), "... with a warning that says why", safe(E.output()[-400:]))
        E.stop()
        E = start("bfile-both", bridge=True, bridge_file_mode=0o600)
        check("--console-bridge-json ignored" in E.output(), "given both, the file wins and the JSON flag is ignored with a warning",
              safe(E.output()[-400:]))
        E.stop()


def _ps_args(pid: int) -> list[str]:
    try:
        return [subprocess.run(["ps", "-o", "args=", "-p", str(pid)], capture_output=True, text=True, timeout=5).stdout]
    except (OSError, subprocess.TimeoutExpired):
        return []


def artifacts_session_checks():
    """S1/S3b: /artifacts rides on the browser session; a legacy ?token= becomes one; no token cookie ever."""
    with section("artifacts on the browser session (no token cookie)"):
        art = ROOT / "art"
        (art / "reports").mkdir(parents=True)
        (art / "reports" / "notes.md").write_text("# notes\n", encoding="utf-8")
        # XML family: a browser can render these as documents (XSLT can run script)
        xml_files = {"feed.xml": '<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="style.xsl"?><r/>\n',
                     "style.xsl": '<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"/>\n',
                     "feed.rss": '<?xml version="1.0"?><rss version="2.0"><channel/></rss>\n',
                     "t.xslt": '<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"/>\n'}
        (art / "xml").mkdir()
        for name, text in xml_files.items():
            (art / "xml" / name).write_text(text, encoding="utf-8")
        E = start("artsess", extra=["--artifacts", str(art), "--no-console"])
        r, code = E.mint("artifacts")
        check(r.status == 200 and (r.json() or {}).get("dest") == "artifacts" and code,
              'console-login {"dest":"artifacts"} works even with the console off', r)
        page = E.get(f"/_console/login?code={code}")
        sid = cookie_value(page, COOKIE)
        check(page.status == 200 and bounce_target(page) == "/artifacts/" and sid and "csrf" not in page.text,
              "an artifacts sign-in bounces to /artifacts/ with a session cookie and no CSRF token", page)
        check(cookie_value(page, "gojo_artifacts") in (None, ""), "no raw-token artifacts cookie is set", page.all("set-cookie"))
        for path, want in (("/artifacts/reports/notes.md", 200), ("/artifacts/reports/", 200), ("/artifacts/", 200),
                           ("/artifacts/xml/", 200), ("/artifacts/reports", 302), ("/artifacts/nothing", 404),
                           ("/artifacts/xml/missing.xml", 404),
                           *((f"/artifacts/xml/{name}", 200) for name in xml_files)):
            r = E.get(path, headers=E.cookie(sid))
            check(r.status == want and artifacts_headers_ok(r),
                  f"{path} with the session: {want}, sandbox CSP, nosniff, no CORP", (r, r.headers))
        r = E.get("/artifacts/reports/notes.md")
        check(r.status == 401 and artifacts_headers_ok(r),
              "without a session: 401, still under the sandbox CSP", (r, r.headers))
        for path in ("/manifest.json", "/mcp/alpha", "/alpha"):
            r = E.post(path, INIT, headers=E.cookie(sid, RPC_HEADERS)) if path != "/manifest.json" else E.get(path, headers=E.cookie(sid))
            check(r.status == 401, f"the artifacts session never opens {path}", r)
        r = E.get(f"/artifacts/reports/notes.md?token={E.token}&x=1")
        legacy_sid = cookie_value(r, COOKIE)
        check(r.status == 200 and bounce_target(r) == "/artifacts/reports/notes.md?x=1" and legacy_sid
              and E.token not in r.text and cookie_value(r, "gojo_artifacts") in (None, ""),
              "a legacy ?token= link becomes a session and bounces to the same path without the token", r)
        check(artifacts_headers_ok(r, engine_page=True),
              "... that engine page: exactly one CSP (the console's), nosniff, DENY, no CORP",
              (r, r.headers))
        r = E.get("/artifacts/reports/notes.md", headers={"Cookie": f"gojo_artifacts={E.token}"})
        check(r.status == 401, "a raw-token artifacts cookie from an old engine opens nothing", r)
        for body in ({"dest": "elsewhere"}, {"dest": "console", "x": 1}, {"dest": "https://evil.example/"}):
            r = E.post("/__control/console-login", body, headers=E.bearer())
            check(r.status == 400 and r.error_code() == "bad_request", f"console-login refuses {body}", r)
        r, code = E.mint()
        check(r.status == 404 and not code, "with the console off, a console sign-in is 404 (artifacts still work)", r)
        r = http(E.port, "POST", "/mcp/alpha", body=b'{"jsonrpc":"2.0","id":1,"method":"ping"}' * 50,
                 headers={"Origin": "http://evil.example", "Content-Type": "application/json"})
        check(r.status == 403 and (r.h("connection") or "").lower() == "close",
              "a refused request with an unread body closes the connection (no request smuggling)", (r, r.headers))
        E.stop()


# Names the console must refuse even if a catalog declares them: the plan's deny-list, C4 (names AND
# prefixes in any case), C9(e) (more names and prefixes) and C12 (suffixes, any case).
ENV_DENIED_SAMPLES = (
    "PATH", "HOME", "SHELL", "TMPDIR", "IFS", "BASH_ENV", "PROMPT_COMMAND", "EDITOR", "NODE_OPTIONS", "NODE_PATH",
    "NODE_EXTRA_CA_CERTS", "PYTHONPATH", "PYTHONSTARTUP", "PERL5OPT", "RUBYOPT", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS",
    "CLASSPATH", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "HTTP_PROXY", "https_proxy", "Http_Proxy",
    "no_proxy", "ALL_PROXY", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "GIT_SSH_COMMAND", "SSH_AUTH_SOCK",
    "GOJO_MCP_TOKEN", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "ANTHROPIC_API_KEY", "XDG_CONFIG_HOME", "LC_ALL",
    "npm_config_registry", "NPM_CONFIG_PREFIX", "UV_INDEX_URL", "PIP_INDEX_URL", "SystemRoot", "COMSPEC",
    "PYTHONDONTWRITEBYTECODE",
    # C4: any case, names and prefixes alike
    "path", "Home", "ld_preload", "Gojo_Anything", "git_dir",
    # C9(e)
    "NODE_ANYTHING", "PYTHONWARNINGS", "DOTNET_ROOT", "CORECLR_PROFILER", "COR_PROFILER", "CLOUDSDK_CONFIG",
    "KUBECONFIG", "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE", "GCONV_PATH", "PS4", "SHELLOPTS", "BASHOPTS",
    "BROWSER", "LESSOPEN", "LESSCLOSE", "SSLKEYLOGFILE",
    # C12: suffixes
    "FTP_PROXY", "MAVEN_OPTS", "maven_opts", "FOO_OPTIONS", "SUDO_ASKPASS", "GH_PAGER", "SVN_EDITOR", "GH_BROWSER",
    "FOO_PRELOAD",
)


def env_rows(doc) -> dict:
    """{(server, NAME): row} from a workspace or env-set answer."""
    out = {}
    for server in (((doc or {}).get("mcp") or {}).get("servers") or []):
        for row in server.get("env") or []:
            out[(server.get("name"), row.get("name"))] = row
    return out


def env_write_checks():
    """Phase M: POST /workspaces/<ws>/env through a stub bridge (engine side of the contract)."""
    env_path = f"{API}/workspaces/wsone/env"
    with section("env write: session feature, a set, what the bridge receives"):
        (ROOT / "envw-art").mkdir(exist_ok=True)
        E = start("envw", env={"ALPHA_KEY": envv("A"), "ENVONLY_TOKEN": envv("shell")},
                  extra=["--artifacts", str(ROOT / "envw-art")])
        store = E.bridge_dir / "env-store.json"
        store.write_text(json.dumps({"ALPHA_KEY": envv("A")}), encoding="utf-8")
        sid, csrf = E.login()
        W = E.write_headers(sid, csrf)
        s = E.get(f"{API}/session", headers=E.cookie(sid)).json() or {}
        check((s.get("features") or {}).get("env_write") is True, "session advertises features.env_write with a bridge",
              s.get("features"))
        before = len(E.calls())
        r = E.post(env_path, {"set": {"ALPHA_KEY": envv("B")}}, headers=W)
        doc = r.json() or {}
        check(r.status == 200 and doc.get("schema") == 1 and doc.get("changed") == {"set": ["ALPHA_KEY"], "cleared": []}
              and doc.get("restart_command") == "gojo mcp restart" and isinstance((doc.get("mcp") or {}).get("servers"), list),
              "a set answers 200 {schema:1, changed, mcp.servers, restart_command}", r)
        check(not leaks(r, E) and "env_digests" not in r.text, "the answer carries no value, no token and no digest", r)
        calls = E.calls()[before:]
        call = calls[-1] if calls else {}
        check(len(calls) == 1 and call.get("argv") == ["console", "api", "env-set", "--api", "1", "--name", "wsone"],
              "the bridge runs exactly: console api env-set --api 1 --name wsone", [c.get("argv") for c in calls])
        try:
            sent = json.loads(call.get("stdin") or "")
        except ValueError:
            sent = None
        nonce1 = (sent or {}).get("nonce") if isinstance(sent, dict) else None
        check(isinstance(sent, dict) and set(sent) == {"set", "clear", "nonce"} and sent.get("set") == {"ALPHA_KEY": envv("B")}
              and sent.get("clear") == [] and re.fullmatch(r"[0-9a-f]{64}", str(nonce1)) is not None,
              "stdin is exactly {set, clear, nonce} with a 64-hex nonce (values only there, never on argv)",
              sorted(sent) if isinstance(sent, dict) else sent)
        rows = env_rows(doc)
        a, g = rows.get(("alpha", "ALPHA_KEY"), {}), rows.get(("gamma", "GAMMA_KEY"), {})
        check(a.get("settable") is True and a.get("reason") is None and g.get("settable") is False
              and g.get("reason") == "not_selected",
              "rows relay the bridge's settable and reason (C8/C13): alpha settable, gamma's not_selected", (a, g))
        r = E.post(env_path, {"clear": ["SHARED_TOKEN"]}, headers=W)
        call = (E.calls() or [{}])[-1]
        try:
            sent = json.loads(call.get("stdin") or "")
        except ValueError:
            sent = {}
        check(r.status == 200 and (r.json() or {}).get("changed") == {"set": [], "cleared": ["SHARED_TOKEN"]}
              and sent.get("set") == {} and sent.get("clear") == ["SHARED_TOKEN"],
              "a clear-only request: 200, the bridge gets set {} and the clear list", r)
        check(sent.get("nonce") != nonce1, "every request gets a fresh nonce", "nonce reused")
        r = E.post(env_path, {"set": {"ALPHA_KEY": envv("x") + "y" * (8192 - len(envv("x")))}}, headers=W)
        check(r.status == 200, "a value of exactly 8192 characters is accepted", r)
        r = E.post(env_path, {"set": {"ALPHA_KEY": envv("ok") + " p\u00e4ssw\u00f6rd $HOME \u20ac {x} $"}}, headers=W)
        check(r.status == 200 and not leaks(r, E),
              "a value with spaces, non-ASCII letters and a $ that is not ${ is accepted", r)
        sixteen = {f"N{i:02d}_KEY": envv(str(i)) for i in range(16)}
        r = E.post(env_path, {"set": sixteen}, headers=W)
        check(r.status == 200, "16 names in one request are accepted", r)
        big = lambda count: {f"B{i:02d}_KEY": envv(f"b{i}") + "z" * (8192 - len(envv(f"b{i}"))) for i in range(count)}
        r = E.post(env_path, {"set": big(7)}, headers=W)
        check(r.status == 200, "seven 8192-character values (a body under 64 KiB) are accepted", r)
        before = len(E.calls())
        r = E.post(env_path, {"set": big(8)}, headers=W)
        check(r.status == 413 and r.error_code() == "too_large" and not leaks(r, E) and len(E.calls()) == before,
              "eight 8192-character values (a body over 64 KiB): 413 too_large, no bridge call (C6)", r)
        store.write_text(json.dumps({"ALPHA_KEY": envv("A")}), encoding="utf-8")

    with section("env write: refusals happen in the engine, before any bridge call"):
        long_ok = "v" * 100
        shape_cases = {
            "an empty object": {},
            "no names at all": {"set": {}, "clear": []},
            "an unknown key": {"set": {"ALPHA_KEY": long_ok}, "extra": 1},
            "set is not an object": {"set": [["ALPHA_KEY", long_ok]]},
            "clear is not a list": {"clear": "ALPHA_KEY"},
            "a non-string in clear": {"clear": [1]},
            "the same name in set and clear": {"set": {"ALPHA_KEY": envv("both")}, "clear": ["ALPHA_KEY"]},
            "a name listed twice in clear (C5)": {"clear": ["ALPHA_KEY", "ALPHA_KEY"]},
            "17 names": {"set": {f"M{i:02d}_KEY": "v" for i in range(17)}},
            "17 names across set and clear": {"set": {f"M{i:02d}_KEY": "v" for i in range(9)},
                                              "clear": [f"C{i:02d}_KEY" for i in range(8)]},
        }
        # Names that fail the pattern: refused as bad_request and never echoed (C6).
        bad_names = {"a name starting with a digit": "1ECHOED_NAME", "a name with a dash": "ECHOED-NAME",
                     "a name with a space": "ECHOED NAME", "a non-ASCII name": "\u00c4ECHOED_NAME",
                     "a 129-character name": "ECHOED_NAME" + "Q" * 118, "a name with a quote": 'ECHOED"NAME',
                     "a name with a NUL": "ECHOED\x00NAME"}
        value_cases = {
            "an empty value (never a clear)": "",
            "a whitespace-only value": " \t ",
            "a value with LF": envv("lf") + "\nX",
            "a value with CR": envv("cr") + "\rX",
            "a value with NUL": envv("nul") + "\x00X",
            "an 8193-character value": envv("big") + "z" * (8193 - len(envv("big"))),
            # C9(d): every C0 control (tab too), DEL, C1 controls, U+2028/U+2029, lone surrogates
            "a value with a tab": envv("tab") + "\tX",
            "a value with U+0001": envv("c0") + "\x01X",
            "a value with ESC": envv("esc") + "\x1b[31mX",
            "a value with U+001F": envv("us") + "\x1fX",
            "a value with DEL": envv("del") + "\x7fX",
            "a value with U+0080": envv("c1a") + "\x80X",
            "a value with NEL (U+0085)": envv("nel") + "\x85X",
            "a value with U+009F": envv("c1z") + "\x9fX",
            "a value with U+2028": envv("ls") + "\u2028X",
            "a value with U+2029": envv("ps") + "\u2029X",
            "a value with a lone high surrogate": envv("hi") + "\ud800X",
            "a value with a lone low surrogate": envv("lo") + "\udfffX",
            # C11(a): a stored value is never a variable reference
            "a value containing ${": envv("ref") + "${ALPHA_KEY}",
            "a value that is only ${X}": "${ENVONLY_TOKEN}",
            "a value with ${ and no closing brace": envv("open") + "${",
            # C10: a value that is not a string is a bad value too
            "a number as value": 123,
            "null as value": None,
            "a list as value": [envv("list")],
            "an object as value": {"v": envv("obj")},
            "true as value": True,
        }
        budget = {"n": WRITES_PER_MINUTE, "h": None}

        def W():
            """Write headers of a session with write budget left (C10: a fresh session every ~25 writes)."""
            if budget["n"] >= WRITES_PER_MINUTE - 5:
                s_, c_ = E.login()
                budget.update(n=0, h=E.write_headers(s_, c_))
            budget["n"] += 1
            return budget["h"]
        before = len(E.calls())
        for label, body in shape_cases.items():
            r = E.post(env_path, body, headers=W())
            check(r.status == 400 and r.error_code() == "bad_request" and not leaks(r, E), f"refused (400 bad_request): {label}", r)
        for label, name in bad_names.items():
            r = E.post(env_path, {"set": {name: long_ok}}, headers=W())
            check(r.status == 400 and r.error_code() == "bad_request" and "ECHOED" not in r.text,
                  f"refused (400 bad_request), the name not echoed: {label}", r)
            r = E.post(env_path, {"clear": [name]}, headers=W())
            check(r.status == 400 and r.error_code() == "bad_request" and "ECHOED" not in r.text,
                  f"... and in clear: {label}", r)
        r = E.post(env_path, {"set": {"": long_ok}}, headers=W())
        check(r.status == 400 and r.error_code() == "bad_request", "refused (400 bad_request): an empty name", r)
        for label, value in value_cases.items():
            r = E.post(env_path, {"set": {"ALPHA_KEY": value}}, headers=W())
            check(r.status == 400 and r.error_code() == "invalid_value" and not leaks(r, E),
                  f"refused (400 invalid_value, C10): {label}", r)
        r = E.post(env_path, {"set": {"ALPHA_KEY": envv("good"), "SHARED_TOKEN": envv("bad") + "\n"}}, headers=W())
        check(r.status == 400 and r.error_code() == "invalid_value" and not leaks(r, E),
              "one bad value refuses the whole request (400 invalid_value)", r)
        r = E.post(env_path, b"[]", headers=W())
        check(r.status == 400 and r.error_code() == "bad_request", "refused (400): a JSON array body", r)
        r = E.post(env_path, b'{"set": {"ALPHA_KEY": "v"', headers=W())
        check(r.status == 400 and r.error_code() == "bad_request", "refused (400): invalid JSON", r)
        for name in ENV_DENIED_SAMPLES:
            for body in ({"set": {name: envv("deny")}}, {"clear": [name]}):
                r = E.post(env_path, body, headers=W())
                check(r.status == 400 and r.error_code() == "denied_variable" and not leaks(r, E),
                      f"deny-list: {name} refused in {next(iter(body))} (400 denied_variable)", r)
        r = E.post(env_path, {"set": {"ALPHA_KEY": envv("ok"), "LD_PRELOAD": envv("deny")}}, headers=W())
        check(r.status == 400 and r.error_code() == "denied_variable" and not leaks(r, E),
              "a denied name next to a good one refuses the whole request (400 denied_variable)", r)
        check(len(E.calls()) == before, "none of the refused requests reached the bridge",
              [c.get("argv") for c in E.calls()[before:]][:5])

    with section("env write: 30 writes a minute per session (C10)"):
        sid, csrf = E.login()
        good = E.write_headers(sid, csrf)
        before = len(E.calls())
        answers = [E.post(env_path, {"set": {"ALPHA_KEY": ""}}, headers=good) for _ in range(WRITES_PER_MINUTE)]
        check(all(r.status == 400 for r in answers), f"{WRITES_PER_MINUTE} writes in a minute are served (here: refused values)",
              sorted({r.status for r in answers}))
        r = E.post(env_path, {"set": {"ALPHA_KEY": envv("rl")}}, headers=good)
        check(r.status == 429 and r.error_code() == "rate_limited" and not leaks(r, E),
              f"write {WRITES_PER_MINUTE + 1} of the minute: 429 rate_limited", r)
        check(len(E.calls()) == before, "the rate-limited write never reached the bridge", "bridge called")
        sid2, csrf2 = E.login()
        r = E.post(env_path, {"set": {"ALPHA_KEY": ""}}, headers=E.write_headers(sid2, csrf2))
        check(r.status == 400, "the limit is per session: another session still writes", r)

    with section("env write: the console write checks"):
        sid, csrf = E.login()   # a fresh write budget
        good = E.write_headers(sid, csrf)
        body = {"set": {"ALPHA_KEY": envv("w")}}
        variants = {
            "no session": ({k: v for k, v in good.items() if k != "Cookie"}, 401, "unauthorized"),
            "no CSRF header": ({k: v for k, v in good.items() if k != CSRF_HEADER}, 403, "csrf"),
            "a wrong CSRF token": (dict(good, **{CSRF_HEADER: "x" * len(csrf)}), 403, "csrf"),
            "the CSRF token of another session": (dict(good, **{CSRF_HEADER: E.login()[1]}), 403, "csrf"),
            "Content-Type text/plain": (dict(good, **{"Content-Type": "text/plain"}), 403, None),
            "no X-Requested-With": ({k: v for k, v in good.items() if k != XRW[0]}, 403, None),
            "a foreign Origin": (dict(good, Origin="http://evil.example"), 403, "forbidden_origin"),
            "Sec-Fetch-Site: cross-site": (dict(good, **{"Sec-Fetch-Site": "cross-site"}), 403, "forbidden_origin"),
            "Sec-Fetch-Site: same-site": (dict(good, **{"Sec-Fetch-Site": "same-site"}), 403, "forbidden_origin"),
        }
        before = len(E.calls())
        for label, (headers, status, code) in variants.items():
            r = E.post(env_path, body, headers=headers)
            check(r.status == status and (code is None or r.error_code() == code) and not leaks(r, E),
                  f"{label}: {status}{' ' + code if code else ''}", r)
        _r, acode = E.mint("artifacts")
        asid = cookie_value(E.get(f"/_console/login?code={acode}"), COOKIE) if acode else None
        r = E.post(env_path, body, headers=dict(good, Cookie=f"{COOKIE}={asid}"))
        check(r.status == 403 and r.error_code() == "csrf", "an artifacts (read-only) session cannot write variables", r)
        s = E.get(f"{API}/session", headers=E.cookie(asid)).json() if asid else None
        check(isinstance(s, dict) and (s.get("features") or {}).get("env_write") is not True,
              "... and its session does not offer features.env_write (C6: needs a CSRF token)", s)
        check(len(E.calls()) == before, "no refused write reached the bridge", [c.get("argv") for c in E.calls()[before:]])

    with section("env write: bridge errors map to HTTP and are scrubbed"):
        sid, csrf = E.login()
        good = E.write_headers(sid, csrf)
        for code, status in (("unknown_variable", 400), ("denied_variable", 400), ("invalid_value", 400),
                             ("untrusted_workspace", 403), ("trust_surface_change", 409)):
            # The bridge echoes the incoming value: the engine must scrub what it was sent.
            E.set_mode({"env-set": {"exit": 2, "stdout": json.dumps({"error": {
                "code": code, "message": f"ALPHA_KEY refused ({code}) {envv('err')}"}})}})
            r = E.post(env_path, {"set": {"ALPHA_KEY": envv("err")}}, headers=good)
            msg = ((r.json() or {}).get("error") or {}).get("message", "") if isinstance(r.json(), dict) else ""
            check(r.status == status and r.error_code() == code and "ALPHA_KEY" in msg and not leaks(r, E),
                  f"bridge {code} -> {status} {code}, message kept, the echoed value scrubbed", r)
        E.set_mode({"env-set": {"leak": True}})
        r = E.post(env_path, {"set": {"ALPHA_KEY": envv("echoed")}}, headers=good)
        check(r.status == 400 and not leaks(r, E), "a bridge that echoes the value in its error and stderr: no value in the answer", r)
        E.set_mode({"env-set": {"leak_ok": True}})
        r = E.post(env_path, {"set": {"ALPHA_KEY": envv("echoed-ok")}}, headers=good)
        check(r.status == 200 and not leaks(r, E), "... nor when it echoes it inside a 200 document", r)
        E.set_mode({})
        text = E.log_text()
        check(ENV_SENTINEL not in text, "no value appears in the engine log or its output (errors and echoes included)",
              "sentinel in log")
        hits = [str(p.relative_to(E.dir)) for p in E.dir.rglob("*") if p.is_file()
                and p.name not in ("bridge-calls.jsonl", "env-store.json", "bridge-mode.json")
                and ENV_SENTINEL.encode() in p.read_bytes()]
        check(not hits, "no file of the engine's (state, logs, console dir) holds a value", hits)
        E.stop()

    with section("env write: restart truth, before any console write (C1, C7)"):
        E = start("envr", env={"ALPHA_KEY": envv("A"), "ENVONLY_TOKEN": envv("shell"), "SLOW_TOKEN": envv("slowenv")})
        store = E.bridge_dir / "env-store.json"

        def put(doc):
            store.write_text(json.dumps(doc), encoding="utf-8")
        put({"ALPHA_KEY": envv("A")})
        sid, csrf = E.login()
        good = E.write_headers(sid, csrf)

        def ws_doc(name="wsone"):
            r = E.get(f"{API}/workspaces/{name}", headers=E.cookie(sid))
            return r, (r.json() or {})

        def row(doc, server, name):
            return env_rows(doc).get((server, name), {})

        def stale(doc, server="alpha", name="ALPHA_KEY"):
            return row(doc, server, name).get("restart_needed")

        def mcp_stale(doc):
            return (doc.get("mcp") or {}).get("restart_needed")
        r, doc = ws_doc()
        a, e, sh = row(doc, "alpha", "ALPHA_KEY"), row(doc, "alpha", "ENVONLY_TOKEN"), row(doc, "alpha", "SHARED_TOKEN")
        check(r.status == 200 and a.get("stored") is True and a.get("present") is True and a.get("restart_needed") is False
              and a.get("required") is True and a.get("used_by") == ["alpha"],
              "started with A, A stored: present, not stale (the C7 digest of A matches)", a)
        check(e.get("stored") is False and e.get("present") is True and e.get("restart_needed") is False,
              "a name only in the gateway's environment: present, not stored, not stale", e)
        check(sh.get("stored") is False and sh.get("present") is False and sh.get("restart_needed") is False,
              "a name neither stored nor present: not stale", sh)
        check(mcp_stale(doc) is False and "env_digests" not in r.text and not leaks(r, E),
              "workspace: mcp.restart_needed false; digests and values never reach the browser", r)
        gamma = {k: v for k, v in env_rows(doc).items() if k[0] == "gamma"}
        check(gamma and all(v.get("present") is None and v.get("restart_needed") is None for v in gamma.values()),
              "C1: rows of a route this gateway does not serve (gamma) are null, SHARED_TOKEN included", gamma)
        wcall = [c for c in E.calls() if c.get("argv", [])[:3] == ["console", "api", "workspace"]][-1:]
        try:
            wsent = json.loads((wcall[0].get("stdin") if wcall else "") or "")
        except ValueError:
            wsent = None
        check(isinstance(wsent, dict) and re.fullmatch(r"[0-9a-f]{64}", str(wsent.get("nonce"))) is not None,
              "the workspace read also hands the bridge a 64-hex nonce on stdin", wsent)
        put({"ALPHA_KEY": envv("A"), "GAMMA_KEY": envv("G")})
        r, doc = ws_doc()
        check(row(doc, "gamma", "GAMMA_KEY").get("stored") is True and stale(doc, "gamma", "GAMMA_KEY") is None
              and mcp_stale(doc) is False,
              "C1: a stored name only an unserved route uses stays null and does not count toward mcp.restart_needed", r)

    with section("env write: restart truth for changes made outside the console (digest rule)"):
        put({"ALPHA_KEY": envv("B")})
        r, doc = ws_doc()
        check(stale(doc) is True and mcp_stale(doc) is True and not leaks(r, E),
              "the store says B, the gateway runs with A: restart_needed true (row and mcp)", r)
        put({"ALPHA_KEY": envv("A")})
        r, doc = ws_doc()
        check(stale(doc) is False and mcp_stale(doc) is False, "the store says A again: not stale", r)
        put({"ALPHA_KEY": envv("A"), "SHARED_TOKEN": envv("S")})
        r, doc = ws_doc()
        sh = row(doc, "alpha", "SHARED_TOKEN")
        check(sh.get("stored") is True and sh.get("present") is False and sh.get("restart_needed") is True
              and mcp_stale(doc) is True and stale(doc, "gamma", "SHARED_TOKEN") is None,
              "stored but not in the gateway: restart_needed true on the served row only", r)
        put({"ALPHA_KEY": envv("A"), "ENVONLY_TOKEN": envv("other")})
        r, doc = ws_doc()
        check(stale(doc, name="ENVONLY_TOKEN") is True, "stored differs from the gateway's own value: restart_needed true", r)
        put({"ALPHA_KEY": envv("A"), "ENVONLY_TOKEN": envv("shell")})
        r, doc = ws_doc()
        check(stale(doc, name="ENVONLY_TOKEN") is False and mcp_stale(doc) is False,
              "stored equals the gateway's own value: not stale", r)
        put({"ALPHA_KEY": envv("A")})
        E.set_mode({"workspace": {"ascii_key": True}})
        r, doc = ws_doc()
        check(stale(doc) is True, "a digest keyed with the nonce's hex text (not its 32 bytes, C7) never matches", r)
        E.set_mode({"workspace": {"no_digests": True}})
        r, doc = ws_doc()
        check(stale(doc) is True and mcp_stale(doc) is True, "a bridge that sends no digest: a stored row reads stale", r)
        E.set_mode({"workspace": {"denied_row": True}})
        r, doc = ws_doc()
        check(("alpha", "LD_PRELOAD") not in env_rows(doc) and r.status == 200,
              "a denied name never becomes a row, whatever the bridge sends (C4)", r)
        E.set_mode({})
        r, doc = ws_doc()
        check(stale(doc) is False and mcp_stale(doc) is False, "back to a well-behaved bridge: not stale", r)

    with section("env write: restart truth after console writes (C9(b), C19)"):
        # ENVONLY_TOKEN is held by the gateway (present), so a write to it would read restart_needed (C19)
        r = E.post(env_path, {"set": {"ENVONLY_TOKEN": envv("S") + "\n"}}, headers=good)
        check(r.status == 400, "a value the engine refuses ...", r)
        E.set_mode({"env-set": {"exit": 2, "stdout": json.dumps({"error": {"code": "unknown_variable", "message": "no"}})}})
        r = E.post(env_path, {"set": {"ENVONLY_TOKEN": envv("S")}}, headers=good)
        E.set_mode({})
        check(r.status == 400, "... and one the bridge refuses ...", r)
        r, doc = ws_doc()
        check(stale(doc, name="ENVONLY_TOKEN") is False and mcp_stale(doc) is False,
              "... leave a held name as it was: a refused write is not a write", r)
        r = E.post(env_path, {"clear": ["SHARED_TOKEN"]}, headers=good)
        sh = row(r.json() or {}, "alpha", "SHARED_TOKEN")
        check(r.status == 200 and sh.get("stored") is False and sh.get("present") is False and sh.get("restart_needed") is False
              and mcp_stale(r.json() or {}) is False,
              "a console write to a name neither stored nor present reads false (C19: written AND (stored OR present))", r)
        r = E.post(env_path, {"set": {"ALPHA_KEY": envv("A")}}, headers=good)
        doc = r.json() or {}
        check(r.status == 200 and stale(doc) is True and mcp_stale(doc) is True,
              "set the very value the gateway runs with: restart_needed true until a restart (no equality oracle)", r)
        r, doc = ws_doc()
        check(stale(doc) is True and mcp_stale(doc) is True, "... and the workspace page says so too", r)
        r = E.post(env_path, {"set": {"ALPHA_KEY": envv("B")}}, headers=good)
        check(r.status == 200 and stale(r.json() or {}) is True, "set B: restart_needed true", r)
        r = E.post(env_path, {"set": {"ALPHA_KEY": envv("A")}}, headers=good)
        check(r.status == 200 and stale(r.json() or {}) is True and mcp_stale(r.json() or {}) is True,
              "set A again: still true until a restart (C9(b))", r)
        r = E.post(env_path, {"clear": ["ENVONLY_TOKEN"]}, headers=good)
        e = row(r.json() or {}, "alpha", "ENVONLY_TOKEN")
        check(r.status == 200 and e.get("stored") is False and e.get("present") is True and e.get("restart_needed") is True,
              "clear a name the gateway holds (from its environment): restart_needed true", r)
        r, doc = ws_doc("wstwo")
        rows = env_rows(doc)
        check(r.status == 200 and rows and all(v.get("present") is None and v.get("restart_needed") is None for v in rows.values())
              and mcp_stale(doc) is None,
              "a workspace this gateway does not serve: present, restart_needed and mcp.restart_needed are null", r)

    with section("env write: values of successful writes stay scrubbed (C15(a), C23)"):
        # ALPHA_KEY = B succeeded above, and the gateway does not hold B: only the lifetime set can hide it
        E.set_mode({"workspace": {"echo": "team " + envv("B")}})
        r, doc = ws_doc()
        check(r.status == 200 and envv("B") not in r.text and not leaks(r, E),
              "a later workspace answer that echoes a value set earlier does not show it (C15(a))", r)
        hint = "plainhint" + os.urandom(4).hex()
        E.set_mode({"env-set": {"exit": 2, "stdout": json.dumps({"error": {"code": "unknown_variable", "message": "no"}})}})
        r = E.post(env_path, {"set": {"ENVONLY_TOKEN": hint}}, headers=good)
        E.set_mode({"workspace": {"echo": "team " + hint}})
        r2, doc = ws_doc()
        E.set_mode({})
        check(r.status == 400 and r2.status == 200 and (doc.get("workspace") or {}).get("team") == "team " + hint,
              "a value from a refused write stays request-scoped: later output is not redacted (C23)", r2)
        # refused by the engine itself (a denied name in the same body), before any bridge call
        hint_e = "enginehint" + os.urandom(4).hex()

        def env_set_calls():
            return sum(1 for c in E.calls() if c.get("argv", [])[:3] == ["console", "api", "env-set"])
        before = env_set_calls()
        r = E.post(env_path, {"set": {"ENVONLY_TOKEN": hint_e, "LD_PRELOAD": "x" + os.urandom(4).hex()}}, headers=good)
        E.set_mode({"workspace": {"echo": "team " + hint_e}})
        r2, doc = ws_doc()
        E.set_mode({})
        check(r.status == 400 and r.error_code() == "denied_variable" and env_set_calls() == before
              and (doc.get("workspace") or {}).get("team") == "team " + hint_e,
              "a value the engine refused while parsing (400 denied_variable) is not redacted later either (C23 regression guard)", (r, r2))

    with section("env write: no oracle through echoed names (C26)"):
        # A value saved through the console joins the lifetime scrub set (C15(a), C23). An error that
        # echoed a client-chosen name would show a right guess as <redacted> and a wrong one verbatim.
        sid, csrf = E.login()   # a fresh write budget
        good = E.write_headers(sid, csrf)
        guess = "orcl" + os.urandom(4).hex()
        wrong = "orcl" + os.urandom(4).hex()
        r = E.post(env_path, {"set": {"SHARED_TOKEN": guess}}, headers=good)
        check(r.status == 200, "C26 setup: a name-shaped value saved through the console", r)

        def same_answer(label, send):
            a, b = send(guess), send(wrong)
            check(a.status == b.status and a.status != 200 and a.text == b.text
                  and guess not in a.text and wrong not in b.text and "<redacted>" not in a.text + b.text,
                  f"C26: {label}: a right and a wrong guess get the same answer, with neither the guess nor <redacted>",
                  (a.status, a.text[:300], b.status, b.text[:300]))
        same_answer("GET /workspaces/<guess>", lambda g: E.get(f"{API}/workspaces/{g}", headers=E.cookie(sid)))
        same_answer("a workspace path segment that fails the name pattern",
                    lambda g: E.get(f"{API}/workspaces/{g}%21", headers=E.cookie(sid)))
        same_answer("POST /workspaces/<guess>/refresh (no job, 404)",
                    lambda g: E.post(f"{API}/workspaces/{g}/refresh", {}, headers=good))
        same_answer("client-set with an unknown client id",
                    lambda g: E.post(f"{API}/workspaces/wsone/mcp/alpha/clients/{g}", {"enabled": False}, headers=good))
        same_answer("client-set on an MCP server that is not a catalog route",
                    lambda g: E.post(f"{API}/workspaces/wsone/mcp/{g}/clients/cursor", {"enabled": False}, headers=good))
        same_answer("env-set of a denied name holding the guess",
                    lambda g: E.post(env_path, {"set": {"LD_" + g: "x1234abcd"}}, headers=good))
        same_answer("env-set of a name both set and cleared",
                    lambda g: E.post(env_path, {"set": {g: "x1234abcd"}, "clear": [g]}, headers=good))
        same_answer("env-set of an invalid value under a name holding the guess",
                    lambda g: E.post(env_path, {"set": {g: "x1234\nabcd"}}, headers=good))

    with section("env write: timeout and logging"):
        r, doc = ws_doc()
        check(stale(doc, name="SLOW_TOKEN") is False, "SLOW_TOKEN, held by the gateway and never written: not stale", r)
        E.set_mode({"env-set": {"sleep": 45}})
        # not a sentinel value: C23 lets a later answer show it, and the sweeps below look for it by name
        slow_hint = "slowhint" + os.urandom(4).hex()
        t0 = time.time()
        r = E.post(env_path, {"set": {"SLOW_TOKEN": slow_hint}}, headers=good, timeout=60)
        took = time.time() - t0
        check(r.status == 504 and r.error_code() == "timeout" and 28 <= took < 40 and slow_hint not in r.text and not leaks(r, E),
              "env-set times out after 30 s: 504 timeout, the value not in the answer", (r, round(took, 1)))
        E.set_mode({})
        r, doc = ws_doc()
        check(stale(doc, name="SLOW_TOKEN") is True,
              "after a timed-out write a held name reads restart_needed (the store may have changed, C15(c))", r)
        E.set_mode({"workspace": {"echo": "team " + slow_hint}})
        r, doc = ws_doc()
        E.set_mode({})
        check(r.status == 200 and (doc.get("workspace") or {}).get("team") == "team " + slow_hint,
              "a value whose write timed out (unknown outcome) stays request-scoped: a later answer is not redacted (C23)", r)
        text = E.log_text()
        check(ENV_SENTINEL not in text and slow_hint not in text, "no value appears in the engine log or its output", "value in log")
        hits = [str(p.relative_to(E.dir)) for p in E.dir.rglob("*") if p.is_file()
                and p.name not in ("bridge-calls.jsonl", "env-store.json", "bridge-mode.json")
                and any(v.encode() in p.read_bytes() for v in (ENV_SENTINEL, slow_hint))]
        check(not hits, "no file of the engine's (state, logs, console dir) holds a value", hits)
        E.stop()

    with section("env write: right after a restart nothing is stale"):
        E = start("envr2", env={"ALPHA_KEY": envv("A"), "ENVONLY_TOKEN": envv("shell")})
        (E.bridge_dir / "env-store.json").write_text(json.dumps({"ALPHA_KEY": envv("A")}), encoding="utf-8")
        sid, _csrf = E.login()
        r = E.get(f"{API}/workspaces/wsone", headers=E.cookie(sid))
        doc = r.json() or {}
        served = {k: v for k, v in env_rows(doc).items() if k[0] == "alpha"}
        check(r.status == 200 and served and all(v.get("restart_needed") is False for v in served.values())
              and (doc.get("mcp") or {}).get("restart_needed") is False,
              "a gateway started with the stored values: every served row and mcp.restart_needed false", served)
        E.stop()


def shutdown_bridge_checks():
    """Engine 2026-12-23: /__shutdown and SIGTERM stop every running bridge (its
    process group) before the engine exits; SIGTERM still ends as killed-by-SIGTERM."""
    for how in ("/__shutdown", "SIGTERM"):
        with section(f"{how} stops an in-flight bridge"):
            E = start("shut" + ("api" if how.startswith("/") else "term"))
            sid, csrf = E.login()
            E.set_mode({"refresh": {"sleep": 120, "grandchild": True}})
            r = E.post(f"{API}/workspaces/wsone/refresh", {}, headers=E.write_headers(sid, csrf))
            pid_file = E.bridge_dir / "grandchild.pid"
            deadline = time.time() + 15
            while not pid_file.exists() and time.time() < deadline:
                time.sleep(0.2)
            check(r.status == 202 and pid_file.exists() and set(procs_with(str(E.bridge_dir))) - {E.proc.pid},
                  "fixture: a refresh bridge (with a child of its own) is running", r)
            if how.startswith("/"):
                r = http(E.port, "POST", "/__shutdown", {}, headers=E.bearer(), timeout=5)
                try:
                    E.proc.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    pass
                check(not E.alive(), "the engine exits after /__shutdown", r)
            else:
                E.proc.terminate()
                try:
                    E.proc.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    pass
                check(E.proc.returncode == -signal.SIGTERM,
                      "on SIGTERM the engine exits as killed by SIGTERM", E.proc.returncode)
            left = procs_with(str(E.bridge_dir))
            deadline = time.time() + 5
            while left and time.time() < deadline:
                time.sleep(0.2)
                left = procs_with(str(E.bridge_dir))
            check(not left, f"{how}: no bridge or bridge child outlives the engine", left)
            for pid in left:
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
            E.stop()


def login_rate_limit_checks():
    with section("failed-login rate limit (own engine)"):
        E = start("ratelimit")
        xs = [E.get("/_console/login?code=" + "X" * 22 + str(i), headers={"Sec-Fetch-Site": "cross-site"}).status
              for i in range(FAILED_LOGINS_PER_MINUTE + 2)]
        check(all(s == 403 for s in xs), "fixture: 12 cross-site sign-ins with bad codes are refused (403)", xs)
        statuses = [E.get("/_console/login?code=" + "B" * 22 + str(i)).status for i in range(FAILED_LOGINS_PER_MINUTE)]
        check(all(s in (401, 403, 404) for s in statuses),
              "the first 10 bad codes are refused normally (cross-site refusals were not counted)", statuses)
        r = E.get("/_console/login?code=" + "C" * 23)
        # /_console/login is a browser navigation: a JSON rate_limited error or a static HTML page are both fine.
        check(r.status == 429 and (r.error_code() == "rate_limited"
                                   or ("text/html" in (r.h("content-type") or "") and b"<script" not in r.raw.lower())),
              "the 11th failure in a minute: 429 (JSON rate_limited or a script-free page)", r)
        r = E.get("/_console/login?code=" + "D" * 23)
        check(r.status == 429, "while limited, further failures stay 429", r)
        _r, code = E.mint()
        r = E.get(f"/_console/login?code={code}") if code else None
        check(r is not None and r.status == 200 and cookie_value(r, COOKIE),
              "while limited a VALID code still signs in (only failures are limited, S6)", r)
        r = E.post("/mcp/alpha", INIT, headers=E.bearer(RPC_HEADERS))
        check(r.status == 200, "the login limit does not affect MCP routes", r)
        E.stop()


def served_profile_checks():
    """0.39.0: a gateway started with --profile-name names that profile in health, the catalog and the overview."""
    with section("a gateway serving a profile (own engine, --profile-name base --profile-dir)"):
        pdir = ROOT / "served-profiles"
        (pdir / "base").mkdir(parents=True)
        link = ROOT / "served-profile-link"
        link.symlink_to(pdir / "base")
        E = start("profile", extra=["--profile-name", "base", "--profile-dir", str(link)])
        base = f"http://127.0.0.1:{E.port}"
        h = E.get("/", headers=E.bearer()).json() or {}
        check(h.get("profile") == "base" and h.get("endpoint") == f"{base}/profile/base/mcp/<mcp-name>"
              and h.get("claude_code_endpoint") == h.get("endpoint") and h.get("mcp_endpoint") == f"{base}/mcp/<mcp-name>",
              "health: profile, the profile endpoint for every client, and mcp_endpoint", h)
        sid, _csrf = E.login()
        doc = E.get("/mcp", headers=E.cookie(sid, {"Accept": "application/json"})).json() or {}
        g = doc.get("gateway") or {}
        servers = {s.get("name"): s for s in doc.get("servers") or []}
        a, m = servers.get("alpha") or {}, servers.get("mcp") or {}
        check(g.get("profile") == "base" and g.get("endpoint_template") == f"{base}/profile/base/mcp/<name>",
              "catalog gateway block names the profile and its endpoint template", g)
        check(a.get("url") == f"{base}/profile/base/mcp/alpha" and a.get("mcp_url") == f"{base}/mcp/alpha"
              and a.get("legacy_url") == f"{base}/alpha", "catalog rows: url (profile form), mcp_url and legacy_url", a)
        check(m.get("url") == f"{base}/profile/base/mcp/mcp" and m.get("legacy_url") is None,
              "a reserved route name keeps legacy_url null under a profile", m)
        extra = {n: sorted(set(s) - SERVER_KEYS) for n, s in servers.items() if set(s) - SERVER_KEYS}
        check(not extra, "catalog rows still carry only allowlisted fields", extra)
        r = E.get(f"{API}/overview", headers=E.cookie(sid))
        doc = r.json() or {}
        rows = doc.get("profiles") or []
        check(r.status == 200 and (doc.get("gateway") or {}).get("profile") == "base",
              "overview gateway.profile names the served profile", doc.get("gateway"))
        check(rows and all(row.get("serving") is False for row in rows),
              "a profile row with the served name but another directory is not marked serving", rows)
        check(not leaks(r, E), "the profile overview leaks nothing", leaks(r, E))
        E.set_mode({"overview": {"raw": json.dumps({"schema": 1, "workspaces": [], "profiles": [
            {"name": "base", "kind": "bundled", "dir": str(pdir / "base") + "/", "used_by": ["wsone"]},
            {"name": "base", "kind": "git", "dir": str(ROOT / "elsewhere" / "base"), "used_by": []},
            {"name": "other", "kind": "bundled", "dir": str(pdir / "base"), "used_by": []},
            {"name": "base", "kind": "bundled", "used_by": []}]})}})
        r = E.get(f"{API}/overview", headers=E.cookie(sid))
        rows = (r.json() or {}).get("profiles") or []
        check(r.status == 200 and [row.get("serving") for row in rows] == [True, False, False, False],
              "overview marks only the row whose name and resolved directory match (a same-name profile "
              "elsewhere, another name in that directory and a row without a directory are not serving)", rows)
        E.stop()
        E = start("profile-nodir", extra=["--profile-name", "base"])
        sid, _csrf = E.login()
        r = E.get(f"{API}/overview", headers=E.cookie(sid))
        doc = r.json() or {}
        rows = doc.get("profiles") or []
        check(r.status == 200 and (doc.get("gateway") or {}).get("profile") == "base" and rows
              and all(row.get("serving") is False for row in rows),
              "without --profile-dir no profile row is marked serving, even one named like the served profile", rows)
        E.stop()
    with section("--profile-dir is refused without --profile-name or when it is not a directory"):
        for label, extra, text in (
                ("without --profile-name", ["--profile-dir", str(ROOT)], "gojo-mcp: --profile-dir needs --profile-name"),
                ("a missing directory", ["--profile-name", "base", "--profile-dir", str(ROOT / "no-such-dir")],
                 "gojo-mcp: --profile-dir is not a directory"),
                ("a file", ["--profile-name", "base", "--profile-dir", str(ENGINE)], "gojo-mcp: --profile-dir is not a directory"),
                ("an empty value", ["--profile-name", "base", "--profile-dir="], "gojo-mcp: --profile-dir is not a directory")):
            p = subprocess.run([PY, "-I", str(ENGINE), "--check", "--no-mcp-routes", *extra], capture_output=True,
                               text=True, timeout=30, env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                                                           "HOME": str(HOME), "LANG": "C"}, cwd=str(ROOT))
            check(p.returncode == 2 and text in p.stderr and str(ROOT) not in p.stderr and str(ENGINE) not in p.stderr,
                  f"--profile-dir {label}: exit 2 with the fixed text", (p.returncode, p.stderr[-300:]))


def main() -> int:
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, _exit_on_signal)
    if not ENGINE.is_file():
        print("not ok - engine missing", flush=True)
        return 1
    try:
        with section("start the main fixture engine"):
            E = start("main")
            check(E.alive(), "the engine starts with --console-dir and --console-bridge-json", "")
        if ENGINES and ENGINES[0].alive():
            main_engine_checks(ENGINES[0])
            with section("main engine leaks nothing to its own log"):
                text = ENGINES[0].log_text()
                check(not [k for k, v in CANARY.items() if v in text] and ENGINES[0].token not in text,
                      "no canary or token in the gateway log", [k for k, v in CANARY.items() if v in text])
            ENGINES[0].stop()
        auth_off_checks()
        disabled_console_checks()
        no_bridge_checks()
        bridge_file_checks()
        artifacts_session_checks()
        env_write_checks()
        shutdown_bridge_checks()
        login_rate_limit_checks()
        served_profile_checks()
    finally:
        reap_all()
        TEMP.cleanup()
    total = PASSED + len(FAILED)
    if FAILED:
        print(f"FAIL: {len(FAILED)} of {total} console-gateway checks failed", flush=True)
        for name in FAILED:
            print(f"  - {name}", flush=True)
        return 1
    print(f"PASS: {total} console-gateway checks", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
