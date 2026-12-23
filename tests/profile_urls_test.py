#!/usr/bin/env python3
"""0.39.0, engine level: MCP servers at /profile/<pname>/mcp/<name> (stdlib only).

Black box: every check runs mcp/engine.py as a subprocess (--serve, --describe,
--check, client sync) with a temp HOME, temp client configs and an ephemeral
loopback port, never 3100. Run through tests/profile-urls.test.sh, which owns
the temp directory (argv[1]) and deletes it; this file never deletes it.

Covered: --profile-name validation; the URL grammar (the served profile, /mcp,
the deprecated alias, malformed /profile paths); the 409 refusals for another
profile and for a gateway serving none, with their fixed texts; the C26 oracle
(a guessed profile segment or route name never comes back in a body or the
log); auth before any profile text; a route named profile; an unavailable
route under the profile form; health and catalog fields; the fingerprint;
--check; client sync for Claude Code, Cursor, Claude Desktop and Codex
(upgrades from every older form, idempotence, .bak files, conflicts, removal,
the Claude Code URL styles, the Codex url rewrite).
"""
from __future__ import annotations

import atexit
import hashlib
import http.client
import json
import os
import re
import secrets
import socket
import stat
import subprocess
import sys
import time
import tomllib
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1]
ENGINE = SOURCE / "mcp" / "engine.py"
FIXTURES = SOURCE / "tests" / "fixtures"
PY = sys.executable
if len(sys.argv) < 2 or not Path(sys.argv[1]).is_dir():
    sys.exit("usage: profile_urls_test.py <temp root made by tests/profile-urls.test.sh>")
ROOT = Path(sys.argv[1]).resolve()
del sys.argv[1]
# 0.38.1's engine, extracted by the wrapper when git has it: the no-flag fingerprint
# and the /mcp/<name> reply must not change (Q3).
OLD_ENGINE = ROOT / "engine-0.38.1.py"

# ── The texts under test (engine.py) ─────────────────────────────────────────
INVALID_PROFILE = ("gojo-mcp: invalid --profile-name value (1-64 characters: letters, digits, . _ -, "
                   "starting with a letter or digit)")
OTHER_TEXT = ("this gateway serves gojo profile {served}, not the one in this URL; "
              "run gojo mcp up in the workspace you want, then reload this MCP client")
NONE_TEXT = ("this gateway serves no gojo profile; run gojo mcp up in the workspace you want "
             "(or use /mcp/<name>), then reload this MCP client")
REFUSAL_STATUS = 409
TOKEN_ENV = "GOJO_MCP_GATEWAY_TOKEN"
MCP_REMOTE = "mcp-remote@0.17.4"
HELPER_MARK = "mcp token --header-json --token-file"
# A value the gateway holds as a secret: a guess containing it must not come back
# as <redacted> (or at all) in any refusal (C26).
SECRET = "hunter22"

INIT = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}}

_PROCESSES: list[subprocess.Popen] = []


@atexit.register
def _reap():
    for proc in _PROCESSES:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()


_COUNTER = [0]


def fresh_dir(label: str) -> Path:
    _COUNTER[0] += 1
    path = ROOT / f"{_COUNTER[0]:03d}-{label}"
    path.mkdir()
    return path


def free_port() -> int:
    while True:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        if port != 3100:
            return port


def request(port, method, path, body=None, headers=None, timeout=10):
    if isinstance(body, (dict, list)):
        body = json.dumps(body).encode("utf-8")
    headers = dict(headers or {})
    if body is not None:
        headers.setdefault("Content-Type", "application/json")
        headers.setdefault("Accept", "application/json, text/event-stream")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        raw = response.read()
        return response.status, {k.lower(): v for k, v in response.getheaders()}, raw
    finally:
        conn.close()


def base_env(home: Path, **extra) -> dict:
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(home), "LANG": "C",
           "PYTHONDONTWRITEBYTECODE": "1", "XDG_CONFIG_HOME": str(home / ".config"),
           "CODEX_HOME": str(home / ".codex")}
    env.update({k: v for k, v in extra.items() if v is not None})
    return env


def write_catalog(directory: Path, with_profile_route=True, with_unavailable=True) -> Path:
    fake = str(FIXTURES / "fake_mcp_server.py")
    servers = {
        "alpha": {"command": [PY, fake, "alpha-fake"], "requiredEnv": ["ALPHA_SECRET"]},
        "beta": {"command": [PY, fake, "beta-fake"]},
    }
    if with_profile_route:
        servers["profile"] = {"command": [PY, fake, "route-named-profile"]}
    if with_unavailable:
        bundles = directory / "bundles"
        bundles.mkdir(exist_ok=True)
        subprocess.run([PY, "-I", str(FIXTURES / "make_bundle.py"), str(bundles / "winonly.mcpb"),
                        "--name", "win-bundle", "--platforms", "win32"], check=True, capture_output=True)
        servers["gone"] = {"mcpb": "./bundles/winonly.mcpb",
                           "sha256": hashlib.sha256((bundles / "winonly.mcpb").read_bytes()).hexdigest()}
    path = directory / "mcp-catalog.json"
    path.write_text(json.dumps({"servers": servers}, indent=2) + "\n", encoding="utf-8")
    return path


def describe(catalog: Path, *extra, engine=ENGINE, home: Path | None = None) -> str:
    home = home or catalog.parent / "home"
    home.mkdir(exist_ok=True)
    result = subprocess.run([PY, "-I", str(engine), "--describe", "--catalog", str(catalog),
                             "--bundle-cache", str(catalog.parent / "bundles-cache"), *extra],
                            env=base_env(home, ALPHA_SECRET=SECRET), capture_output=True, text=True, timeout=60)
    if result.returncode != 0:
        raise AssertionError(f"--describe {extra} failed: {result.stderr}")
    return json.loads(result.stdout)["fingerprint"]


def fold(fingerprint: str, profile: str, profile_dir: Path | None = None) -> str:
    folded = f"{fingerprint}\0profile:{profile}"
    if profile_dir is not None:
        folded += f"\0dir:{os.path.realpath(profile_dir)}"
    return hashlib.sha256(folded.encode("utf-8")).hexdigest()


class Gateway:
    """One engine --serve process on an ephemeral loopback port."""

    def __init__(self, directory: Path, catalog: Path, profile: str | None = None, auth: bool = True,
                 engine: Path = ENGINE, extra=()):
        self.dir, self.catalog, self.profile, self.auth = directory, catalog, profile, auth
        self.engine, self.extra = engine, list(extra)
        self.home = directory / "home"
        self.home.mkdir(exist_ok=True)
        self.logs = directory / "logs"
        self.token_file = directory / "gateway" / "token"
        self.proc = None
        self.port = None

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def log_text(self) -> str:
        path = self.logs / "custom-mcps.log"
        return path.read_text(encoding="utf-8", errors="replace") if path.exists() else ""

    def args(self, port: int) -> list[str]:
        args = [PY, "-I", str(self.engine), "--serve", "--catalog", str(self.catalog), "--host", "127.0.0.1",
                "--port", str(port), "--log-dir", str(self.logs), "--token-file", str(self.token_file),
                "--bundle-cache", str(self.dir / "bundles-cache"), "--no-console", "--no-env-file", *self.extra]
        if self.profile is not None:
            args += ["--profile-name", self.profile]
        return args

    def env(self) -> dict:
        return base_env(self.home, ALPHA_SECRET=SECRET,
                        GOJO_MCP_REQUIRE_TOKEN=None if self.auth else "false")

    def start(self) -> "Gateway":
        for _attempt in range(5):
            port = free_port()
            output = open(self.dir / "process-output.log", "a", encoding="utf-8")
            self.proc = subprocess.Popen(self.args(port), stdout=output, stderr=output, env=self.env())
            output.close()
            _PROCESSES.append(self.proc)
            deadline = time.time() + 30
            while time.time() < deadline and self.proc.poll() is None:
                try:
                    if request(port, "GET", "/", timeout=1)[0] in (200, 401):
                        self.port = port
                        return self
                except OSError:
                    pass
                time.sleep(0.05)
            self.stop()
        raise AssertionError("engine did not start: " + (self.dir / "process-output.log").read_text())

    def stop(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)

    @property
    def token(self) -> str:
        return self.token_file.read_text(encoding="utf-8").strip()

    def bearer(self) -> dict:
        return {"Authorization": f"Bearer {self.token}"} if self.auth else {}

    def call(self, method, path, body=None, headers=None, auth=True):
        merged = {**(self.bearer() if auth else {}), **(headers or {})}
        return request(self.port, method, path, body, merged)

    def json(self, path) -> dict:
        status, _headers, raw = self.call("GET", path, headers={"Accept": "application/json"})
        if status != 200:
            raise AssertionError(f"GET {path}: {status} {raw[:300]!r}")
        return json.loads(raw)


def refusal(text: str) -> dict:
    return {"jsonrpc": "2.0", "id": None, "error": {"code": -32001, "message": text}}


# ── --profile-name ───────────────────────────────────────────────────────────
class ProfileFlagTests(unittest.TestCase):
    BAD = ["", "-p", ".p", "_p", "p q", "p/q", "../p", "p%2Fq", "pä", "p\nq", "a" * 65]
    GOOD = ["p", "P", "0", "payoneer", "pa.b_c-d", "a" * 64]

    @classmethod
    def setUpClass(cls):
        cls.dir = fresh_dir("flag")
        cls.catalog = write_catalog(cls.dir, with_unavailable=False)

    def run_engine(self, *args, home=None):
        home = home or self.dir / "home"
        home.mkdir(exist_ok=True)
        return subprocess.run([PY, "-I", str(ENGINE), *args], env=base_env(home, ALPHA_SECRET=SECRET),
                              capture_output=True, text=True, timeout=60)

    def test_invalid_names_exit_2_with_the_fixed_text_and_nothing_served_or_written(self):
        for bad in self.BAD:
            with self.subTest(name=bad):
                port = free_port()
                logs = self.dir / f"logs-{secrets.token_hex(4)}"
                serve = self.run_engine("--serve", "--catalog", str(self.catalog), "--host", "127.0.0.1",
                                        "--port", str(port), "--log-dir", str(logs), "--no-console",
                                        "--token-file", str(self.dir / "tok" / "token"), f"--profile-name={bad}")
                self.assertEqual(2, serve.returncode, serve.stderr)
                self.assertEqual(INVALID_PROFILE, serve.stderr.strip())
                self.assertEqual("", serve.stdout)
                self.assertFalse(logs.exists(), "nothing was logged or served")
                described = self.run_engine("--describe", "--catalog", str(self.catalog), f"--profile-name={bad}")
                self.assertEqual((2, INVALID_PROFILE), (described.returncode, described.stderr.strip()))
                ws = self.dir / f"ws-{secrets.token_hex(4)}"
                ws.mkdir()
                home = self.dir / f"home-{secrets.token_hex(4)}"
                synced = self.run_engine("--client-workspace", str(ws), "--client-base-url", f"http://127.0.0.1:{port}",
                                         "--client-routes", "alpha", f"--profile-name={bad}",
                                         "--token-file", str(self.dir / "tok2" / "token"), home=home)
                self.assertEqual((2, INVALID_PROFILE), (synced.returncode, synced.stderr.strip()))
                self.assertEqual([], [p.name for p in ws.iterdir()], "no client config was written")
                self.assertFalse((home / ".cursor").exists())
                self.assertFalse((home / ".codex").exists())
                self.assertFalse((self.dir / "tok2").exists(), "no token was created")

    def test_valid_names_are_accepted(self):
        for good in self.GOOD:
            with self.subTest(name=good):
                described = self.run_engine("--describe", "--catalog", str(self.catalog), "--profile-name", good)
                self.assertEqual(0, described.returncode, described.stderr)


# ── one gateway serving profile p (auth on) ─────────────────────────────────
class ServedProfileTests(unittest.TestCase):
    PROFILE = "p"

    @classmethod
    def setUpClass(cls):
        cls.dir = fresh_dir("served")
        cls.catalog = write_catalog(cls.dir)
        cls.gw = Gateway(cls.dir, cls.catalog, profile=cls.PROFILE).start()

    @classmethod
    def tearDownClass(cls):
        cls.gw.stop()

    def init(self, path, **kw):
        return self.gw.call("POST", path, INIT, **kw)

    def server_name(self, raw):
        return json.loads(raw)["result"]["serverInfo"]["name"]

    def test_all_three_forms_reach_a_route(self):
        base = self.gw.base
        for path in ("/profile/p/mcp/alpha", "/mcp/alpha", "/alpha", "/profile/p/mcp/alpha/", "/profile/p/mcp/alpha?x=1"):
            with self.subTest(path=path):
                status, headers, raw = self.init(path)
                self.assertEqual(200, status, raw)
                self.assertEqual("alpha-fake", self.server_name(raw))
                if path == "/alpha":
                    self.assertEqual("true", headers.get("deprecation"))
                    self.assertEqual(f'<{base}/profile/p/mcp/alpha>; rel="successor-version"', headers.get("link"))
                else:
                    self.assertNotIn("deprecation", headers, "only the single-segment alias is deprecated (Q3)")
                    self.assertNotIn("link", headers)

    def test_a_session_is_bound_to_the_route_not_the_url_form(self):
        status, headers, raw = self.init("/profile/p/mcp/alpha")
        self.assertEqual(200, status, raw)
        sid = headers["mcp-session-id"]
        listing = {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}
        for path in ("/mcp/alpha", "/alpha", "/profile/p/mcp/alpha"):
            with self.subTest(path=path):
                status, _h, raw = self.gw.call("POST", path, listing, headers={"Mcp-Session-Id": sid})
                self.assertEqual(200, status, raw)
                self.assertEqual(["one", "two"], [t["name"] for t in json.loads(raw)["result"]["tools"]])
        status, _h, raw = self.gw.call("POST", "/profile/p/mcp/beta", listing, headers={"Mcp-Session-Id": sid})
        self.assertEqual(404, status, "a session never crosses to another route")
        status, _h, _raw = self.gw.call("DELETE", "/profile/p/mcp/alpha", headers={"Mcp-Session-Id": sid})
        self.assertEqual(200, status)

    def test_malformed_profile_paths_are_a_plain_404(self):
        paths = ["/profile", "/profile/", "/profile/p", "/profile/p/", "/profile/p/mcp", "/profile/p/mcp/",
                 "/profile/p/x/alpha", "/profile/p/MCP/alpha", "/profile/p/mcp/alpha/extra", "/profile//mcp/alpha",
                 "/profile/%70/mcp/alpha", "/profile/.p/mcp/alpha", "/profile/q", "/profile/q/mcp",
                 "/profile/q/x/alpha", "/profile/" + "a" * 65 + "/mcp/alpha", "/profile/p/mcp/nosuch",
                 "/profile/p/mcp/%61lpha"]
        for path in paths:
            for method in ("GET", "POST", "DELETE"):
                with self.subTest(path=path, method=method):
                    status, headers, raw = self.gw.call(method, path, INIT if method == "POST" else None)
                    self.assertEqual((404, b"Not Found"), (status, raw), f"{method} {path}")
                    self.assertTrue(headers.get("content-type", "").startswith("text/plain"))

    def test_another_profile_is_refused_with_409_and_the_fixed_text(self):
        expected = refusal(OTHER_TEXT.format(served="p"))
        for path in ("/profile/q/mcp/alpha", "/profile/P/mcp/alpha", "/profile/q/mcp/nosuch",
                     "/profile/q/mcp/gone", "/profile/q/mcp/profile", "/profile/pp/mcp/alpha",
                     "/profile/q/mcp/alpha/?x=1", "/profile/" + "a" * 64 + "/mcp/alpha"):
            for method in ("GET", "POST", "DELETE"):
                with self.subTest(path=path, method=method):
                    status, headers, raw = self.gw.call(method, path, INIT if method == "POST" else None)
                    self.assertEqual(REFUSAL_STATUS, status, raw)
                    self.assertEqual("application/json", headers.get("content-type"))
                    self.assertEqual(expected, json.loads(raw))
                    self.assertNotIn("deprecation", headers)

    def test_a_stale_session_id_on_another_profile_still_gets_the_refusal_not_a_404(self):
        status, _h, raw = self.gw.call("POST", "/profile/q/mcp/alpha", INIT, headers={"Mcp-Session-Id": "stale"})
        self.assertEqual(REFUSAL_STATUS, status, raw)
        self.assertEqual(refusal(OTHER_TEXT.format(served="p")), json.loads(raw))

    def test_oracle_a_guessed_segment_never_comes_back_or_reaches_the_log(self):
        """C26: the refusal and the 404 are the same bytes for a right and a wrong guess."""
        pairs = [("/profile/x{}x/mcp/alpha", "OTHER"), ("/profile/p/mcp/x{}x", "unknown route"),
                 ("/profile/x{}x/mcp/x{}x", "both"), ("/profile/x{}x", "malformed"),
                 ("/profile/p/x{}x/alpha", "malformed"), ("/profile/x{}x/mcp/alpha/x{}x", "malformed")]
        for template, label in pairs:
            for method in ("GET", "POST", "DELETE"):
                with self.subTest(case=label, method=method):
                    right = template.format(SECRET, SECRET)
                    wrong = template.format("hunter21", "hunter21")
                    a = self.gw.call(method, right, INIT if method == "POST" else None)
                    b = self.gw.call(method, wrong, INIT if method == "POST" else None)
                    self.assertEqual(a[0], b[0])
                    self.assertNotEqual(200, a[0])
                    self.assertEqual(a[2], b[2], "a right and a wrong guess get byte-identical bodies")
                    for raw in (a[2], b[2]):
                        self.assertNotIn(b"hunter2", raw)
                        self.assertNotIn(b"<redacted>", raw)
        log_text = self.gw.log_text
        self.assertNotIn("hunter2", log_text, "a guessed /profile/ segment reached the log verbatim")
        self.assertNotIn("<redacted>", log_text)
        self.assertIn("/profile/<?>/mcp/alpha HTTP/1.1", log_text, "the request line is logged by its shape")
        self.assertIn("/profile/p/mcp/<?> HTTP/1.1", log_text)
        self.assertIn("/profile/<?>/mcp/<?> HTTP/1.1", log_text)
        self.assertIn("/profile/<?> HTTP/1.1", log_text)

    def test_other_guessed_paths_and_queries_never_reach_the_log(self):
        """C26 beyond /profile/: /mcp/<guess>, /<guess>, control paths and any query are logged by shape."""
        for template in ("/mcp/x{}x", "/x{}x", "/x{}x/y", "/__control/x{}x", "/mcp/alpha?k={}", "/alpha?k={}",
                         "/?k={}", "/profile/p/mcp/alpha?k={}"):
            for guess in (SECRET, "hunter21"):
                with self.subTest(path=template, guess=guess):
                    status, _h, raw = self.gw.call("GET", template.format(guess))
                    self.assertNotIn(b"hunter2", raw)
                    self.assertNotIn(b"<redacted>", raw)
        log_text = self.gw.log_text
        self.assertNotIn("hunter2", log_text, "a guessed path segment or query value reached the log verbatim")
        self.assertNotIn("<redacted>", log_text, "a right guess of a secret shows up as a redaction marker")
        self.assertNotIn("?k=", log_text, "a query string reached the log")
        for shape in ("GET /mcp/<?> HTTP/1.1", "GET /<?> HTTP/1.1", "GET /mcp/alpha HTTP/1.1", "GET /alpha HTTP/1.1",
                      "GET /profile/p/mcp/alpha HTTP/1.1"):
            self.assertIn(shape, log_text)

    def test_auth_host_and_origin_come_before_any_profile_text(self):
        cases = [({}, 401), ({"Authorization": "Bearer wrong"}, 401),
                 ({"Host": f"attacker.example:{self.gw.port}"}, 403), ({"Origin": "https://evil.example"}, 403),
                 ({"Origin": "null"}, 403)]
        for path in ("/profile/q/mcp/alpha", "/profile/p/mcp/alpha", f"/profile/x{SECRET}x/mcp/alpha",
                     "/profile", "/profile/p/mcp/gone"):
            for headers, want in cases:
                for method in ("GET", "POST", "DELETE"):
                    with self.subTest(path=path, headers=headers, method=method):
                        send = dict(headers)
                        auth = "Authorization" not in send and want == 403
                        status, _h, raw = self.gw.call(method, path, INIT if method == "POST" else None,
                                                       headers=send, auth=auth)
                        self.assertEqual(want, status, raw)
                        for needle in (b"gojo profile", b"hunter2", b"<redacted>", b"unavailable"):
                            self.assertNotIn(needle, raw)

    def test_a_route_named_profile(self):
        for path in ("/mcp/profile", "/profile/p/mcp/profile"):
            with self.subTest(path=path):
                status, headers, raw = self.init(path)
                self.assertEqual(200, status, raw)
                self.assertEqual("route-named-profile", self.server_name(raw))
                self.assertNotIn("deprecation", headers)
        self.assertEqual((404, b"Not Found"), self.init("/profile")[0::2], "/profile is never the route")
        row = next(s for s in self.gw.json("/mcp")["servers"] if s["name"] == "profile")
        self.assertIsNone(row["legacy_url"])
        self.assertEqual(f"{self.gw.base}/profile/p/mcp/profile", row["url"])
        self.assertEqual(f"{self.gw.base}/mcp/profile", row["mcp_url"])

    def test_an_unavailable_route_keeps_its_503_under_the_profile_form(self):
        replies = [self.init(path) for path in ("/profile/p/mcp/gone", "/mcp/gone", "/gone")]
        for status, _h, raw in replies:
            self.assertEqual(503, status, raw)
            self.assertTrue(json.loads(raw)["error"]["message"].startswith("route gone is unavailable on this machine: "))
        self.assertEqual(replies[0][2], replies[1][2])

    def test_health_names_the_profile_and_both_url_forms(self):
        health = self.gw.json("/")
        base = self.gw.base
        self.assertEqual("p", health["profile"])
        self.assertEqual(f"{base}/profile/p/mcp/<mcp-name>", health["endpoint"])
        self.assertEqual(health["endpoint"], health["claude_code_endpoint"])
        self.assertEqual(f"{base}/mcp/<mcp-name>", health["mcp_endpoint"])
        self.assertEqual(f"{base}/<mcp-name>", health["legacy_endpoint"])
        self.assertEqual(describe(self.catalog, "--profile-name", "p"), health["fingerprint"],
                         "--describe and --serve hash alike (gojo compares them)")

    def test_catalog_rows_and_gateway_block(self):
        doc = self.gw.json("/mcp")
        base = self.gw.base
        self.assertEqual("p", doc["gateway"]["profile"])
        self.assertEqual(f"{base}/profile/p/mcp/<name>", doc["gateway"]["endpoint_template"])
        rows = {row["name"]: row for row in doc["servers"]}
        self.assertEqual({"alpha", "beta", "profile", "gone"}, set(rows))
        self.assertEqual(f"{base}/profile/p/mcp/alpha", rows["alpha"]["url"])
        self.assertEqual(f"{base}/mcp/alpha", rows["alpha"]["mcp_url"])
        self.assertEqual(f"{base}/alpha", rows["alpha"]["legacy_url"])
        self.assertNotIn(SECRET, json.dumps(doc))

    def test_check_probes_the_profile_url(self):
        common = [PY, "-I", str(ENGINE), "--catalog", str(self.catalog), "--port", str(self.gw.port),
                  "--host", "127.0.0.1", "--token-file", str(self.gw.token_file),
                  "--bundle-cache", str(self.dir / "bundles-cache"), "--no-env-file"]
        env = base_env(self.gw.home, ALPHA_SECRET=SECRET)
        same = subprocess.run(common + ["--profile-name", "p", "--check", "alpha"], env=env,
                              capture_output=True, text=True, timeout=120)
        self.assertEqual(0, same.returncode, same.stdout + same.stderr)
        self.assertRegex(same.stdout, r"(?m)^ok\s+alpha alpha-fake$")
        other = subprocess.run(common + ["--profile-name", "q", "--check", "alpha"], env=env,
                               capture_output=True, text=True, timeout=120)
        self.assertEqual(1, other.returncode, "--check with another profile probes /profile/q/... and is refused")
        self.assertRegex(other.stdout, r"(?m)^FAIL alpha ")
        plain = subprocess.run(common + ["--check", "alpha"], env=env, capture_output=True, text=True, timeout=120)
        self.assertEqual(0, plain.returncode, plain.stdout + plain.stderr)


# ── a gateway serving no profile ─────────────────────────────────────────────
class NoProfileTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = fresh_dir("noprofile")
        cls.catalog = write_catalog(cls.dir)
        cls.gw = Gateway(cls.dir, cls.catalog).start()

    @classmethod
    def tearDownClass(cls):
        cls.gw.stop()

    def test_any_profile_url_gets_the_none_refusal(self):
        for path in ("/profile/p/mcp/alpha", "/profile/q/mcp/nosuch", f"/profile/x{SECRET}x/mcp/alpha"):
            for method in ("GET", "POST", "DELETE"):
                with self.subTest(path=path, method=method):
                    status, _h, raw = self.gw.call(method, path, INIT if method == "POST" else None)
                    self.assertEqual(REFUSAL_STATUS, status, raw)
                    self.assertEqual(refusal(NONE_TEXT), json.loads(raw))
        for path in ("/profile", "/profile/p", "/profile/p/x/alpha"):
            with self.subTest(path=path):
                self.assertEqual((404, b"Not Found"), self.gw.call("POST", path, INIT)[0::2])
        self.assertNotIn("hunter2", self.gw.log_text)

    def test_without_the_flag_urls_are_the_0_38_ones(self):
        base = self.gw.base
        health = self.gw.json("/")
        self.assertIsNone(health["profile"])
        self.assertEqual(f"{base}/mcp/<mcp-name>", health["endpoint"])
        self.assertEqual(f"{base}/mcp/<mcp-name>", health["claude_code_endpoint"])
        self.assertEqual(f"{base}/mcp/<mcp-name>", health["mcp_endpoint"])
        doc = self.gw.json("/mcp")
        self.assertIsNone(doc["gateway"]["profile"])
        self.assertEqual(f"{base}/mcp/<name>", doc["gateway"]["endpoint_template"])
        alpha = next(s for s in doc["servers"] if s["name"] == "alpha")
        self.assertEqual((f"{base}/mcp/alpha", f"{base}/mcp/alpha"), (alpha["url"], alpha["mcp_url"]))
        status, headers, _raw = self.gw.call("POST", "/alpha", INIT)
        self.assertEqual(200, status)
        self.assertEqual(f'<{base}/mcp/alpha>; rel="successor-version"', headers.get("link"))
        self.assertEqual(200, self.gw.call("POST", "/mcp/profile", INIT)[0])


@unittest.skipUnless(OLD_ENGINE.is_file(), "0.38.1's engine is not available (no git history)")
class SameAs038Tests(unittest.TestCase):
    """Q3 and the no-flag rule, against 0.38.1's engine.py itself."""

    @classmethod
    def setUpClass(cls):
        cls.dir = fresh_dir("compat")
        cls.catalog = write_catalog(cls.dir, with_profile_route=False)

    def test_the_no_flag_fingerprint_is_the_0_38_value(self):
        self.assertEqual(describe(self.catalog, engine=OLD_ENGINE), describe(self.catalog))
        self.assertEqual(describe(self.catalog, "--routes", "alpha", engine=OLD_ENGINE),
                         describe(self.catalog, "--routes", "alpha"))

    def test_mcp_name_replies_are_byte_identical_to_0_38(self):
        old = Gateway(fresh_dir("old"), self.catalog, engine=OLD_ENGINE).start()
        new = Gateway(fresh_dir("new"), self.catalog, profile="p").start()
        try:
            ignored = {"date", "mcp-session-id", "server"}
            listing = {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}
            for method, path, body in (("POST", "/mcp/alpha", INIT), ("POST", "/mcp/nosuch", INIT),
                                       ("GET", "/mcp/alpha", None), ("DELETE", "/mcp/alpha", None),
                                       ("POST", "/mcp/beta", listing)):
                with self.subTest(method=method, path=path):
                    a, b = old.call(method, path, body), new.call(method, path, body)
                    self.assertEqual(a[0], b[0])
                    self.assertEqual(a[2], b[2])
                    self.assertEqual({k: v for k, v in a[1].items() if k not in ignored},
                                     {k: v for k, v in b[1].items() if k not in ignored})
        finally:
            old.stop()
            new.stop()


# ── fingerprint ──────────────────────────────────────────────────────────────
class FingerprintTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = fresh_dir("fingerprint")
        cls.catalog = write_catalog(cls.dir)

    def test_the_profile_is_folded_into_the_fingerprint(self):
        plain = describe(self.catalog)
        p, q = describe(self.catalog, "--profile-name", "p"), describe(self.catalog, "--profile-name", "q")
        self.assertEqual(3, len({plain, p, q}), "identical catalogs under two profiles must not look alike")
        self.assertEqual(fold(plain, "p"), p)
        self.assertEqual(fold(plain, "q"), q)
        routed = describe(self.catalog, "--routes", "alpha", "beta")
        self.assertEqual(fold(routed, "p"), describe(self.catalog, "--routes", "alpha", "beta", "--profile-name", "p"))
        self.assertEqual(p, describe(self.catalog, "--profile-name", "p"), "stable")

    def test_no_mcp_routes_keeps_the_empty_fingerprint(self):
        for extra in ((), ("--profile-name", "p")):
            with self.subTest(extra=extra):
                home = self.dir / "home"
                home.mkdir(exist_ok=True)
                result = subprocess.run([PY, "-I", str(ENGINE), "--describe", "--no-mcp-routes", *extra],
                                        env=base_env(home), capture_output=True, text=True, timeout=60)
                self.assertEqual(0, result.returncode, result.stderr)
                self.assertEqual("", json.loads(result.stdout)["fingerprint"])

    def test_serve_and_describe_agree_for_each_profile(self):
        pdir = self.dir / "profiles" / "q"
        pdir.mkdir(parents=True, exist_ok=True)
        for profile, extra in ((None, ()), ("q", ()), ("q", ("--profile-dir", str(pdir)))):
            with self.subTest(profile=profile, extra=extra):
                gw = Gateway(fresh_dir("fp-serve"), self.catalog, profile=profile, extra=extra).start()
                try:
                    named = ("--profile-name", profile) if profile else ()
                    self.assertEqual(describe(self.catalog, *named, *extra), gw.json("/")["fingerprint"])
                finally:
                    gw.stop()

    def test_the_profile_directory_is_folded_too(self):
        """Same-name profiles from different sources must not look like the same gateway."""
        plain = describe(self.catalog)
        one, two = self.dir / "src-one" / "p", self.dir / "src-two" / "p"
        one.mkdir(parents=True, exist_ok=True)
        two.mkdir(parents=True, exist_ok=True)
        link = self.dir / "p-link"
        if not link.is_symlink():
            link.symlink_to(one)
        named = describe(self.catalog, "--profile-name", "p")
        at_one = describe(self.catalog, "--profile-name", "p", "--profile-dir", str(one))
        at_two = describe(self.catalog, "--profile-name", "p", "--profile-dir", str(two))
        self.assertEqual(3, len({named, at_one, at_two}))
        self.assertEqual(fold(plain, "p", one), at_one)
        self.assertEqual(fold(plain, "p", two), at_two)
        self.assertEqual(at_one, describe(self.catalog, "--profile-name", "p", "--profile-dir", str(link)),
                         "the resolved directory is folded, not the spelling")
        self.assertEqual(at_one, describe(self.catalog, "--profile-name", "p", "--profile-dir", str(one) + "/"))

    def test_profile_dir_refusals(self):
        home = self.dir / "home"
        home.mkdir(exist_ok=True)
        missing = self.dir / "no-such-profile-dir"
        a_file = self.dir / "a-file"
        a_file.write_text("x", encoding="utf-8")
        for extra, text in (
                (("--profile-dir", str(self.dir)), "gojo-mcp: --profile-dir needs --profile-name"),
                (("--profile-name", "p", "--profile-dir", str(missing)), "gojo-mcp: --profile-dir is not a directory"),
                (("--profile-name", "p", "--profile-dir", str(a_file)), "gojo-mcp: --profile-dir is not a directory"),
                (("--profile-name", "p", "--profile-dir="), "gojo-mcp: --profile-dir is not a directory")):
            for mode in ("--describe", "--serve"):
                with self.subTest(extra=extra, mode=mode):
                    port = free_port()
                    logs = self.dir / f"logs-{secrets.token_hex(4)}"
                    result = subprocess.run(
                        [PY, "-I", str(ENGINE), mode, "--catalog", str(self.catalog), "--host", "127.0.0.1",
                         "--port", str(port), "--log-dir", str(logs), "--no-console",
                         "--token-file", str(self.dir / "tok" / "token"), *extra],
                        env=base_env(home, ALPHA_SECRET=SECRET), capture_output=True, text=True, timeout=60)
                    self.assertEqual((2, text), (result.returncode, result.stderr.strip()))
                    self.assertNotIn(str(self.dir), result.stderr, "the value is never echoed")
                    self.assertFalse(logs.exists(), "nothing was served")


# ── client sync (engine level) ───────────────────────────────────────────────
class ClientSyncBase(unittest.TestCase):
    """--client-workspace with a temp HOME: Claude Code, Cursor, Claude Desktop and Codex."""

    def setUp(self):
        self.port = free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.reset()

    def reset(self):
        """Fresh HOME, workspace and token for a sub-case; the gateway port stays the same."""
        self.dir = fresh_dir("sync")
        self.home = self.dir / "home"
        self.ws = self.dir / "ws"
        self.ws.mkdir()
        self.token_file = self.dir / "gateway" / "token"
        self.token_file.parent.mkdir()
        self.token_file.write_text(secrets.token_hex(20) + "\n", encoding="utf-8")
        os.chmod(self.token_file, 0o600)
        self.token = self.token_file.read_text(encoding="utf-8").strip()
        self.helper = f"node /opt/gojo/gojo.mjs {HELPER_MARK} {self.token_file}"
        self.paths = {
            "claude-code": self.ws / ".mcp.json",
            "cursor": self.home / ".cursor" / "mcp.json",
            "claude-desktop": (self.home / "Library" / "Application Support" / "Claude" / "claude_desktop_config.json"
                               if sys.platform == "darwin" else self.home / ".config" / "Claude" / "claude_desktop_config.json"),
            "codex": self.home / ".codex" / "config.toml",
        }
        for path in self.paths.values():
            path.parent.mkdir(parents=True, exist_ok=True)

    def sync(self, *extra, routes=("alpha",), profile="p", auth=True, code_urls=None, expect=0):
        args = [PY, "-I", str(ENGINE), "--client-workspace", str(self.ws), "--client-base-url", self.base,
                "--token-file", str(self.token_file)]
        if routes:
            args += ["--client-routes", *routes]
        if profile is not None:
            args += ["--profile-name", profile]
        if code_urls is not None:
            args += ["--client-code-urls", code_urls]
        if auth:
            args += ["--client-header-helper", self.helper]
        args += list(extra)
        env = base_env(self.home, GOJO_MCP_REQUIRE_TOKEN=None if auth else "false")
        result = subprocess.run(args, env=env, capture_output=True, text=True, timeout=60)
        if expect is not None:
            self.assertEqual(expect, result.returncode, result.stdout + result.stderr)
        return result.stdout

    def url(self, form: str, name: str = "alpha") -> str:
        return f"{self.base}{form.format(name=name)}"

    # entries gojo writes, per client and auth setting
    def code_entry(self, url, auth=True):
        return {"type": "http", "url": url, **({"headersHelper": self.helper} if auth else {})}

    def cursor_entry(self, url, auth=True):
        return {"url": url, **({"headers": {"Authorization": f"Bearer {self.token}"}} if auth else {})}

    def desktop_entry(self, url, auth=True):
        header = ["--header", f"Authorization: Bearer {self.token}"] if auth else []
        return {"command": "npx", "args": ["-y", MCP_REMOTE, *header, url]}

    def codex_table(self, url, auth=True, name="alpha"):
        return f'[mcp_servers.{name}]\nurl = "{url}"\n' + (f'bearer_token_env_var = "{TOKEN_ENV}"\n' if auth else "")

    def seed(self, url, auth=True, others=None):
        others = others or {}
        for client, render in (("claude-code", self.code_entry), ("cursor", self.cursor_entry),
                               ("claude-desktop", self.desktop_entry)):
            servers = {"alpha": render(url, auth), **others.get(client, {})}
            self.paths[client].write_text(json.dumps({"keep": 1, "mcpServers": servers}, indent=2) + "\n",
                                          encoding="utf-8")
            os.chmod(self.paths[client], 0o600 if auth else 0o644)
        self.paths["codex"].write_text('# mine\nmodel = "m"\n\n' + self.codex_table(url, auth), encoding="utf-8")
        os.chmod(self.paths["codex"], 0o640)

    def read(self, client):
        path = self.paths[client]
        if client == "codex":
            return tomllib.loads(path.read_text(encoding="utf-8")).get("mcp_servers", {})
        return json.loads(path.read_text(encoding="utf-8"))["mcpServers"]

    def snapshot(self):
        return {client: path.read_bytes() if path.exists() else None for client, path in self.paths.items()}

    def assert_profile_entries(self, url, auth=True, name="alpha", code_url=None):
        self.assertEqual(self.code_entry(code_url or url, auth), self.read("claude-code")[name])
        self.assertEqual(self.cursor_entry(url, auth), self.read("cursor")[name])
        self.assertEqual(self.desktop_entry(url, auth), self.read("claude-desktop")[name])
        want = {"url": url, **({"bearer_token_env_var": TOKEN_ENV} if auth else {})}
        self.assertEqual(want, self.read("codex")[name])


class ClientSyncUpgradeTests(ClientSyncBase):
    OLD_FORMS = ("/mcp/{name}", "/{name}", "/profile/old/mcp/{name}")

    def test_fresh_configs_get_the_profile_form(self):
        out = self.sync()
        self.assert_profile_entries(self.url("/profile/p/mcp/{name}"))
        self.assertEqual(4, out.count("1/1 routes configured (1 added)"), out)
        self.assertNotIn("conflicting", out)

    def test_every_older_form_upgrades_in_place_with_auth(self):
        for form in self.OLD_FORMS:
            with self.subTest(form=form):
                self.reset()
                self.seed(self.url(form))
                before = self.snapshot()
                out = self.sync()
                self.assertNotIn("conflicting", out)
                self.assertEqual(4, out.count("1/1 routes configured (0 added, 1 upgraded)"), out)
                self.assert_profile_entries(self.url("/profile/p/mcp/{name}"))
                for client in ("cursor", "claude-desktop", "codex"):
                    backup = Path(str(self.paths[client]) + ".bak")
                    self.assertEqual(before[client], backup.read_bytes(), f"{client}: the .bak is the previous file")
                    self.assertEqual(stat.S_IMODE(self.paths[client].stat().st_mode), stat.S_IMODE(backup.stat().st_mode))
                self.assertEqual(0o640, stat.S_IMODE(self.paths["codex"].stat().st_mode), "Codex keeps its mode")
                for client in ("cursor", "claude-desktop"):
                    self.assertEqual(1, json.loads(self.paths[client].read_text())["keep"])
                    self.assertEqual(0o600, stat.S_IMODE(self.paths[client].stat().st_mode))
                self.assertTrue(self.paths["codex"].read_text().startswith('# mine\nmodel = "m"\n'))
                settled = self.snapshot()
                again = self.sync()
                self.assertEqual(4, again.count("1/1 routes configured (0 added)"), again)
                self.assertEqual(settled, self.snapshot(), "a second run changes nothing")

    def test_every_older_form_upgrades_without_auth_and_desktop_has_no_header(self):
        for form in self.OLD_FORMS:
            with self.subTest(form=form):
                self.reset()
                self.seed(self.url(form), auth=False)
                out = self.sync(auth=False)
                self.assertNotIn("conflicting", out)
                self.assert_profile_entries(self.url("/profile/p/mcp/{name}"), auth=False)
                self.assertNotIn("--header", self.read("claude-desktop")["alpha"]["args"])
                self.assertNotIn(self.token, "".join(p.read_text() for p in self.paths.values()))
                settled = self.snapshot()
                self.sync(auth=False)
                self.assertEqual(settled, self.snapshot())

    def test_a_profile_switch_moves_every_client_to_the_new_profile(self):
        self.sync(profile="pa")
        self.assert_profile_entries(self.url("/profile/pa/mcp/{name}"))
        out = self.sync(profile="pb")
        self.assertNotIn("conflicting", out)
        self.assert_profile_entries(self.url("/profile/pb/mcp/{name}"))
        out = self.sync(profile=None)
        self.assertNotIn("conflicting", out, "a gateway without a profile moves entries back to /mcp/<name>")
        self.assert_profile_entries(self.url("/mcp/{name}"))

    def test_the_desktop_windows_shape_is_owned_too(self):
        url = self.url("/mcp/{name}")
        self.seed(url)
        entry = {"command": "cmd", "args": ["/c", "npx", "-y", MCP_REMOTE, "--header", f"Authorization: Bearer {self.token}", url]}
        self.paths["claude-desktop"].write_text(json.dumps({"mcpServers": {"alpha": entry}}), encoding="utf-8")
        out = self.sync()
        self.assertNotIn("conflicting", out)
        self.assertEqual(self.desktop_entry(self.url("/profile/p/mcp/{name}")), self.read("claude-desktop")["alpha"])

    def test_foreign_entries_stay_conflicts_and_are_left_untouched(self):
        other_port = f"http://127.0.0.1:{self.port + 1 if self.port < 65535 else self.port - 1}"
        foreign_urls = [
            f"{other_port}/profile/p/mcp/alpha", f"{other_port}/mcp/alpha",
            f"https://127.0.0.1:{self.port}/mcp/alpha", f"http://example.invalid:{self.port}/profile/p/mcp/alpha",
            self.url("/profile/p/mcp/beta"), self.url("/mcp/beta"), self.url("/beta"),
            self.url("/profile/.hidden/mcp/alpha"), self.url("/profile/p/x/alpha"), self.url("/profile/p/mcp/alpha/x"),
            self.url("/profile/" + "a" * 65 + "/mcp/alpha"), self.url("/profile/p%2Fq/mcp/alpha"),
            self.url("/mcp/alpha?x=1"), "http://127.0.0.1/mcp/alpha",
        ]
        for url in foreign_urls:
            with self.subTest(url=url):
                self.reset()
                self.seed(url)
                before = self.snapshot()
                out = self.sync(expect=1)
                for label in ("Claude Code", "Cursor", "Claude Desktop", "Codex"):
                    self.assertIn(f"{label}: kept conflicting entries: alpha", out)
                self.assertEqual(before, self.snapshot(), "a foreign entry is never rewritten")

    def test_user_additions_make_an_entry_foreign(self):
        url = self.url("/mcp/alpha")
        cases = {
            "cursor": {"url": url, "headers": {"Authorization": f"Bearer {self.token}", "X-User": "1"}},
            "claude-desktop": {"command": "npx", "args": ["-y", MCP_REMOTE, "--header", "X-User: 1", url]},
            "claude-code": {"type": "http", "url": url, "headersHelper": self.helper, "headers": {"X-User": "1"}},
        }
        for client, entry in cases.items():
            with self.subTest(client=client):
                self.reset()
                self.paths[client].write_text(json.dumps({"mcpServers": {"alpha": entry}}), encoding="utf-8")
                before = self.paths[client].read_bytes()
                out = self.sync(expect=1)
                self.assertIn("kept conflicting entries: alpha", out)
                self.assertEqual(before, self.paths[client].read_bytes())
        self.reset()
        self.paths["codex"].write_text(f'[mcp_servers.alpha]\nurl = "{url}"\nbearer_token_env_var = "MY_OWN"\n')
        before = self.paths["codex"].read_bytes()
        out = self.sync(expect=1)
        self.assertIn("Codex: kept conflicting entries: alpha", out)
        self.assertEqual(before, self.paths["codex"].read_bytes())

    def test_client_disable_removes_every_owned_form(self):
        for form in self.OLD_FORMS + ("/profile/p/mcp/{name}",):
            with self.subTest(form=form):
                self.reset()
                self.seed(self.url(form), others={"cursor": {"manual": {"url": "https://example.invalid/m"}}})
                out = self.sync("--client-disable", "claude-code=alpha", "--client-disable", "cursor=alpha",
                                "--client-disable", "claude-desktop=alpha", "--client-disable", "codex=alpha",
                                routes=())
                self.assertNotIn("conflicting", out)
                self.assertEqual(4, out.count("1 removed"), out)
                for client in self.paths:
                    self.assertNotIn("alpha", self.read(client), client)
                self.assertEqual({"url": "https://example.invalid/m"}, self.read("cursor")["manual"])
        self.reset()
        self.paths["cursor"].write_text(json.dumps({"mcpServers": {"alpha": {"url": "https://example.invalid/m"}}}))
        before = self.paths["cursor"].read_bytes()
        out = self.sync("--client-disable", "cursor=alpha", routes=())
        self.assertIn("kept entry cursor:alpha (not written by gojo)", out)
        self.assertEqual(before, self.paths["cursor"].read_bytes())


class ClaudeCodeStyleTests(ClientSyncBase):
    def code_url(self):
        return self.read("claude-code")["alpha"]["url"]

    def test_the_default_style_is_profile(self):
        self.sync()
        self.assertEqual(self.url("/profile/p/mcp/{name}"), self.code_url())

    def test_switching_styles_upgrades_without_a_conflict(self):
        steps = [("profile", "/profile/p/mcp/{name}"), ("mcp", "/mcp/{name}"), ("legacy", "/{name}"),
                 ("profile", "/profile/p/mcp/{name}"), ("legacy", "/{name}"), ("mcp", "/mcp/{name}")]
        for style, form in steps:
            with self.subTest(style=style):
                out = self.sync(code_urls=style)
                self.assertNotIn("conflicting", out)
                self.assertEqual(self.url(form), self.code_url())
                for client in ("cursor", "claude-desktop", "codex"):
                    url = self.read(client)["alpha"].get("url") or self.read(client)["alpha"]["args"][-1]
                    self.assertEqual(self.url("/profile/p/mcp/{name}"), url, "only Claude Code follows the style")

    def test_profile_style_without_a_profile_is_the_mcp_form(self):
        self.sync(profile=None, code_urls="profile")
        self.assertEqual(self.url("/mcp/{name}"), self.code_url())
        self.sync(profile=None)
        self.assertEqual(self.url("/mcp/{name}"), self.code_url())

    def test_legacy_style_gives_reserved_names_the_canonical_form(self):
        for name in ("profile", "mcp", "artifacts"):
            with self.subTest(name=name):
                self.sync(routes=(name,), code_urls="legacy")
                self.assertEqual(self.url("/profile/p/mcp/{name}", name), self.read("claude-code")[name]["url"])
                self.sync(routes=(name,), code_urls="legacy", profile=None)
                self.assertEqual(self.url("/mcp/{name}", name), self.read("claude-code")[name]["url"])

    def test_an_unknown_style_is_refused(self):
        out = subprocess.run([PY, "-I", str(ENGINE), "--client-workspace", str(self.ws), "--client-base-url", self.base,
                              "--client-routes", "alpha", "--client-code-urls", "canonical"],
                             env=base_env(self.home), capture_output=True, text=True, timeout=60)
        self.assertEqual(2, out.returncode)
        self.assertFalse(self.paths["claude-code"].exists())


class CodexRewriteTests(ClientSyncBase):
    def write(self, text, mode=0o640):
        self.paths["codex"].write_text(text, encoding="utf-8")
        os.chmod(self.paths["codex"], mode)
        return self.paths["codex"].read_bytes()

    def text(self):
        return self.paths["codex"].read_text(encoding="utf-8")

    def backup(self):
        return Path(str(self.paths["codex"]) + ".bak")

    def only_codex(self, **kw):
        return self.sync("--client-enable", "codex=alpha", routes=(), **kw)

    def test_only_the_url_value_changes(self):
        old, new = self.url("/mcp/{name}"), self.url("/profile/p/mcp/{name}")
        seed = ('# top comment\nmodel = "m"\n\n[mcp_servers.alpha]\n'
                f'  url = "{old}"   # written by gojo\n'
                f'bearer_token_env_var = "{TOKEN_ENV}"\nenabled = true\nstartup_timeout_sec = 30\n\n'
                '[mcp_servers.manual]\ncommand = "manual"\n')
        before = self.write(seed)
        out = self.only_codex()
        self.assertIn("Codex: 1/1 routes configured (0 added, 1 upgraded)", out)
        self.assertEqual(seed.replace(f'"{old}"', json.dumps(new)), self.text(),
                         "indent, comment, enabled and startup_timeout_sec are kept byte for byte")
        self.assertEqual(before, self.backup().read_bytes())
        self.assertEqual(0o640, stat.S_IMODE(self.backup().stat().st_mode))
        self.assertEqual(0o640, stat.S_IMODE(self.paths["codex"].stat().st_mode))
        settled = self.paths["codex"].read_bytes()
        self.assertIn("Codex: 1/1 routes configured (0 added)", self.only_codex())
        self.assertEqual(settled, self.paths["codex"].read_bytes())

    def test_single_quoted_url(self):
        old, new = self.url("/{name}"), self.url("/profile/p/mcp/{name}")
        seed = f"[mcp_servers.alpha]\nurl = '{old}'\nbearer_token_env_var = \"{TOKEN_ENV}\"\n"
        self.write(seed)
        self.only_codex()
        self.assertEqual(seed.replace(f"'{old}'", json.dumps(new)), self.text())

    def test_url_and_bearer_change_together(self):
        old, new = self.url("/mcp/{name}"), self.url("/profile/p/mcp/{name}")
        self.write(f'[mcp_servers.alpha]\nurl = "{old}"\nenabled = true\n')
        out = self.only_codex()
        self.assertNotIn("conflicting", out)
        self.assertEqual({"url": new, "bearer_token_env_var": TOKEN_ENV, "enabled": True}, self.read("codex")["alpha"])
        self.assertIn('enabled = true\n', self.text())
        self.write(f'[mcp_servers.alpha]\nurl = "{old}"\nbearer_token_env_var = "{TOKEN_ENV}"\nenabled = false\n')
        out = self.only_codex(auth=False)
        self.assertNotIn("conflicting", out)
        self.assertEqual({"url": new, "enabled": False}, self.read("codex")["alpha"])

    def test_inline_and_dotted_tables_are_conflicts_left_untouched(self):
        old = self.url("/mcp/{name}")
        for seed in (f'[mcp_servers]\nalpha = {{ url = "{old}", bearer_token_env_var = "{TOKEN_ENV}" }}\n',
                     f'mcp_servers = {{ alpha = {{ url = "{old}" }} }}\n',
                     f'[mcp_servers]\nalpha.url = "{old}"\nalpha.bearer_token_env_var = "{TOKEN_ENV}"\n',
                     f'[mcp_servers.alpha]\nurl = """{old}"""\nbearer_token_env_var = "{TOKEN_ENV}"\n',
                     f'[mcp_servers.alpha]\n"url" = "{old}"\nbearer_token_env_var = "{TOKEN_ENV}"\n',
                     f'[mcp_servers.alpha]\nurl = "{old}"\nbearer_token_env_var = "{TOKEN_ENV}"\n'
                     f'note = """\nurl = "{old}"\n"""\n'):
            with self.subTest(seed=seed):
                self.reset()
                before = self.write(seed)
                out = self.only_codex(expect=None)
                self.assertTrue("Codex: kept conflicting entries: alpha" in out or "Codex: could not configure" in out, out)
                self.assertEqual(before, self.paths["codex"].read_bytes())
                self.assertFalse(self.backup().exists(), "nothing was rewritten, so nothing was backed up")

    def test_a_backup_that_cannot_be_written_safely_means_no_write(self):
        """E1: config.toml changes only after its .bak is written; a .bak that is not a regular file stops it."""
        old = self.url("/mcp/{name}")
        seed = f'# mine\n[mcp_servers.alpha]\nurl = "{old}"\nbearer_token_env_var = "{TOKEN_ENV}"\n'
        for kind in ("directory", "symlink to a file", "dangling symlink"):
            with self.subTest(kind=kind):
                self.reset()
                before = self.write(seed)
                victim, missing = self.dir / "victim.txt", self.dir / "missing.txt"
                victim.write_text("keep", encoding="utf-8")
                if kind == "directory":
                    self.backup().mkdir()
                elif kind == "symlink to a file":
                    self.backup().symlink_to(victim)
                else:
                    self.backup().symlink_to(missing)
                out = self.only_codex(expect=None)
                self.assertEqual(before, self.paths["codex"].read_bytes(), out)
                self.assertNotIn("1 upgraded", out)
                self.assertEqual("keep", victim.read_text(encoding="utf-8"), "the symlink target was not written")
                self.assertFalse(missing.exists(), "a dangling .bak link was not followed")
                self.assertEqual(kind == "directory", self.backup().is_dir() and not self.backup().is_symlink())
                self.assertEqual(kind != "directory", self.backup().is_symlink())
                leftovers = [p.name for p in self.paths["codex"].parent.iterdir() if p.name.startswith(".config.toml")]
                self.assertEqual([], leftovers, "no temp file was left behind")

    def test_adding_a_table_writes_no_backup(self):
        self.write('model = "m"\n')
        self.only_codex()
        self.assertFalse(self.backup().exists())
        self.assertEqual(self.url("/profile/p/mcp/{name}"), self.read("codex")["alpha"]["url"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
