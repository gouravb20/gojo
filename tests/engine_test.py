#!/usr/bin/env python3
"""Security regression tests for mcp/engine.py (stdlib only)."""
from __future__ import annotations

import contextlib
import http.client
import importlib.util
import json
import logging
import os
import signal
import shlex
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import urllib.parse
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
ENGINE_PATH = ROOT / "mcp" / "engine.py"
SPEC = importlib.util.spec_from_file_location("gojo_engine_under_test", ENGINE_PATH)
engine = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(engine)

INIT = {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}},
}

FAKE_SERVER = r'''#!/usr/bin/env python3
import json
import os
import sys

CALL_LOG = os.environ.get("FAKE_CALL_LOG")


def record(msg):
    if CALL_LOG:
        params = msg.get("params")
        with open(CALL_LOG, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"method": msg.get("method"), "id": msg.get("id"),
                                 "name": params.get("name") if isinstance(params, dict) else None,
                                 "arguments": params.get("arguments") if isinstance(params, dict) else None}) + "\n")


for line in sys.stdin:
    try:
        msg = json.loads(line)
    except Exception:
        continue
    record(msg)
    if "id" not in msg:
        continue
    method = msg.get("method")
    if method == "initialize" and os.environ.get("FAKE_INIT_ERROR"):
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"],
                          "error": {"code": -32000, "message": "initialize refused"}}), flush=True)
        continue
    if method == "initialize":
        result = {"protocolVersion": "2025-03-26", "capabilities": {},
                  "serverInfo": {"name": "fake", "version": "1"}}
    elif method == "test/env":
        result = {"env": dict(os.environ), "argv": sys.argv[1:]}
    elif method == "tools/list":
        result = {"tools": [{"name": "safe"}, {"name": "danger"}]}
    elif method == "tools/call":
        result = {"called": msg.get("params")}
    elif method == "test/log":
        print("stderr secrets: %s %s %s" % (
            os.environ.get("ROUTE_SECRET", ""), os.environ.get("ROUTE_LITERAL", ""),
            " ".join(sys.argv[1:])), file=sys.stderr, flush=True)
        result = {"logged": True}
    else:
        result = {"ok": True}
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
'''


def request(port, method, path, body=None, headers=None, timeout=5):
    if isinstance(body, (dict, list)):
        body = json.dumps(body).encode("utf-8")
    elif isinstance(body, str):
        body = body.encode("utf-8")
    headers = dict(headers or {})
    if body is not None:
        headers.setdefault("Content-Type", "application/json")
        headers.setdefault("Accept", "application/json, text/event-stream")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        try:
            conn.request(method, path, body=body, headers=headers)
        except (BrokenPipeError, ConnectionResetError):
            # A 413 is sent before the server drains an oversized body.
            pass
        response = conn.getresponse()
        raw = response.read()
        return response.status, {k.lower(): v for k, v in response.getheaders()}, raw
    finally:
        conn.close()


def raw_http(port, payload, timeout=5):
    """Send bytes verbatim and return everything the server answers until it closes the connection."""
    with socket.create_connection(("127.0.0.1", port), timeout=timeout) as sock:
        sock.sendall(payload)
        data = b""
        try:
            while True:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                data += chunk
        except socket.timeout:
            pass
    return data


def raw_status(data):
    return int(data.split(b" ", 2)[1]) if data.startswith(b"HTTP/") else None


def rpc_body(raw):
    return json.loads(raw.decode("utf-8")) if raw else None


class EngineRequireTokenResolutionTests(unittest.TestCase):
    def test_default_explicit_and_case_insensitive_values(self):
        for raw in (None, "", "   "):
            with self.subTest(raw=raw):
                self.assertEqual((True, False), engine.parse_require_token(raw))
        for raw in ("1", "TRUE", " Yes "):
            with self.subTest(raw=raw):
                self.assertEqual((True, True), engine.parse_require_token(raw))
        for raw in ("0", "FALSE", " No "):
            with self.subTest(raw=raw):
                self.assertEqual((False, True), engine.parse_require_token(raw))

    def test_invalid_values_are_errors_instead_of_implicit_on_or_off(self):
        for raw in ("on", "off", "2", "garbage", "0x0"):
            with self.subTest(raw=raw):
                with self.assertRaisesRegex(engine.ConfigError, "GOJO_MCP_REQUIRE_TOKEN"):
                    engine.parse_require_token(raw)


class EngineBase(unittest.TestCase):
    """Shared fixture: an isolated engine module state plus a real loopback server on an ephemeral port."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="gojo-engine-test-")
        self.root = Path(self.temp.name)
        self.fake = self.root / "fake_server.py"
        self.fake.write_text(FAKE_SERVER, encoding="utf-8")
        self.log_dir = self.root / "logs"
        self.log_dir.mkdir()
        engine.HOST = "127.0.0.1"
        engine.PORT = 0
        engine.LOG_DIR = str(self.log_dir)
        engine.LOG_FILE = str(self.log_dir / "custom-mcps.log")
        engine.PID_FILE = str(self.log_dir / "custom-mcps.pid")
        engine.TOKEN_FILE = str(self.root / "gateway" / "token")
        engine.GATEWAY_TOKEN = engine._ensure_token()
        engine.REQUIRE_TOKEN = False
        engine.REQUIRE_TOKEN_EXPLICIT = True
        engine.REQUIRE_TOKEN_ERROR = ""
        engine.ALLOW_REMOTE = False
        engine.PREWARM_STDIO = False
        engine.IDLE_TIMEOUT = 600
        engine.REQUEST_TIMEOUT = 3
        engine.LOG_MAX_BYTES = 5 * 1024 * 1024
        engine.BUNDLE_CACHE = str(self.root / "bundles")
        engine.CATALOG = {}
        engine.UNAVAILABLE = {}
        engine.BUNDLES = {}
        engine.HOOKS = None
        engine.FINGERPRINT = "test-fingerprint"
        engine.PROFILE_DIR = str(self.root)
        with engine.SESSIONS_LOCK:
            engine.SESSIONS.clear()
        with engine.WARM_LOCK:
            engine.WARM.clear()
        self.env = mock.patch.dict(os.environ, {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(self.root / "home"),
            "USER": "tester",
            "LANG": "C",
            "LC_TEST": "locale-allowed",
            "ROUTE_SECRET": "required-secret-marker",
            "BETA_SECRET": "beta-secret-marker",
            "PARENT_ONLY": "parent-secret-marker",
        }, clear=True)
        self.env.start()
        command = [sys.executable, str(self.fake), "--credential=argv-secret-marker"]
        engine.CATALOG = {
            "alpha": {"command": list(command), "env": {"ROUTE_LITERAL": "literal-secret-marker"},
                      "requiredEnv": ["ROUTE_SECRET"]},
            "beta": {"command": list(command), "env": {"BETA_LITERAL": "beta-literal"},
                     "requiredEnv": ["BETA_SECRET"]},
        }
        self.log_stream = engine._open_log_append()
        self.log_handler = logging.StreamHandler(self.log_stream)
        self.log_handler.setFormatter(logging.Formatter("%(levelname)s %(message)s"))
        engine.log.addHandler(self.log_handler)
        engine.log.setLevel(logging.INFO)
        engine.log.propagate = False
        self.httpd = engine.ThreadingHTTPServer(("127.0.0.1", 0), engine.Handler)
        self.httpd.daemon_threads = True
        self.handler_errors = []
        self.httpd.handle_error = self._record_handler_error
        engine.PORT = self.httpd.server_address[1]
        self.thread = threading.Thread(target=lambda: self.httpd.serve_forever(poll_interval=0.02), daemon=True)
        self.thread.start()

    def _record_handler_error(self, _request, _client_address):
        """A client hanging up mid-reply is normal; any other exception escaping a handler is a bug."""
        exc = sys.exc_info()[1]
        if not isinstance(exc, (BrokenPipeError, ConnectionResetError)):
            self.handler_errors.append(repr(exc))

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=3)
        with engine.SESSIONS_LOCK:
            sessions = list(engine.SESSIONS.values())
            engine.SESSIONS.clear()
        with engine.WARM_LOCK:
            sessions += [s for s in engine.WARM.values() if s is not None]
            engine.WARM.clear()
        for session in sessions:
            session.close()
        engine.log.removeHandler(self.log_handler)
        self.log_handler.close()
        self.log_stream.close()
        self.env.stop()
        self.temp.cleanup()
        self.assertEqual([], self.handler_errors, "an exception escaped a request handler")

    def request(self, method, path, body=None, headers=None, timeout=5):
        return request(engine.PORT, method, path, body, headers, timeout)

    def initialize(self, route="alpha"):
        status, headers, raw = self.request("POST", f"/{route}", INIT)
        self.assertEqual(200, status, raw)
        sid = headers.get("mcp-session-id")
        self.assertTrue(sid)
        self.assertIn("result", rpc_body(raw))
        return sid



class EngineTestCase(EngineBase):
    def test_host_origin_and_dns_rebinding_rejected(self):
        port = engine.PORT
        bad_hosts = [f"attacker.example:{port}", f"127.0.0.1.attacker.example:{port}",
                     f"127.0.0.1:{port + 1}", f"2130706433:{port}"]
        for host in bad_hosts:
            with self.subTest(host=host):
                status, _headers, _raw = self.request("GET", "/", headers={"Host": host})
                self.assertEqual(403, status)
        for origin in ("https://attacker.example", "null"):
            with self.subTest(origin=origin):
                status, _headers, _raw = self.request("GET", "/", headers={"Origin": origin})
                self.assertEqual(403, status)
        for host in (f"localhost:{port}", f"127.0.0.1:{port}", f"[::1]:{port}"):
            with self.subTest(valid_host=host):
                status, _headers, _raw = self.request("GET", "/", headers={"Host": host})
                self.assertEqual(200, status)

    def test_bearer_token_explicit_opt_out_and_enforcement(self):
        self.assertEqual(200, self.request("GET", "/")[0])
        engine.REQUIRE_TOKEN = True
        self.assertEqual(401, self.request("GET", "/")[0])
        self.assertEqual(401, self.request("GET", "/", headers={"Authorization": "Bearer wrong"})[0])
        status, _headers, _raw = self.request(
            "GET", "/", headers={"Authorization": f"Bearer {engine.GATEWAY_TOKEN}"})
        self.assertEqual(200, status)

    def test_health_advertises_mcp_endpoints_and_features(self):
        status, _headers, raw = self.request("GET", "/")
        self.assertEqual(200, status, raw)
        data = rpc_body(raw)
        base = f"http://127.0.0.1:{engine.PORT}"
        self.assertEqual(f"{base}/mcp/<mcp-name>", data["endpoint"])
        self.assertEqual(data["endpoint"], data["claude_code_endpoint"],
                         "older gojo versions read claude_code_endpoint; it now names /mcp/<name> too")
        self.assertEqual(f"{base}/<mcp-name>", data["legacy_endpoint"])
        self.assertEqual({"console": 1}, data["api"])
        self.assertEqual(2, data["features"]["mcp_routes"])
        self.assertIs(False, data["features"]["artifacts"])
        self.assertIsInstance(data["features"]["console"], bool)
        self.assertIn("legacy_aliases", data)

    def test_check_routes_calls_the_mcp_prefixed_url(self):
        # A route named "mcp" has no single-segment alias (/mcp is the catalog),
        # so the handshake only succeeds when the check calls /mcp/<name>.
        engine.CATALOG["mcp"] = {"command": [sys.executable, str(self.fake)]}
        import io
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            result = engine._check_routes(["mcp"])
        self.assertEqual(0, result, buffer.getvalue())
        self.assertIn("ok   mcp fake", buffer.getvalue())

    def test_reserved_route_names_have_no_single_segment_alias(self):
        engine.CATALOG["mcp"] = {"command": [sys.executable, str(self.fake)]}
        engine.CATALOG["artifacts"] = {"command": [sys.executable, str(self.fake)]}
        for name in ("mcp", "artifacts"):
            with self.subTest(route=name):
                status, _headers, raw = self.request("POST", f"/mcp/{name}", INIT)
                self.assertEqual(200, status, raw)
                self.assertEqual("fake", rpc_body(raw)["result"]["serverInfo"]["name"])
                status, _headers, raw = self.request("POST", f"/{name}", INIT)
                self.assertNotEqual(200, status, f"/{name} must not alias the reserved route")
        status, headers, _raw = self.request("POST", "/alpha", INIT)
        self.assertEqual(200, status)
        self.assertEqual("true", headers.get("deprecation"))
        self.assertIn('/mcp/alpha>; rel="successor-version"', headers.get("link", ""))
        status, headers, _raw = self.request("POST", "/mcp/beta", INIT)
        self.assertEqual(200, status)
        self.assertNotIn("deprecation", headers)

    def test_shutdown_rejects_missing_and_wrong_token(self):
        self.assertEqual(401, self.request("POST", "/__shutdown", {})[0])
        self.assertEqual(401, self.request("POST", "/__shutdown", {}, {"Authorization": "Bearer wrong"})[0])
        self.assertEqual(200, self.request("GET", "/")[0], "rejected shutdown must not stop the engine")

    def test_request_body_limit(self):
        # Declare an oversized body without sending it: the gateway must reject
        # from Content-Length instead of buffering or waiting for the payload.
        status, _headers, raw = self.request(
            "POST", "/alpha", headers={"Content-Length": str(engine.MAX_BODY_BYTES + 1)})
        self.assertEqual(413, status)
        self.assertIn(b"4 MiB", raw)
        self.assertEqual({}, engine.SESSIONS)

    def test_only_initialize_creates_session_and_notifications_get_202(self):
        probe = {"jsonrpc": "2.0", "id": 9, "method": "test/env"}
        status, _headers, _raw = self.request("POST", "/alpha", probe)
        self.assertEqual(400, status)
        self.assertEqual({}, engine.SESSIONS)
        sid = self.initialize()
        self.assertEqual(1, len(engine.SESSIONS))
        status, headers, raw = self.request("POST", "/alpha", {
            "jsonrpc": "2.0", "method": "notifications/initialized"}, {"Mcp-Session-Id": sid})
        self.assertEqual(202, status)
        self.assertEqual(sid, headers.get("mcp-session-id"))
        self.assertEqual(b"", raw)

    def test_unknown_and_expired_sessions_return_404(self):
        probe = {"jsonrpc": "2.0", "id": 9, "method": "test/env"}
        status, _headers, _raw = self.request("POST", "/alpha", probe, {"Mcp-Session-Id": "unknown"})
        self.assertEqual(404, status)
        sid = self.initialize()
        engine.SESSIONS[sid].last_activity = time.time() - engine.IDLE_TIMEOUT - 1
        status, _headers, _raw = self.request("POST", "/alpha", probe, {"Mcp-Session-Id": sid})
        self.assertEqual(404, status)
        self.assertNotIn(sid, engine.SESSIONS)

    def test_cross_route_session_is_rejected(self):
        sid = self.initialize("alpha")
        probe = {"jsonrpc": "2.0", "id": 9, "method": "test/env"}
        status, _headers, _raw = self.request("POST", "/beta", probe, {"Mcp-Session-Id": sid})
        self.assertEqual(404, status)
        self.assertIn(sid, engine.SESSIONS, "a cross-route probe must not delete the real session")

    def test_delete_requires_a_known_session_on_the_same_route(self):
        status, _headers, _raw = self.request("DELETE", "/alpha", headers={"Mcp-Session-Id": "missing"})
        self.assertEqual(404, status)
        sid = self.initialize()
        status, _headers, _raw = self.request("DELETE", "/beta", headers={"Mcp-Session-Id": sid})
        self.assertEqual(404, status)
        status, _headers, _raw = self.request("DELETE", "/alpha", headers={"Mcp-Session-Id": sid})
        self.assertEqual(200, status)
        status, _headers, _raw = self.request("POST", "/alpha", {
            "jsonrpc": "2.0", "id": 2, "method": "test/env"}, {"Mcp-Session-Id": sid})
        self.assertEqual(404, status)

    def test_child_environment_is_scrubbed_per_route(self):
        sid = self.initialize("alpha")
        status, _headers, raw = self.request("POST", "/alpha", {
            "jsonrpc": "2.0", "id": 2, "method": "test/env"}, {"Mcp-Session-Id": sid})
        self.assertEqual(200, status)
        child = rpc_body(raw)["result"]["env"]
        self.assertEqual("required-secret-marker", child["ROUTE_SECRET"])
        self.assertEqual("literal-secret-marker", child["ROUTE_LITERAL"])
        self.assertEqual("locale-allowed", child["LC_TEST"])
        self.assertIn("PATH", child)
        self.assertNotIn("PARENT_ONLY", child)
        self.assertNotIn("BETA_SECRET", child)
        beta_sid = self.initialize("beta")
        status, _headers, raw = self.request("POST", "/beta", {
            "jsonrpc": "2.0", "id": 3, "method": "test/env"}, {"Mcp-Session-Id": beta_sid})
        beta = rpc_body(raw)["result"]["env"]
        self.assertEqual("beta-secret-marker", beta["BETA_SECRET"])
        self.assertNotIn("ROUTE_SECRET", beta)

    def test_logs_redact_argv_and_env_values_and_are_mode_0600(self):
        sid = self.initialize()
        status, _headers, _raw = self.request("POST", "/alpha", {
            "jsonrpc": "2.0", "id": 2, "method": "test/log"}, {"Mcp-Session-Id": sid})
        self.assertEqual(200, status)
        text = ""
        deadline = time.time() + 3
        while time.time() < deadline:
            self.log_stream.flush()
            text = Path(engine.LOG_FILE).read_text(encoding="utf-8")
            if "stderr secrets:" in text:
                break
            time.sleep(0.05)
        self.assertIn("stderr secrets:", text)
        for secret in ("required-secret-marker", "literal-secret-marker", "argv-secret-marker"):
            self.assertNotIn(secret, text)
        self.assertIn("<redacted>", text)
        self.assertIn("argument(s) redacted", text)
        self.assertEqual(0o600, stat.S_IMODE(os.stat(engine.LOG_FILE).st_mode))

    def test_log_rotates_on_write_and_at_startup_with_private_modes(self):
        self.assertEqual(5 * 1024 * 1024, engine.LOG_MAX_BYTES)
        original_file, original_limit = engine.LOG_FILE, engine.LOG_MAX_BYTES
        engine.LOG_FILE = str(self.root / "rotate.log")
        engine.LOG_MAX_BYTES = 1000
        stream = None
        try:
            stream = engine._open_log_append()
            stream.write("a" * 600)
            self.assertFalse(Path(engine.LOG_FILE + ".1").exists())
            stream.write("b" * 600)
            backup = Path(engine.LOG_FILE + ".1")
            current = Path(engine.LOG_FILE)
            self.assertEqual(1200, backup.stat().st_size)
            self.assertEqual(0, current.stat().st_size)
            self.assertEqual(0o600, stat.S_IMODE(backup.stat().st_mode))
            self.assertEqual(0o600, stat.S_IMODE(current.stat().st_mode))
            stream.write("fresh")
            stream.close()
            with open(engine.LOG_FILE, "a", encoding="utf-8") as raw:
                raw.write("c" * 1100)
            stream = engine._open_log_append()  # startup rotation
            self.assertEqual(0, current.stat().st_size)
            self.assertEqual("fresh" + "c" * 1100, backup.read_text(encoding="utf-8"))
            self.assertEqual(0o600, stat.S_IMODE(backup.stat().st_mode))
        finally:
            if stream is not None:
                stream.close()
            engine.LOG_FILE = original_file
            engine.LOG_MAX_BYTES = original_limit

    def test_unknown_route_is_404_and_warm_pool_is_lazy(self):
        spawned = threading.Event()
        with mock.patch.object(engine, "_spawn_warm", side_effect=lambda name: spawned.set()) as spawn:
            self.assertEqual(404, self.request("GET", "/not-selected")[0])
            self.assertIsNone(engine._claim_warm("alpha"))
            self.initialize()
            # PREWARM_STDIO is off: no claim, request or session may ever start a warm spawn.
            spawn.assert_not_called()
            self.assertIsNone(engine.WARM.get("alpha"))
            # Positive control: with pre-warm on, claiming does trigger exactly one refill.
            engine.PREWARM_STDIO = True
            self.assertIsNone(engine._claim_warm("alpha"))
            self.assertTrue(spawned.wait(5), "pre-warm enabled but no refill was started")
            spawn.assert_called_with("alpha")

    def test_missing_and_unpinned_bundles_disable_only_their_routes(self):
        catalog = self.root / "catalog.json"
        catalog.write_text(json.dumps({"servers": {
            "good": {"url": "http://127.0.0.1:9/mcp"},
            "missing": {"mcpb": "missing.mcpb", "sha256": "a" * 64},
            "unpinned": {"mcpb": "unpinned.mcpb"},
        }}), encoding="utf-8")
        routes, _hooks, _fingerprint, unavailable, _bundles = engine.load_profile(catalog)
        self.assertIn("good", routes)
        self.assertNotIn("missing", routes)
        self.assertNotIn("unpinned", routes)
        self.assertIn("bundle not found", unavailable["missing"])
        self.assertIn("require a sha256 pin", unavailable["unpinned"])
        self.assertEqual(set(unavailable), {"missing", "unpinned"})
        selected, _hooks, _fingerprint, unavailable, _bundles = engine.load_profile(catalog, routes={"good"})
        self.assertEqual(["good"], sorted(selected))
        self.assertEqual({}, unavailable, "unselected bundles must not even be resolved")

    def test_profile_hooks_do_not_execute_for_read_only_loads(self):
        marker = self.root / "hook-executed"
        hook = self.root / "hooks.py"
        hook.write_text("from pathlib import Path\n"
                        f"Path({str(marker)!r}).write_text('yes')\n"
                        "def route_config(name, cfg): return {}\n", encoding="utf-8")
        catalog = self.root / "hook-catalog.json"
        catalog.write_text(json.dumps({"hooks": {"module": "hooks.py"}, "servers": {
            "good": {"url": "http://127.0.0.1:9/mcp"}}}), encoding="utf-8")
        routes, hooks, fingerprint, _unavailable, _bundles = engine.load_profile(catalog, allow_hooks=False)
        self.assertIn("good", routes)
        self.assertIsNone(hooks)
        self.assertFalse(marker.exists())
        _routes, hooks, serve_fingerprint, _unavailable, _bundles = engine.load_profile(catalog, allow_hooks=True)
        self.assertIsNotNone(hooks)
        self.assertTrue(marker.exists())
        self.assertEqual(fingerprint, serve_fingerprint)

    def test_routes_flag_filters_describe_output(self):
        catalog = self.root / "selected.json"
        catalog.write_text(json.dumps({"servers": {
            "alpha": {"url": "http://127.0.0.1:9/a"},
            "beta": {"url": "http://127.0.0.1:9/b"},
        }}), encoding="utf-8")
        env = {"PATH": os.environ.get("PATH", ""), "HOME": str(self.root)}
        result = subprocess.run([sys.executable, "-I", str(ENGINE_PATH), "--describe", "--catalog", str(catalog),
                                 "--routes", "alpha,absent", "--log-dir", str(self.root / "describe-logs"),
                                 "--token-file", str(self.root / "describe-token")],
                                capture_output=True, text=True, timeout=15, env=env)
        self.assertEqual(0, result.returncode, result.stderr)
        described = json.loads(result.stdout)
        self.assertEqual(["alpha"], described["servers"])
        self.assertEqual(["absent"], described["unknown"])
        selected_only = subprocess.run([sys.executable, "-I", str(ENGINE_PATH), "--describe", "--catalog", str(catalog),
                                        "--routes", "alpha", "--log-dir", str(self.root / "describe-logs"),
                                        "--token-file", str(self.root / "describe-token")],
                                       capture_output=True, text=True, timeout=15, env=env)
        self.assertEqual(0, selected_only.returncode, selected_only.stderr)
        only_doc = json.loads(selected_only.stdout)
        self.assertEqual(described["fingerprint"], only_doc["fingerprint"],
                         "unknown selections must not change the filtered-route fingerprint")
        spaced = subprocess.run([sys.executable, "-I", str(ENGINE_PATH), "--describe", "--catalog", str(catalog),
                                 "--routes", "alpha", "beta", "--log-dir", str(self.root / "describe-logs"),
                                 "--token-file", str(self.root / "describe-token")],
                                capture_output=True, text=True, timeout=15, env=env)
        self.assertEqual(0, spaced.returncode, spaced.stderr)
        self.assertEqual(["alpha", "beta"], json.loads(spaced.stdout)["servers"])

    def test_no_env_file_disables_all_dotenv_loading(self):
        log_dir = self.root / "no-env-logs"
        log_dir.mkdir()
        (log_dir / ".env").write_text('DOTENV_MARKER="from-dotenv"\n', encoding="utf-8")
        catalog = self.root / "env-catalog.json"
        catalog.write_text(json.dumps({"servers": {"alpha": {"command": ["python", "${DOTENV_MARKER}"]}}}),
                           encoding="utf-8")
        spec = importlib.util.spec_from_file_location("gojo_engine_env_test", ENGINE_PATH)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        args = SimpleNamespace(log_dir=str(log_dir), token_file=str(self.root / "env-token"),
                               env_file="", no_env_file=True, package_dir="", bundle_cache="",
                               catalog=[str(catalog)], routes=None, serve=False, check=None,
                               sync_clients=False, describe=True)
        with mock.patch.dict(os.environ, {}, clear=True):
            module.configure(args)
            self.assertEqual("${DOTENV_MARKER}", module.CATALOG["alpha"]["command"][1])
            self.assertNotIn("DOTENV_MARKER", os.environ)
            args.no_env_file = False
            module.configure(args)
            self.assertEqual("from-dotenv", module.CATALOG["alpha"]["command"][1])

    def test_adversarial_mcpb_archive_members_are_refused(self):
        cases = {
            "zip-slip": "../outside",
            "absolute": "/absolute/path",
            "drive-absolute": "C:/outside",
            "drive-relative": "C:outside",
            "unc": r"\\server\share\outside",
        }
        for label, member in cases.items():
            with self.subTest(label=label):
                path = self.root / f"{label}.mcpb"
                with zipfile.ZipFile(path, "w") as zf:
                    zf.writestr(member, "bad")
                    zf.writestr("manifest.json", "{}")
                with self.assertRaises(engine.ConfigError):
                    engine.read_bundle_manifest(path)
        symlink = self.root / "symlink.mcpb"
        with zipfile.ZipFile(symlink, "w") as zf:
            info = zipfile.ZipInfo("link")
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            zf.writestr(info, "../../outside")
            zf.writestr("manifest.json", "{}")
        with self.assertRaisesRegex(engine.ConfigError, "symlinks"):
            engine.read_bundle_manifest(symlink)

    def test_file_upstream_is_a_clean_http_error(self):
        engine.CATALOG["file"] = {"url": "file:///etc/passwd"}
        status, _headers, raw = self.request("GET", "/file")
        self.assertEqual(502, status)
        self.assertIn("http or https", rpc_body(raw)["error"]["message"])
        self.assertEqual(200, self.request("GET", "/")[0])

    def _upstream_server(self, handler):
        httpd = engine.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        httpd.daemon_threads = True
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        return httpd

    def test_cross_origin_redirect_strips_credential_headers(self):
        seen = {}

        class Destination(engine.BaseHTTPRequestHandler):
            def do_GET(self):
                seen.update({k.lower(): v for k, v in self.headers.items()})
                body = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        destination = self._upstream_server(Destination)
        target = f"http://127.0.0.1:{destination.server_address[1]}/land"

        class Redirect(engine.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", target)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *_args):
                pass

        source = self._upstream_server(Redirect)
        engine.CATALOG["redirect"] = {"url": f"http://127.0.0.1:{source.server_address[1]}/start",
                                      "headers": {"Authorization": "Bearer upstream-secret",
                                                  "X-Api-Key": "api-secret", "X-Custom-Credential": "custom-secret"}}
        status, _headers, raw = self.request("GET", "/redirect")
        self.assertEqual(200, status, raw)
        for name in ("authorization", "x-api-key", "x-custom-credential"):
            self.assertNotIn(name, seen)
        self.assertIn("accept", seen)

    def test_same_origin_redirect_keeps_authorization(self):
        seen = {}

        class SameOrigin(engine.BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/start":
                    self.send_response(302)
                    self.send_header("Location", "/land")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                seen.update({k.lower(): v for k, v in self.headers.items()})
                self.send_response(200)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *_args):
                pass

        upstream = self._upstream_server(SameOrigin)
        engine.CATALOG["same"] = {"url": f"http://127.0.0.1:{upstream.server_address[1]}/start",
                                  "headers": {"Authorization": "Bearer upstream-secret"}}
        self.assertEqual(200, self.request("GET", "/same")[0])
        self.assertEqual("Bearer upstream-secret", seen.get("authorization"))

    def test_required_token_is_only_added_to_user_level_clients(self):
        engine.REQUIRE_TOKEN = True
        home = self.root / "client-home"
        workspace = self.root / "workspace"
        (home / ".cursor").mkdir(parents=True)
        desktop = home / "claude_desktop_config.json"
        codex = home / ".codex" / "config.toml"
        with mock.patch.object(engine.Path, "home", return_value=home), \
                mock.patch.object(engine, "_claude_desktop_config_path", return_value=str(desktop)), \
                mock.patch.object(engine, "_codex_config_path", return_value=str(codex)):
            helper = shlex.join([sys.executable, str(ROOT / "gojo.mjs"), "mcp", "token",
                                 "--header-json", "--token-file", engine.TOKEN_FILE])
            result = engine.sync_workspace_clients(
                workspace, f"http://127.0.0.1:{engine.PORT}", ["alpha"], code_helper=helper)
        self.assertEqual(0, result)
        code = json.loads((workspace / ".mcp.json").read_text(encoding="utf-8"))
        cursor = json.loads((home / ".cursor" / "mcp.json").read_text(encoding="utf-8"))
        desktop_data = json.loads(desktop.read_text(encoding="utf-8"))
        self.assertNotIn(engine.GATEWAY_TOKEN, json.dumps(code))
        self.assertNotIn("headers", code["mcpServers"]["alpha"])
        self.assertEqual(helper, code["mcpServers"]["alpha"]["headersHelper"])
        self.assertIn(engine.TOKEN_FILE, code["mcpServers"]["alpha"]["headersHelper"])
        self.assertEqual(f"Bearer {engine.GATEWAY_TOKEN}",
                         cursor["mcpServers"]["alpha"]["headers"]["Authorization"])
        args = desktop_data["mcpServers"]["alpha"]["args"]
        self.assertIn(engine.MCP_REMOTE_PACKAGE, args)
        self.assertTrue(any(engine.GATEWAY_TOKEN in arg for arg in args))
        self.assertNotIn("mcp-remote", args, "mcp-remote must be pinned to an exact package version")
        codex_text = codex.read_text(encoding="utf-8")
        import tomllib
        codex_data = tomllib.loads(codex_text)
        self.assertEqual(engine.CODEX_TOKEN_ENV,
                         codex_data["mcp_servers"]["alpha"]["bearer_token_env_var"])
        self.assertNotIn(engine.GATEWAY_TOKEN, codex_text,
                         "Codex receives an environment variable name, never the bearer itself")

    def test_config_write_preserves_conflicts_modes_and_symlink_targets(self):
        target = self.root / "cursor.json"
        target.write_text(json.dumps({"mcpServers": {"alpha": {"url": "https://manual.invalid"}}}),
                          encoding="utf-8")
        os.chmod(target, 0o640)
        engine._sync_one_config(str(target), "url", True)
        data = json.loads(target.read_text(encoding="utf-8"))
        self.assertEqual({"url": "https://manual.invalid"}, data["mcpServers"]["alpha"])
        self.assertIn("beta", data["mcpServers"])
        self.assertEqual(0o640, stat.S_IMODE(target.stat().st_mode))
        real = self.root / "real.json"
        real.write_text('{"mcpServers":{}}', encoding="utf-8")
        link = self.root / "link.json"
        link.symlink_to(real)
        before = real.read_bytes()
        engine._sync_one_config(str(link), "url", True)
        self.assertEqual(before, real.read_bytes())
        self.assertTrue(link.is_symlink())
        legacy = self.root / "desktop.json"
        legacy.write_text(json.dumps({"mcpServers": {"alpha": {
            "command": "npx", "args": ["-y", "mcp-remote", engine.route_url("alpha")]}}}), encoding="utf-8")
        engine._sync_one_config(str(legacy), "mcp-remote", True)
        migrated = json.loads(legacy.read_text(encoding="utf-8"))
        self.assertIn(engine.MCP_REMOTE_PACKAGE, migrated["mcpServers"]["alpha"]["args"])

    def test_pid_record_checks_pid_start_time_and_token(self):
        started = engine._process_start_time(os.getpid())
        self.assertIsNotNone(started)
        record = {"pid": os.getpid(), "started": started, "token": engine.GATEWAY_TOKEN}
        self.assertEqual(os.getpid(), engine._verified_pid(record, engine.GATEWAY_TOKEN))
        self.assertIsNone(engine._verified_pid({**record, "started": started + 60}, engine.GATEWAY_TOKEN))
        self.assertIsNone(engine._verified_pid({**record, "token": "wrong"}, engine.GATEWAY_TOKEN))
        self.assertIsNone(engine._verified_pid(record, "wrong"))
        engine._write_pidfile()
        written = json.loads(Path(engine.PID_FILE).read_text(encoding="utf-8"))
        self.assertEqual({"pid", "started", "token"}, set(written))
        self.assertEqual(0o600, stat.S_IMODE(os.stat(engine.PID_FILE).st_mode))


class _StopReaper(Exception):
    pass


class _Clock:
    """Stands in for engine.time so the reaper loop runs one real pass and then stops, with no real sleeping."""

    def __init__(self):
        self.sleeps = 0

    def __getattr__(self, name):   # everything except sleep is the real time module (mktime, monotonic, ...)
        return getattr(time, name)

    def sleep(self, _seconds):
        self.sleeps += 1
        if self.sleeps > 1:
            raise _StopReaper


class _FastClock:
    """Real time, but sleeping is a no-op: bounded retry loops finish as soon as their deadline passes."""

    def __getattr__(self, name):
        return getattr(time, name)

    def sleep(self, _seconds):
        pass


class EnginePolicyTests(EngineBase):
    """Gateway tool policy: allow_tools, tool_defaults and auto_init, proven against what the child process really received."""

    def add_route(self, name="pol", **extra):
        log = self.root / f"{name}-calls.jsonl"
        engine.CATALOG[name] = {"command": [sys.executable, str(self.fake)],
                                "env": {"FAKE_CALL_LOG": str(log)}, **extra}
        return log

    @staticmethod
    def calls(log):
        return [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()] if log.exists() else []

    def post(self, route, sid, message):
        return self.request("POST", f"/{route}", message, {"Mcp-Session-Id": sid})

    def call(self, route, sid, name, arguments=None, id_=5):
        params = {"name": name}
        if arguments is not None:
            params["arguments"] = arguments
        status, _headers, raw = self.post(route, sid, {"jsonrpc": "2.0", "id": id_, "method": "tools/call", "params": params})
        return status, rpc_body(raw)

    def barrier(self, route, sid, log):
        """The child handles stdin in order: once a later ping is answered, every earlier message is in the log."""
        status, _headers, _raw = self.post(route, sid, {"jsonrpc": "2.0", "id": 999, "method": "test/ping"})
        self.assertEqual(200, status)
        return self.calls(log)

    def forwarded_tool_calls(self, log):
        return [c for c in self.calls(log) if c["method"] == "tools/call"]

    def test_allow_tools_filters_tools_list(self):
        log = self.add_route(allow_tools=["safe"])
        sid = self.initialize("pol")
        status, _headers, raw = self.post("pol", sid, {"jsonrpc": "2.0", "id": 3, "method": "tools/list"})
        self.assertEqual(200, status)
        self.assertEqual(["safe"], [t["name"] for t in rpc_body(raw)["result"]["tools"]])
        self.assertEqual([], self.forwarded_tool_calls(self.root / "pol-calls.jsonl") if log.exists() else [])

    def test_disallowed_call_is_refused_and_never_reaches_the_child(self):
        log = self.add_route(allow_tools=["safe"])
        sid = self.initialize("pol")
        status, body = self.call("pol", sid, "danger", {"x": 1}, id_=77)
        self.assertEqual(200, status)
        self.assertEqual(77, body["id"])
        self.assertEqual(-32601, body["error"]["code"])
        self.assertIn("not allowed", body["error"]["message"])
        status, body = self.call("pol", sid, "safe", {"x": 1})
        self.assertEqual(200, status)
        self.assertEqual("safe", body["result"]["called"]["name"])
        forwarded = [c["name"] for c in self.barrier("pol", sid, log) if c["method"] == "tools/call"]
        self.assertEqual(["safe"], forwarded)

    def test_disallowed_notification_form_is_not_forwarded_either(self):
        log = self.add_route(allow_tools=["safe"])
        sid = self.initialize("pol")
        status, _headers, raw = self.post("pol", sid, {
            "jsonrpc": "2.0", "method": "tools/call", "params": {"name": "danger", "arguments": {}}})
        self.assertEqual(200, status)
        self.assertEqual(-32601, rpc_body(raw)["error"]["code"])
        self.assertEqual([], [c for c in self.barrier("pol", sid, log) if c["method"] == "tools/call"])

    def test_call_without_a_tool_name_is_rejected_as_invalid_params(self):
        log = self.add_route(allow_tools=["safe"])
        open_log = self.add_route("open")
        for route, route_log in (("pol", log), ("open", open_log)):
            sid = self.initialize(route)
            for params in ({}, {"arguments": {"a": 1}}, {"name": ""}, None):
                with self.subTest(route=route, params=params):
                    message = {"jsonrpc": "2.0", "id": 8, "method": "tools/call"}
                    if params is not None:
                        message["params"] = params
                    status, _headers, raw = self.post(route, sid, message)
                    self.assertEqual(400, status)
                    body = rpc_body(raw)
                    self.assertEqual(-32602, body["error"]["code"])
                    self.assertEqual(8, body["id"])
            self.assertEqual([], [c for c in self.barrier(route, sid, route_log) if c["method"] == "tools/call"])

    def test_json_rpc_batches_cannot_smuggle_disallowed_calls(self):
        log = self.add_route(allow_tools=["safe"])
        sid = self.initialize("pol")
        batch = [{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "danger"}}]
        status, _headers, raw = self.post("pol", sid, batch)
        self.assertEqual(400, status)
        self.assertEqual(-32600, rpc_body(raw)["error"]["code"])
        self.assertEqual([], [c for c in self.barrier("pol", sid, log) if c["method"] == "tools/call"])

    def test_route_without_allow_tools_allows_everything_and_policy_is_per_route(self):
        open_log = self.add_route("open")
        self.add_route("pol", allow_tools=["safe"])
        sid = self.initialize("open")
        status, body = self.call("open", sid, "danger")
        self.assertEqual(200, status)
        self.assertEqual("danger", body["result"]["called"]["name"])
        self.assertEqual(["danger"], [c["name"] for c in self.barrier("open", sid, open_log) if c["method"] == "tools/call"])
        status, _headers, raw = self.post("open", sid, {"jsonrpc": "2.0", "id": 3, "method": "tools/list"})
        self.assertEqual(["safe", "danger"], [t["name"] for t in rpc_body(raw)["result"]["tools"]])

    def test_tool_defaults_fill_missing_and_empty_arguments_only(self):
        log = self.add_route(tool_defaults={"safe": {"region": "eu", "mode": "ro", "limit": 5}})
        sid = self.initialize("pol")
        status, body = self.call("pol", sid, "safe", {"mode": "rw", "extra": 1, "region": ""})
        self.assertEqual(200, status)
        arguments = body["result"]["called"]["arguments"]
        self.assertEqual({"region": "eu", "mode": "rw", "extra": 1, "limit": 5}, arguments)
        status, body = self.call("pol", sid, "safe")
        self.assertEqual({"region": "eu", "mode": "ro", "limit": 5}, body["result"]["called"]["arguments"])
        status, body = self.call("pol", sid, "danger", {"a": 1})
        self.assertEqual({"a": 1}, body["result"]["called"]["arguments"], "defaults belong to their own tool only")
        forwarded = [c for c in self.barrier("pol", sid, log) if c["method"] == "tools/call"]
        self.assertEqual("eu", forwarded[0]["arguments"]["region"])

    def test_encrypted_default_without_a_hook_is_omitted_not_leaked(self):
        self.add_route(tool_defaults={"safe": {"secret": {"encrypted": "ciphertext-marker"}, "plain": "yes"}})
        sid = self.initialize("pol")
        status, body = self.call("pol", sid, "safe", {})
        self.assertEqual(200, status)
        arguments = body["result"]["called"]["arguments"]
        self.assertEqual({"plain": "yes"}, arguments)
        self.assertNotIn("ciphertext-marker", json.dumps(body))

    def test_auto_init_runs_once_per_session_after_initialize(self):
        log = self.add_route(allow_tools=["safe"], auto_init="safe", tool_defaults={"safe": {"region": "eu"}})
        sid = self.initialize("pol")
        first = [c for c in self.barrier("pol", sid, log) if c["method"] == "tools/call"]
        self.assertEqual(1, len(first))
        self.assertTrue(str(first[0]["id"]).startswith("__autoinit__"))
        self.assertEqual("safe", first[0]["name"])
        self.assertEqual({"region": "eu"}, first[0]["arguments"], "auto-init goes through tool_defaults")
        self.call("pol", sid, "safe", {})
        again = [c for c in self.barrier("pol", sid, log) if c["method"] == "tools/call"]
        self.assertEqual(2, len(again), "only the real call was added; auto-init does not repeat")
        status, _headers, _raw = self.post("pol", sid, INIT)   # a repeated initialize on the same session
        self.assertEqual(200, status)
        self.assertEqual(2, len([c for c in self.barrier("pol", sid, log) if c["method"] == "tools/call"]),
                         "auto-init is per session, not per initialize")
        self.initialize("pol")
        self.assertEqual(3, len([c for c in self.calls(log) if c["method"] == "tools/call"]),
                         "a new session auto-initializes once more")

    def test_policy_helpers_on_edge_inputs(self):
        cfg = {"allow_tools": ["safe"]}
        self.assertTrue(engine.allowed_call({}, {"method": "tools/call", "params": {"name": "anything"}}))
        self.assertTrue(engine.allowed_call({"allow_tools": []}, {"method": "tools/call", "params": {"name": "x"}}))
        for method in ("tools/list", "resources/read", "initialize"):
            self.assertTrue(engine.allowed_call(cfg, {"method": method, "params": {"name": "danger"}}))
        self.assertTrue(engine.allowed_call(cfg, {"method": "tools/call", "params": {"name": "safe"}}))
        self.assertFalse(engine.allowed_call(cfg, {"method": "tools/call", "params": {"name": "Safe"}}))
        self.assertFalse(engine.allowed_call(cfg, {"method": "tools/call", "params": {"name": "safe "}}))
        self.assertEqual("x", engine.filter_tools("x", {"safe"}))
        self.assertEqual({"id": 1}, engine.filter_tools({"id": 1}, {"safe"}))
        mixed = {"result": {"tools": [{"name": "safe"}, {"name": "danger"}, "junk", {"nameless": 1}, None]}}
        self.assertEqual([{"name": "safe"}], engine.filter_tools(mixed, {"safe"})["result"]["tools"])
        message = {"method": "tools/list", "params": {"name": "safe"}}
        self.assertEqual({"method": "tools/list", "params": {"name": "safe"}},
                         engine.apply_tool_defaults({"tool_defaults": {"safe": {"a": 1}}}, message),
                         "defaults only apply to tools/call")

    def test_malformed_tool_call_params_get_a_json_rpc_error_not_a_crash(self):
        log = self.add_route(allow_tools=["safe"], tool_defaults={"safe": {"a": 1}})
        sid = self.initialize("pol")
        for params in ("a string", ["list"], 5, True, {"name": ["safe"]}, {"name": {"k": "safe"}}, {"name": 7},
                       {"name": "safe", "arguments": "not-an-object"}, {"name": "safe", "arguments": [1]}):
            with self.subTest(params=params):
                status, _headers, raw = self.post("pol", sid, {
                    "jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": params})
                self.assertEqual(400, status)
                self.assertEqual(-32602, rpc_body(raw)["error"]["code"])
        self.assertEqual([], self.handler_errors, "no request may crash the handler")
        self.assertEqual([], [c for c in self.barrier("pol", sid, log) if c["method"] == "tools/call"])
        status, body = self.call("pol", sid, "safe", None)
        self.assertEqual(200, status, "the session survives malformed calls")
        self.assertEqual({"a": 1}, body["result"]["called"]["arguments"])

    def test_valid_tool_call_predicate(self):
        ok = {"method": "tools/call", "params": {"name": "safe"}}
        self.assertTrue(engine.valid_tool_call(ok))
        self.assertTrue(engine.valid_tool_call({**ok, "params": {"name": "safe", "arguments": {}}}))
        self.assertTrue(engine.valid_tool_call({"method": "tools/list", "params": "anything goes"}))
        for params in (None, "x", [], {"name": None}, {"name": ""}, {"name": ["a"]}, {"name": "a", "arguments": 1}):
            self.assertFalse(engine.valid_tool_call({"method": "tools/call", "params": params}), params)
            self.assertFalse(engine.allowed_call({}, {"method": "tools/call", "params": params}), params)


class EngineManifestTests(EngineBase):
    """GET /manifest.json serves the file gojo wrote, as is, under the gateway's own access rule."""

    MANIFEST = {"schemaVersion": 1, "fingerprint": "abc", "servers": [
        {"name": "alpha", "kind": "stdio", "command": ["server", "--stdio"], "requiredEnv": ["ROUTE_SECRET"]}]}

    def setUp(self):
        super().setUp()
        self.manifest = self.root / "mcp" / "manifest.json"
        self.manifest.parent.mkdir()
        self.previous = engine.MANIFEST_FILE
        engine.MANIFEST_FILE = str(self.manifest)

    def tearDown(self):
        engine.MANIFEST_FILE = self.previous
        super().tearDown()

    def write(self, doc=None):
        self.manifest.write_text(json.dumps(doc or self.MANIFEST, indent=2) + "\n", encoding="utf-8")

    def test_serves_the_file_byte_for_byte_as_json_without_caching(self):
        self.write()
        for path in ("/manifest.json", "/manifest.json?x=1", "/.well-known/gojo-mcp-manifest.json"):
            with self.subTest(path=path):
                status, headers, raw = self.request("GET", path)
                self.assertEqual(200, status)
                self.assertEqual("application/json", headers["content-type"])
                self.assertEqual("no-store", headers["cache-control"])
                self.assertEqual(self.manifest.read_bytes(), raw)

    def test_a_rewritten_manifest_is_served_without_restarting(self):
        self.write()
        self.assertEqual(self.MANIFEST, rpc_body(self.request("GET", "/manifest.json")[2]))
        self.write({"schemaVersion": 1, "servers": []})
        self.assertEqual([], rpc_body(self.request("GET", "/manifest.json")[2])["servers"])

    def test_a_missing_manifest_is_a_json_404_naming_the_command(self):
        status, headers, raw = self.request("GET", "/manifest.json")
        self.assertEqual(404, status)
        self.assertEqual("application/json", headers["content-type"])
        self.assertIn("gojo mcp manifest", rpc_body(raw)["hint"])
        engine.MANIFEST_FILE = ""
        self.assertEqual(404, self.request("GET", "/manifest.json")[0])

    def test_a_symlinked_or_non_regular_manifest_is_not_followed(self):
        target = self.root / "elsewhere.json"
        target.write_text('{"secret": "outside-secret-marker"}', encoding="utf-8")
        self.manifest.symlink_to(target)
        status, _headers, raw = self.request("GET", "/manifest.json")
        self.assertEqual(404, status)
        self.assertNotIn(b"outside-secret-marker", raw)

    def test_client_auth_applies_to_the_manifest_like_any_route(self):
        self.write()
        self.assertEqual(200, self.request("GET", "/manifest.json")[0])
        engine.REQUIRE_TOKEN = True
        self.assertEqual(401, self.request("GET", "/manifest.json")[0])
        self.assertEqual(401, self.request("GET", "/manifest.json", headers={"Authorization": "Bearer wrong"})[0])
        self.assertEqual(401, self.request("GET", "/.well-known/gojo-mcp-manifest.json")[0])
        status, _headers, raw = self.request(
            "GET", "/manifest.json", headers={"Authorization": f"Bearer {engine.GATEWAY_TOKEN}"})
        self.assertEqual(200, status)
        self.assertEqual(self.MANIFEST, rpc_body(raw))

    def test_the_host_rule_still_applies(self):
        self.write()
        status, _headers, _raw = self.request("GET", "/manifest.json", headers={"Host": "attacker.example"})
        self.assertEqual(403, status)

    def test_route_configuration_never_reaches_the_response(self):
        # The engine serves the file only: literals in the catalog (env, argv) are
        # never merged into it.
        self.write()
        _status, _headers, raw = self.request("GET", "/manifest.json")
        for marker in (b"literal-secret-marker", b"argv-secret-marker", b"required-secret-marker"):
            self.assertNotIn(marker, raw)

    def test_the_post_method_is_not_a_manifest_endpoint(self):
        self.write()
        status, _headers, raw = self.request("POST", "/manifest.json", {})
        self.assertNotEqual(self.manifest.read_bytes(), raw)
        self.assertNotEqual(200, status)


class EngineHttpEdgeTests(EngineBase):
    def raw_post(self, headers, body=b""):
        head = "".join(f"{k}: {v}\r\n" for k, v in headers.items())
        payload = (f"POST /alpha HTTP/1.1\r\nHost: 127.0.0.1:{engine.PORT}\r\n"
                   f"Content-Type: application/json\r\n{head}\r\n").encode("ascii") + body
        return raw_http(engine.PORT, payload)

    def test_chunked_request_bodies_are_rejected_without_creating_a_session(self):
        body = b"5\r\nhello\r\n0\r\n\r\n"
        answer = self.raw_post({"Transfer-Encoding": "chunked"}, body)
        self.assertEqual(400, raw_status(answer))
        self.assertIn(b"chunked", answer)
        self.assertEqual({}, engine.SESSIONS)

    def test_chunked_plus_content_length_smuggling_is_rejected(self):
        answer = self.raw_post({"Transfer-Encoding": "chunked", "Content-Length": "5"}, b"0\r\n\r\n")
        self.assertEqual(400, raw_status(answer))
        self.assertEqual({}, engine.SESSIONS)

    def test_invalid_content_lengths_are_rejected(self):
        for value in ("-1", "abc", "1.5", "0x10"):
            with self.subTest(content_length=value):
                answer = self.raw_post({"Content-Length": value})
                self.assertEqual(400, raw_status(answer), answer)
                self.assertIn(b"Content-Length", answer)
        self.assertEqual({}, engine.SESSIONS)

    def test_oversize_body_is_rejected_from_the_header_alone(self):
        answer = self.raw_post({"Content-Length": str(engine.MAX_BODY_BYTES + 1)})
        self.assertEqual(413, raw_status(answer))
        self.assertEqual({}, engine.SESSIONS)
        self.assertEqual(200, self.request("GET", "/")[0], "the engine keeps serving afterwards")

    def test_unavailable_routes_answer_503_for_every_method_and_never_spawn(self):
        engine.UNAVAILABLE = {"gone": "bundle supports linux, not darwin"}
        for method, body in (("GET", None), ("POST", INIT), ("DELETE", None)):
            for path in ("/gone", "/mcp/gone"):
                with self.subTest(method=method, path=path):
                    status, _headers, raw = self.request(method, path, body)
                    self.assertEqual(503, status, raw)
                    error = rpc_body(raw)["error"]
                    self.assertEqual(-32001, error["code"])
                    self.assertIn("bundle supports linux, not darwin", error["message"])
        self.assertEqual({}, engine.SESSIONS)
        status, _headers, raw = self.request("GET", "/")
        self.assertEqual({"gone": "bundle supports linux, not darwin"}, rpc_body(raw)["unavailable"])

    def test_query_string_token_is_not_accepted(self):
        engine.REQUIRE_TOKEN = True
        self.assertEqual(401, self.request("GET", f"/?token={engine.GATEWAY_TOKEN}")[0])
        for header in ("Bearer", "Bearer ", f"Basic {engine.GATEWAY_TOKEN}", engine.GATEWAY_TOKEN):
            with self.subTest(header=header):
                self.assertEqual(401, self.request("GET", "/", headers={"Authorization": header})[0])
        self.assertEqual(200, self.request("GET", "/", headers={"Authorization": f"bearer {engine.GATEWAY_TOKEN}"})[0],
                         "the Bearer scheme is case-insensitive")


class EngineTokenFileTests(EngineBase):
    def use(self, path):
        engine.TOKEN_FILE = str(path)

    @staticmethod
    def put(path, content, mode=0o600):
        """Write a token file with an exact mode, so a test fails for the reason it names and no other."""
        path.write_bytes(content if isinstance(content, bytes) else content.encode("utf-8"))
        os.chmod(path, mode)

    def test_creation_is_private_idempotent_and_creates_parents(self):
        path = self.root / "new" / "nested" / "token"
        self.use(path)
        token = engine._ensure_token()
        self.assertGreaterEqual(len(token), 32)
        self.assertEqual(0o600, stat.S_IMODE(path.stat().st_mode))
        self.assertEqual(token + "\n", path.read_text(encoding="utf-8"))
        self.assertEqual(token, engine._ensure_token())
        self.assertEqual(token, engine._read_token())

    def test_symlinked_token_file_is_refused_and_never_written_through(self):
        real = self.root / "real-token"
        self.put(real, "a" * 40 + "\n")            # a perfectly valid token behind a symlink
        link = self.root / "token-link"
        link.symlink_to(real)
        self.use(link)
        with self.assertRaises(engine.ConfigError):
            engine._read_token()
        with self.assertRaises(engine.ConfigError):
            engine._ensure_token()
        self.assertEqual("a" * 40 + "\n", real.read_text(encoding="utf-8"))

    def test_dangling_symlink_is_refused_and_its_target_is_not_created(self):
        target = self.root / "does-not-exist"
        link = self.root / "dangling-token"
        link.symlink_to(target)
        self.use(link)
        with self.assertRaises(engine.ConfigError):
            engine._ensure_token()
        self.assertFalse(target.exists())

    def test_empty_whitespace_oversize_binary_and_directory_tokens_are_refused(self):
        cases = {"empty": b"", "whitespace": b"  \n\t\n", "oversize": b"t" * 5000, "binary": b"\xff\xfe\x00bad"}
        for label, content in cases.items():
            with self.subTest(label=label):
                path = self.root / f"token-{label}"
                self.put(path, content)               # 0600, so only the content can be the reason
                self.use(path)
                with self.assertRaises(engine.ConfigError):
                    engine._read_token()
                with self.assertRaises(engine.ConfigError):
                    engine._ensure_token()
                self.assertEqual(content, path.read_bytes(), "a bad token file is never silently replaced")
        directory = self.root / "token-dir"
        directory.mkdir(mode=0o700)
        self.use(directory)
        with self.assertRaises(engine.ConfigError):
            engine._read_token()

    def test_token_files_with_loose_permissions_are_refused_and_left_alone(self):
        for mode in (0o644, 0o640, 0o660, 0o666, 0o700):
            with self.subTest(mode=oct(mode)):
                path = self.root / f"token-{mode:o}"
                self.put(path, "b" * 40 + "\n", mode)
                self.use(path)
                with self.assertRaisesRegex(engine.ConfigError, "0600"):
                    engine._read_token()
                with self.assertRaises(engine.ConfigError):
                    engine._ensure_token()
                self.assertEqual("b" * 40 + "\n", path.read_text(encoding="utf-8"))
        path = self.root / "token-good"
        self.put(path, "c" * 40 + "\n", 0o600)
        self.use(path)
        self.assertEqual("c" * 40, engine._read_token())

    def test_missing_token_file_reads_as_none(self):
        self.use(self.root / "absent" / "token")
        self.assertIsNone(engine._read_token())

    # The O_EXCL winner writes its token after creating the file; a concurrent first start used to read the
    # still-empty file and fail instead of waiting for the token.
    def test_concurrent_first_start_never_sees_a_half_written_token(self):
        path = self.root / "race" / "token"
        self.use(path)
        created, release = threading.Event(), threading.Event()
        real_fdopen = os.fdopen

        def paused_fdopen(*args, **kwargs):
            created.set()           # the file exists but is still empty
            release.wait(10)
            return real_fdopen(*args, **kwargs)

        winner = []
        with mock.patch.object(engine.os, "fdopen", side_effect=paused_fdopen):
            thread = threading.Thread(target=lambda: winner.append(engine._ensure_token()), daemon=True)
            thread.start()
            try:
                self.assertTrue(created.wait(5))
                threading.Timer(0.3, release.set).start()
                loser = engine._ensure_token()
            finally:
                release.set()
                thread.join(5)
        self.assertEqual(winner[0], loser)

    # Opening a FIFO at the token path used to block forever.
    def test_fifo_at_the_token_path_does_not_hang_the_engine(self):
        path = self.root / "fifo-token"
        os.mkfifo(path)
        self.use(path)
        outcome = []

        def read():
            try:
                outcome.append(engine._read_token())
            except engine.ConfigError as exc:
                outcome.append(exc)

        thread = threading.Thread(target=read, daemon=True)
        thread.start()
        thread.join(2)
        hung = thread.is_alive()
        if hung:   # unblock the stuck open() so the test process can finish cleanly
            fd = os.open(path, os.O_WRONLY | os.O_NONBLOCK)
            os.close(fd)
            thread.join(5)
        self.assertFalse(hung, "reading the token blocked on a FIFO")
        self.assertIsInstance(outcome[0], engine.ConfigError)


class EngineProcessControlTests(EngineBase):
    def setUp(self):
        super().setUp()
        self.child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
        self.addCleanup(self.child.wait)
        self.addCleanup(self.child.kill)
        self.addCleanup(lambda: engine.os.path.exists(engine.PID_FILE) and Path(engine.PID_FILE).unlink())
        self.started = engine._process_start_time(self.child.pid)
        self.assertIsNotNone(self.started)

    def write_record(self, **overrides):
        record = {"pid": self.child.pid, "started": self.started, "token": engine.GATEWAY_TOKEN, **overrides}
        engine._atomic_write_text(Path(engine.PID_FILE), json.dumps(record) + "\n", 0o600)

    def stop(self, port_states=None):
        in_use = mock.patch.object(engine, "port_in_use", side_effect=port_states) if port_states \
            else mock.patch.object(engine, "port_in_use", return_value=True)
        with in_use, mock.patch.object(engine.urllib.request, "urlopen", side_effect=OSError("refused")) as urlopen, \
                mock.patch.object(engine.os, "kill") as kill, mock.patch.object(engine, "time", _FastClock()):
            result = engine.stop_running(timeout=0.05)
        return result, urlopen, kill

    def test_verified_record_is_the_only_thing_that_gets_signalled(self):
        self.write_record()
        result, _urlopen, kill = self.stop()
        self.assertFalse(result, "the port is still reported in use")
        kill.assert_called_once_with(self.child.pid, signal.SIGTERM)

    def test_no_signal_without_a_pidfile(self):
        result, _urlopen, kill = self.stop()
        self.assertFalse(result)
        kill.assert_not_called()

    def test_no_signal_when_token_start_time_or_pid_do_not_match(self):
        for label, overrides in {
            "wrong token": {"token": "someone-elses-token"},
            "reused pid (different start time)": {"started": self.started + 3600},
            "pid zero": {"pid": 0},
            "negative pid": {"pid": -1},
            "non-numeric pid": {"pid": "abc"},
            "missing field": {"started": None},
        }.items():
            with self.subTest(label=label):
                self.write_record(**overrides)
                _result, _urlopen, kill = self.stop()
                kill.assert_not_called()

    def test_symlinked_or_garbage_pidfile_is_ignored(self):
        real = self.root / "real.pid"
        engine._atomic_write_text(real, json.dumps({"pid": self.child.pid, "started": self.started,
                                                    "token": engine.GATEWAY_TOKEN}) + "\n")
        Path(engine.PID_FILE).symlink_to(real)
        self.assertIsNone(engine._read_pidfile())
        _result, _urlopen, kill = self.stop()
        kill.assert_not_called()
        Path(engine.PID_FILE).unlink()
        for garbage in ("not json", "[1,2]", "null"):
            Path(engine.PID_FILE).write_text(garbage, encoding="utf-8")
            os.chmod(engine.PID_FILE, 0o600)    # valid mode: only the content is wrong
            self.assertIsNone(engine._read_pidfile(), garbage)

    def test_pidfile_with_loose_permissions_is_not_trusted_to_kill_anything(self):
        for mode in (0o644, 0o640, 0o666):
            with self.subTest(mode=oct(mode)):
                self.write_record()
                os.chmod(engine.PID_FILE, mode)
                self.assertIsNone(engine._read_pidfile())
                _result, _urlopen, kill = self.stop()
                kill.assert_not_called()
        self.write_record()
        self.assertEqual(self.child.pid, engine._read_pidfile()["pid"], "positive control: 0600 is trusted")

    def test_graceful_shutdown_request_carries_the_bearer_token_and_precedes_any_kill(self):
        self.write_record()
        with mock.patch.object(engine, "port_in_use", side_effect=[True, False]), \
                mock.patch.object(engine.urllib.request, "urlopen") as urlopen, \
                mock.patch.object(engine.os, "kill") as kill, mock.patch.object(engine, "time", _FastClock()):
            self.assertTrue(engine.stop_running(timeout=1))
        request_sent = urlopen.call_args.args[0]
        self.assertEqual("POST", request_sent.get_method())
        self.assertTrue(request_sent.full_url.endswith(engine.SHUTDOWN_PATH))
        self.assertEqual(f"Bearer {engine.GATEWAY_TOKEN}", request_sent.get_header("Authorization"))
        kill.assert_not_called()

    def test_nothing_to_stop_when_the_port_is_free(self):
        with mock.patch.object(engine, "port_in_use", return_value=False), \
                mock.patch.object(engine.urllib.request, "urlopen") as urlopen, \
                mock.patch.object(engine.os, "kill") as kill, mock.patch.object(engine, "time", _FastClock()):
            self.assertTrue(engine.stop_running(timeout=0.25))
        urlopen.assert_not_called()
        kill.assert_not_called()

    def test_pidfile_is_only_removed_by_its_owner(self):
        pidfile = Path(engine.PID_FILE)
        self.write_record()                                  # another live process owns it
        engine._remove_own_pidfile()
        self.assertTrue(pidfile.exists())
        self.write_record(pid=os.getpid(), token="not-our-token")
        engine._remove_own_pidfile()
        self.assertTrue(pidfile.exists())
        self.write_record(pid=os.getpid())
        engine._remove_own_pidfile()
        self.assertFalse(pidfile.exists())


class EngineSessionLifecycleTests(EngineBase):
    def sessions(self):
        with engine.SESSIONS_LOCK:
            return dict(engine.SESSIONS)

    def reap_once(self):
        with mock.patch.object(engine, "time", _Clock()):
            with self.assertRaises(_StopReaper):
                engine._reap_idle_sessions()

    def test_reaper_closes_idle_and_dead_sessions_and_keeps_live_ones(self):
        idle_sid, dead_sid, live_sid = self.initialize(), self.initialize(), self.initialize()
        sessions = self.sessions()
        sessions[idle_sid].last_activity = time.time() - engine.IDLE_TIMEOUT - 5
        sessions[dead_sid].alive = False
        self.reap_once()
        self.assertEqual({live_sid}, set(self.sessions()))
        self.assertIsNotNone(sessions[idle_sid].proc.poll(), "idle child was not terminated")
        self.assertIsNotNone(sessions[dead_sid].proc.poll(), "dead session's child was not terminated")
        self.assertIsNone(sessions[live_sid].proc.poll(), "a live session must keep its child")

    def test_idle_timeout_zero_disables_idle_reaping_but_not_dead_session_cleanup(self):
        engine.IDLE_TIMEOUT = 0
        old_sid, dead_sid = self.initialize(), self.initialize()
        sessions = self.sessions()
        sessions[old_sid].last_activity = 0
        sessions[dead_sid].alive = False
        self.reap_once()
        self.assertEqual({old_sid}, set(self.sessions()))

    def test_a_request_refreshes_the_idle_clock(self):
        sid = self.initialize()
        session = self.sessions()[sid]
        session.last_activity = time.time() - engine.IDLE_TIMEOUT + 2
        before = session.last_activity
        status, _headers, _raw = self.request("POST", "/alpha", {"jsonrpc": "2.0", "id": 4, "method": "test/ping"},
                                              {"Mcp-Session-Id": sid})
        self.assertEqual(200, status)
        self.assertGreater(session.last_activity, before)
        self.reap_once()
        self.assertIn(sid, self.sessions())

    def test_a_stalled_child_times_out_with_a_json_rpc_error(self):
        sid = self.initialize()
        session = self.sessions()[sid]
        started = time.time()
        reply = session.request({"jsonrpc": "2.0", "id": 41, "method": "test/never-answers-with-this-id-but-ok"}, timeout=0.2)
        # The fake child answers every request, so use a message it cannot parse: send a request nobody replies to.
        self.assertEqual(41, reply["id"])
        self.assertLess(time.time() - started, 5)
        silent = self.root / "silent.py"
        silent.write_text("import sys\nfor _ in sys.stdin:\n    pass\n", encoding="utf-8")
        engine.CATALOG["silent"] = {"command": [sys.executable, str(silent)]}
        stalled = engine._spawn_session("silent", engine.CATALOG["silent"])
        self.addCleanup(stalled.close)
        reply = stalled.request({"jsonrpc": "2.0", "id": 42, "method": "initialize"}, timeout=0.3)
        self.assertEqual({"code": -32000, "message": "timeout"}, reply["error"])
        self.assertEqual({}, stalled._pending, "a timed-out request must not leak a pending slot")

    def test_requests_to_a_dead_child_fail_fast(self):
        sid = self.initialize()
        session = self.sessions()[sid]
        session.proc.kill()
        session.proc.wait(3)
        deadline = time.time() + 3
        while session.alive and time.time() < deadline:
            time.sleep(0.02)
        self.assertFalse(session.alive)
        status, _headers, _raw = self.request("POST", "/alpha", {"jsonrpc": "2.0", "id": 5, "method": "test/env"},
                                              {"Mcp-Session-Id": sid})
        self.assertEqual(404, status, "a dead session is evicted, the client must re-initialize")
        self.assertNotIn(sid, self.sessions())


class EngineBundleIntegrityTests(EngineBase):
    FIXTURE = ROOT / "tests" / "fixtures" / "make_bundle.py"

    def make_bundle(self, name="b", **flags):
        path = self.root / f"{name}.mcpb"
        subprocess.run([sys.executable, "-I", str(self.FIXTURE), str(path), "--name", name], check=True,
                       capture_output=True, text=True, timeout=30)
        return path

    def load(self, entry, **kwargs):
        catalog = self.root / "bundle-catalog.json"
        catalog.write_text(json.dumps({"servers": {"b": entry}}), encoding="utf-8")
        return engine.load_profile(catalog, **kwargs)

    def cache_entries(self):
        cache = Path(engine.BUNDLE_CACHE)
        return sorted(p.name for p in cache.iterdir()) if cache.exists() else []

    def test_matching_pin_loads_and_unpacks_to_a_content_addressed_directory(self):
        bundle = self.make_bundle()
        sha = engine._sha256_file(bundle)
        routes, _hooks, _fp, unavailable, bundles = self.load({
            "mcpb": str(bundle), "sha256": sha.upper(), "user_config": {"api_token": "t", "root": str(self.root)}})
        self.assertEqual({}, unavailable)
        self.assertIn("b", routes)
        self.assertEqual(sha, bundles["b"]["sha256"])
        self.assertTrue((Path(engine.BUNDLE_CACHE) / sha / "manifest.json").is_file())
        self.assertEqual([sha], self.cache_entries(), "no temporary unpack directories left behind")

    def test_pin_mismatch_disables_the_route_and_unpacks_nothing(self):
        bundle = self.make_bundle()
        routes, _hooks, _fp, unavailable, _bundles = self.load({"mcpb": str(bundle), "sha256": "0" * 64})
        self.assertNotIn("b", routes)
        self.assertIn("catalog pins", unavailable["b"])
        self.assertEqual([], self.cache_entries())

    def test_unreadable_bundle_has_no_metadata_for_cli_integrity_classification(self):
        bundle = self.make_bundle()
        sha = engine._sha256_file(bundle)
        with mock.patch.object(engine, "_sha256_file",
                               side_effect=PermissionError(13, "Permission denied", str(bundle))):
            routes, _hooks, _fp, unavailable, bundles = self.load({"mcpb": str(bundle), "sha256": sha})
        self.assertNotIn("b", routes)
        self.assertIn("Permission denied", unavailable["b"])
        self.assertNotIn("b", bundles, "integrity failures have no bundle metadata")

    def test_missing_bundle_credentials_keep_metadata_for_informational_cli_status(self):
        bundle = self.make_bundle()
        sha = engine._sha256_file(bundle)
        routes, _hooks, _fp, unavailable, bundles = self.load({"mcpb": str(bundle), "sha256": sha})
        self.assertNotIn("b", routes)
        self.assertIn("required user_config", unavailable["b"])
        self.assertEqual(sha, bundles["b"]["sha256"], "environmental unavailability retains bundle metadata")

    def test_bundle_modified_after_pinning_is_refused(self):
        bundle = self.make_bundle()
        pinned = engine._sha256_file(bundle)
        with open(bundle, "ab") as fh:
            fh.write(b"\0tampered")   # still a readable zip, but not the pinned bytes
        routes, _hooks, _fp, unavailable, _bundles = self.load({"mcpb": str(bundle), "sha256": pinned})
        self.assertNotIn("b", routes)
        self.assertIn("catalog pins", unavailable["b"])
        self.assertEqual([], self.cache_entries())

    def test_expansion_cap_is_enforced_when_reading_and_unpacking(self):
        bundle = self.make_bundle()
        sha = engine._sha256_file(bundle)
        with zipfile.ZipFile(bundle) as zf:
            total = sum(i.file_size for i in zf.infolist())
        self.assertGreater(total, 100)
        with mock.patch.object(engine, "MAX_BUNDLE_BYTES", total - 1):
            with self.assertRaisesRegex(engine.ConfigError, "expands beyond"):
                engine.read_bundle_manifest(bundle)
            with self.assertRaisesRegex(engine.ConfigError, "expands beyond"):
                engine.unpack_bundle(bundle, sha)
            routes, _hooks, _fp, unavailable, _bundles = self.load({"mcpb": str(bundle), "sha256": sha})
            self.assertNotIn("b", routes)
            self.assertIn("expands beyond", unavailable["b"])
        self.assertEqual([], self.cache_entries(), "a refused bundle leaves no partial unpack")
        with mock.patch.object(engine, "MAX_BUNDLE_BYTES", total):
            self.assertEqual("b", engine.read_bundle_manifest(bundle)["name"], "exactly at the cap is allowed")

    def test_unpack_refuses_path_traversal_and_writes_nothing_outside_the_cache(self):
        evil = self.root / "evil.mcpb"
        with zipfile.ZipFile(evil, "w") as zf:
            zf.writestr("manifest.json", json.dumps({"manifest_version": "0.3", "name": "e", "version": "1",
                                                     "server": {"type": "python", "mcp_config": {"command": "python3"}}}))
            zf.writestr("../escaped.txt", "bad")
        sha = engine._sha256_file(evil)
        with self.assertRaises(engine.ConfigError):
            engine.unpack_bundle(evil, sha)
        self.assertFalse((self.root / "escaped.txt").exists())
        self.assertFalse((Path(engine.BUNDLE_CACHE).parent / "escaped.txt").exists())
        self.assertEqual([], self.cache_entries())

    def test_unpack_is_idempotent_and_reuses_the_cached_directory(self):
        bundle = self.make_bundle()
        sha = engine._sha256_file(bundle)
        first = engine.unpack_bundle(bundle, sha)
        marker = first / "marker"
        marker.write_text("kept", encoding="utf-8")
        self.assertEqual(first, engine.unpack_bundle(bundle, sha))
        self.assertTrue(marker.exists(), "an existing content-addressed unpack is reused, not rebuilt")


class EngineRemoteBindTests(EngineBase):
    """run_server's bind policy, exercised without binding any non-loopback socket."""

    class StubServer:
        created = []

        def __init__(self, address, _handler):
            type(self).created.append(address)
            self.daemon_threads = False

        def serve_forever(self):
            raise KeyboardInterrupt

        def server_close(self):
            pass

    def run_server(self, host, allow_remote):
        self.StubServer.created = []
        engine.HOST, engine.ALLOW_REMOTE, engine.REQUIRE_TOKEN = host, allow_remote, False
        with mock.patch.object(engine, "ThreadingHTTPServer", self.StubServer), \
                mock.patch.object(engine, "_setup_logging"), mock.patch.object(engine, "_write_pidfile"), \
                mock.patch.object(engine, "_remove_own_pidfile"), \
                mock.patch.object(engine, "_reap_idle_sessions", lambda: None):
            engine.run_server()

    def test_non_loopback_host_without_opt_in_is_refused_before_binding(self):
        for host in ("0.0.0.0", "::", "192.0.2.10", "example.invalid"):
            with self.subTest(host=host):
                with self.assertRaises(SystemExit):
                    self.run_server(host, False)
                self.assertEqual([], self.StubServer.created, "must refuse before creating a listener")

    def test_remote_opt_in_forces_bearer_token_enforcement(self):
        self.run_server("0.0.0.0", True)
        self.assertEqual([("0.0.0.0", engine.PORT)], self.StubServer.created)
        self.assertTrue(engine.REQUIRE_TOKEN, "a non-loopback bind must never run without the token requirement")

    def test_loopback_hosts_bind_without_forcing_the_token(self):
        for host in ("127.0.0.1", "localhost", "::1"):
            with self.subTest(host=host):
                self.run_server(host, False)
                self.assertEqual([(host, engine.PORT)], self.StubServer.created)
                self.assertFalse(engine.REQUIRE_TOKEN)


@contextlib.contextmanager
def without_fchmod():
    """Simulate a platform (Windows) whose os module has no fchmod."""
    saved = os.fchmod
    del os.fchmod
    try:
        yield
    finally:
        os.fchmod = saved


class EngineInitializeRollbackTests(EngineBase):
    def add_route(self, name="init", env=None, command=None, **extra):
        log = self.root / f"{name}-calls.jsonl"
        engine.CATALOG[name] = {"command": command or [sys.executable, str(self.fake)],
                                "env": {"FAKE_CALL_LOG": str(log), **(env or {})}, **extra}
        return log

    def spawn_spy(self):
        spawned = []
        real = engine._spawn_session

        def spy(name, cfg):
            session = real(name, cfg)
            spawned.append(session)
            return session

        return spawned, mock.patch.object(engine, "_spawn_session", side_effect=spy)

    def test_successful_initialize_issues_and_registers_a_session(self):
        self.add_route()
        status, headers, raw = self.request("POST", "/init", INIT)
        self.assertEqual(200, status)
        sid = headers.get("mcp-session-id")
        self.assertTrue(sid)
        self.assertIn("result", rpc_body(raw))
        self.assertEqual([sid], list(engine.SESSIONS))

    def test_rejected_initialize_issues_no_session_and_stops_the_child(self):
        log = self.add_route(env={"FAKE_INIT_ERROR": "1"}, auto_init="safe")
        spawned, patch = self.spawn_spy()
        with patch:
            status, headers, raw = self.request("POST", "/init", INIT)
        self.assertEqual(200, status)
        self.assertEqual(-32000, rpc_body(raw)["error"]["code"])
        self.assertNotIn("mcp-session-id", headers, "a refused initialize must not hand out a session id")
        self.assertEqual({}, engine.SESSIONS)
        self.assertEqual(1, len(spawned))
        self.assertFalse(spawned[0].alive)
        self.assertIsNotNone(spawned[0].proc.poll(), "the child of a rejected initialize must be terminated")
        calls = [json.loads(line)["method"] for line in log.read_text(encoding="utf-8").splitlines()]
        self.assertNotIn("tools/call", calls, "auto-init must not run after a rejected initialize")

    def test_initialize_against_a_child_that_dies_issues_no_session(self):
        self.add_route(command=[sys.executable, "-c", "pass"])
        spawned, patch = self.spawn_spy()
        with patch:
            status, headers, raw = self.request("POST", "/init", INIT)
        self.assertEqual(200, status)
        self.assertIn("error", rpc_body(raw))
        self.assertNotIn("mcp-session-id", headers)
        self.assertEqual({}, engine.SESSIONS)
        self.assertIsNotNone(spawned[0].proc.poll())

    def test_repeated_rejected_initializes_do_not_accumulate_sessions_or_children(self):
        self.add_route(env={"FAKE_INIT_ERROR": "1"})
        spawned, patch = self.spawn_spy()
        with patch:
            for _ in range(3):
                self.assertEqual(200, self.request("POST", "/init", INIT)[0])
        self.assertEqual({}, engine.SESSIONS)
        self.assertEqual(3, len(spawned))
        self.assertTrue(all(s.proc.poll() is not None for s in spawned))

    def test_non_initialize_first_message_never_spawns_anything(self):
        self.add_route()
        spawned, patch = self.spawn_spy()
        with patch:
            for message in ({"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                            {"jsonrpc": "2.0", "method": "initialize"},
                            {"jsonrpc": "2.0", "id": None, "method": "initialize"}):
                with self.subTest(message=message):
                    self.assertEqual(400, self.request("POST", "/init", message)[0])
        self.assertEqual([], spawned)
        self.assertEqual({}, engine.SESSIONS)


class EngineClientConfigSecurityTests(EngineBase):
    def config(self, name="cursor.json", content=None, mode=0o600):
        path = self.root / name
        path.write_text(json.dumps(content if content is not None else {"mcpServers": {"manual": {"url": "https://m.invalid"}}}),
                        encoding="utf-8")
        os.chmod(path, mode)
        return path

    @staticmethod
    def mode(path):
        return stat.S_IMODE(os.lstat(path).st_mode)

    def sync(self, path, kind="url"):
        try:
            engine._sync_one_config(str(path), kind, True)
        except (ValueError, OSError):
            pass   # refusing loudly is fine; what matters is what was left on disk

    def test_backup_symlink_is_never_followed(self):
        cfg = self.config()
        victim = self.root / "victim.txt"
        victim.write_text("precious", encoding="utf-8")
        backup = Path(str(cfg) + ".bak")
        backup.symlink_to(victim)
        before = cfg.read_bytes()
        self.sync(cfg)
        self.assertEqual("precious", victim.read_text(encoding="utf-8"), "the symlink target was overwritten")
        self.assertTrue(backup.is_symlink())
        self.assertEqual(before, cfg.read_bytes(), "an unsafe backup must abort before the config is replaced")

    def test_dangling_backup_symlink_does_not_create_its_target(self):
        cfg = self.config()
        target = self.root / "never-created.txt"
        Path(str(cfg) + ".bak").symlink_to(target)
        before = cfg.read_bytes()
        self.sync(cfg)
        self.assertFalse(target.exists())
        self.assertEqual(before, cfg.read_bytes())

    def test_backup_never_reads_through_a_symlinked_source(self):
        real = self.config("real-source.json")
        link = self.root / "source-link.json"
        link.symlink_to(real)
        backup = self.root / "source-link.json.bak"
        with self.assertRaises(OSError):
            engine._write_client_backup(link, backup, 0o600)
        self.assertFalse(backup.exists(), "nothing may be copied through the symlink")
        fifo = self.root / "source.fifo"
        os.mkfifo(fifo)
        with self.assertRaises((OSError, ValueError)):
            engine._write_client_backup(fifo, self.root / "fifo.bak", 0o600)
        self.assertFalse((self.root / "fifo.bak").exists())

    def test_non_regular_backup_paths_abort_without_hanging(self):
        for kind in ("directory", "fifo"):
            with self.subTest(kind=kind):
                cfg = self.config(f"{kind}.json")
                backup = Path(str(cfg) + ".bak")
                if kind == "directory":
                    backup.mkdir()
                else:
                    os.mkfifo(backup)
                before = cfg.read_bytes()
                done = threading.Event()
                threading.Thread(target=lambda: (self.sync(cfg), done.set()), daemon=True).start()
                self.assertTrue(done.wait(5), "syncing blocked on a non-regular backup")
                self.assertEqual(before, cfg.read_bytes())

    def test_token_bearing_config_ends_up_private_even_if_it_was_world_readable(self):
        engine.REQUIRE_TOKEN = True
        original = {"mcpServers": {"manual": {"url": "https://m.invalid"}}}
        cfg = self.config(content=original, mode=0o644)
        original_bytes = cfg.read_bytes()
        self.sync(cfg)
        written = json.loads(cfg.read_text(encoding="utf-8"))
        self.assertEqual(f"Bearer {engine.GATEWAY_TOKEN}", written["mcpServers"]["alpha"]["headers"]["Authorization"])
        self.assertEqual({"url": "https://m.invalid"}, written["mcpServers"]["manual"], "foreign entries are preserved")
        self.assertEqual(0o600, self.mode(cfg), "a config holding the bearer must not stay 0644")
        backup = Path(str(cfg) + ".bak")
        self.assertEqual(original_bytes, backup.read_bytes(), "the backup is the pre-change copy")
        self.assertNotIn(engine.GATEWAY_TOKEN, backup.read_text(encoding="utf-8"))
        self.assertEqual(0o600, self.mode(backup), "the backup is created private too")

    def test_already_synced_config_is_still_tightened_when_a_token_is_required(self):
        engine.REQUIRE_TOKEN = True
        cfg = self.root / "synced.json"
        self.sync(cfg)                      # creates it with the bearer
        self.assertEqual(0o600, self.mode(cfg))
        os.chmod(cfg, 0o644)                # someone loosens it; the content is already up to date
        self.sync(cfg)
        self.assertEqual(0o600, self.mode(cfg))
        self.assertIn(engine.GATEWAY_TOKEN, cfg.read_text(encoding="utf-8"))

    def test_existing_loose_backup_is_replaced_atomically_and_made_private(self):
        engine.REQUIRE_TOKEN = True
        cfg = self.config(mode=0o644)
        backup = Path(str(cfg) + ".bak")
        backup.write_text("stale backup", encoding="utf-8")
        os.chmod(backup, 0o644)
        original = cfg.read_bytes()
        self.sync(cfg)
        self.assertEqual(original, backup.read_bytes())
        self.assertEqual(0o600, self.mode(backup))
        self.assertFalse(backup.is_symlink())
        leftovers = [p.name for p in self.root.iterdir() if p.name.startswith(".cursor.json")]
        self.assertEqual([], leftovers, "no temporary files are left next to the config")

    def test_codex_toml_preserves_settings_and_refuses_unsafe_writes(self):
        import tomllib
        cfg = self.root / "codex.toml"
        original = ('# retain this comment\nmodel = "example"\n'
                    '[mcp_servers.manual]\ncommand = "manual"\n')
        cfg.write_text(original, encoding="utf-8")
        os.chmod(cfg, 0o640)
        added, conflicts = engine._sync_codex_config(cfg, "http://127.0.0.1:3100", ["alpha"])
        self.assertEqual((1, []), (added, conflicts))
        text = cfg.read_text(encoding="utf-8")
        data = tomllib.loads(text)
        self.assertTrue(text.startswith(original))
        self.assertEqual("example", data["model"])
        self.assertEqual("http://127.0.0.1:3100/mcp/alpha", data["mcp_servers"]["alpha"]["url"])
        self.assertEqual(0o640, self.mode(cfg))
        # Extra native Codex options are not conflicts on a later sync.
        cfg.write_text(text + 'startup_timeout_sec = 30\n', encoding="utf-8")
        self.assertEqual((0, []), engine._sync_codex_config(cfg, "http://127.0.0.1:3100", ["alpha"]))
        self.assertEqual(30, tomllib.loads(cfg.read_text(encoding="utf-8"))["mcp_servers"]["alpha"]["startup_timeout_sec"])

        malformed = self.root / "malformed.toml"
        malformed.write_text("not valid TOML =", encoding="utf-8")
        before = malformed.read_bytes()
        with self.assertRaises(ValueError):
            engine._sync_codex_config(malformed, "http://127.0.0.1:3100", ["alpha"])
        self.assertEqual(before, malformed.read_bytes())

        inline = self.root / "inline.toml"
        inline.write_text('mcp_servers = { manual = { url = "https://m.invalid" } }\n', encoding="utf-8")
        before = inline.read_bytes()
        with self.assertRaises(ValueError):
            engine._sync_codex_config(inline, "http://127.0.0.1:3100", ["alpha"])
        self.assertEqual(before, inline.read_bytes(), "an inline parent cannot be extended by a subtable")

        real = self.root / "real.toml"
        real.write_text(original, encoding="utf-8")
        link = self.root / "linked.toml"
        link.symlink_to(real)
        before = real.read_bytes()
        with self.assertRaises(ValueError):
            engine._sync_codex_config(link, "http://127.0.0.1:3100", ["alpha"])
        self.assertEqual(before, real.read_bytes())
        self.assertTrue(link.is_symlink())

    def test_without_a_token_requirement_modes_are_preserved(self):
        for mode in (0o644, 0o640):
            with self.subTest(mode=oct(mode)):
                cfg = self.config(f"plain-{mode:o}.json", mode=mode)
                self.sync(cfg)
                self.assertEqual(mode, self.mode(cfg))
                self.assertEqual(mode, self.mode(Path(str(cfg) + ".bak")))
                self.assertNotIn("headers", json.loads(cfg.read_text(encoding="utf-8"))["mcpServers"]["alpha"])

    def test_new_config_is_private_only_when_it_carries_a_token(self):
        plain = self.root / "new-plain.json"
        self.sync(plain)
        self.assertEqual(0o644, self.mode(plain))
        engine.REQUIRE_TOKEN = True
        secret = self.root / "new-secret.json"
        self.sync(secret)
        self.assertEqual(0o600, self.mode(secret))


class EnginePlatformCompatibilityTests(EngineBase):
    """The engine also runs on platforms whose os module lacks fchmod (Windows)."""

    def test_atomic_write_applies_the_requested_mode_without_fchmod(self):
        old_umask = os.umask(0o077)
        try:
            for mode in (0o644, 0o640, 0o600):
                with self.subTest(mode=oct(mode)):
                    target = self.root / f"atomic-{mode:o}.txt"
                    with without_fchmod(), mock.patch.object(engine.os, "chmod", wraps=os.chmod) as chmod:
                        engine._atomic_write_text(target, "payload\n", mode)
                    self.assertEqual("payload\n", target.read_text(encoding="utf-8"))
                    self.assertEqual(mode, stat.S_IMODE(target.stat().st_mode))
                    self.assertTrue(chmod.called, "the chmod(path) fallback was not used")
                    self.assertEqual([], [p.name for p in self.root.iterdir() if p.name.startswith(f".atomic-{mode:o}")])
        finally:
            os.umask(old_umask)

    def test_client_backup_applies_the_requested_mode_without_fchmod(self):
        source = self.root / "source.json"
        source.write_text('{"a": 1}', encoding="utf-8")
        old_umask = os.umask(0o077)
        try:
            with without_fchmod():
                engine._write_client_backup(source, Path(str(source) + ".bak"), 0o644)
        finally:
            os.umask(old_umask)
        backup = Path(str(source) + ".bak")
        self.assertEqual('{"a": 1}', backup.read_text(encoding="utf-8"))
        self.assertEqual(0o644, stat.S_IMODE(backup.stat().st_mode))

    def test_token_creation_and_log_opening_work_without_fchmod(self):
        engine.TOKEN_FILE = str(self.root / "nofchmod" / "token")
        with without_fchmod():
            token = engine._ensure_token()
            stream = engine._open_log_append()
            stream.close()
        self.assertEqual(token, engine._read_token())
        self.assertEqual(0o600, stat.S_IMODE(Path(engine.TOKEN_FILE).stat().st_mode))
        self.assertEqual(0o600, stat.S_IMODE(os.stat(engine.LOG_FILE).st_mode))

    def test_pidfile_round_trip_without_fchmod(self):
        with without_fchmod():
            engine._write_pidfile()
        record = engine._read_pidfile()
        self.assertEqual(os.getpid(), record["pid"])
        self.assertEqual(os.getpid(), engine._verified_pid(record, engine.GATEWAY_TOKEN))


class EngineOwnershipTests(EngineBase):
    """Token and pidfile must belong to the current user (the mode checks live in EngineTokenFileTests)."""

    def foreign_uid(self):
        return mock.patch.object(engine.os, "getuid", return_value=os.getuid() + 1)

    def test_token_file_owned_by_another_user_is_refused(self):
        path = self.root / "owned-token"
        path.write_text("d" * 40 + "\n", encoding="utf-8")
        os.chmod(path, 0o600)
        engine.TOKEN_FILE = str(path)
        self.assertEqual("d" * 40, engine._read_token(), "positive control")
        with self.foreign_uid():
            with self.assertRaisesRegex(engine.ConfigError, "owned by the current user"):
                engine._read_token()
            with self.assertRaises(engine.ConfigError):
                engine._ensure_token()
        self.assertEqual("d" * 40 + "\n", path.read_text(encoding="utf-8"))

    def test_pidfile_owned_by_another_user_is_ignored(self):
        engine._write_pidfile()
        self.assertIsNotNone(engine._read_pidfile(), "positive control")
        with self.foreign_uid():
            self.assertIsNone(engine._read_pidfile())


class EngineSubprocessTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="gojo-engine-process-test-")
        self.root = Path(self.temp.name)
        self.catalog = self.root / "catalog.json"
        self.catalog.write_text('{"servers":{}}', encoding="utf-8")
        self.token = self.root / "gateway" / "token"
        self.logs = self.root / "logs"
        self.process = None
        self.output = None

    def tearDown(self):
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=3)
        if self.output is not None:
            self.output.close()
        self.temp.cleanup()

    @staticmethod
    def free_port():
        while True:
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            if port != 3100:
                return port

    def start(self, extra_env=None, attempts=5, extra_args=None):
        """Start the engine on an ephemeral loopback port; retry on the (rare) pick-then-bind race."""
        env = {"PATH": os.environ.get("PATH", ""), "HOME": str(self.root), "PYTHONDONTWRITEBYTECODE": "1",
               **(extra_env or {})}
        for _attempt in range(attempts):
            port = self.free_port()
            self.output = open(self.root / "process-output.log", "w", encoding="utf-8")
            self.process = subprocess.Popen([
                sys.executable, "-I", str(ENGINE_PATH), "--serve", "--catalog", str(self.catalog),
                "--host", "127.0.0.1", "--port", str(port), "--log-dir", str(self.logs),
                "--token-file", str(self.token), "--bundle-cache", str(self.root / "bundles"),
                *(extra_args or []),
            ], stdout=self.output, stderr=self.output, env=env)
            deadline = time.time() + 30
            while time.time() < deadline:
                if self.process.poll() is not None:
                    break
                try:
                    if request(port, "GET", "/", timeout=1)[0] in (200, 401):
                        return port
                except OSError:
                    pass
                time.sleep(0.05)
            # Slow or early-exited starts (cold imports, or another process took the
            # port between probe and bind) get a fresh port rather than failing the suite.
            if self.process.poll() is None:
                self.process.terminate()
                try:
                    self.process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait(timeout=3)
            self.output.close()
            self.process = None
        logfile = self.logs / "custom-mcps.log"
        self.fail(
            "engine did not bind on "
            f"{attempts} attempts: stdout={(self.root / 'process-output.log').read_text()} "
            f"log={logfile.read_text() if logfile.exists() else '<no gateway log>'}"
        )

    def authenticated_request(self, port, method, path, body=None, timeout=5):
        token = self.token.read_text(encoding="utf-8").strip()
        return request(port, method, path, body, {"Authorization": f"Bearer {token}"}, timeout=timeout)

    def test_authenticated_shutdown_token_and_process_files(self):
        port = self.start()
        token = self.token.read_text(encoding="utf-8").strip()
        self.assertEqual(401, request(port, "GET", "/")[0], "auth is required by default")
        self.assertEqual(401, request(port, "GET", "/", headers={"Authorization": "Bearer wrong"})[0])
        self.assertEqual(200, self.authenticated_request(port, "GET", "/")[0])
        self.assertEqual(0o600, stat.S_IMODE(self.token.stat().st_mode))
        pidfile = self.logs / "custom-mcps.pid"
        record = json.loads(pidfile.read_text(encoding="utf-8"))
        self.assertEqual(self.process.pid, record["pid"])
        self.assertEqual(token, record["token"])
        self.assertIsInstance(record["started"], float)
        self.assertEqual(0o600, stat.S_IMODE(pidfile.stat().st_mode))
        logfile = self.logs / "custom-mcps.log"
        self.assertEqual(0o600, stat.S_IMODE(logfile.stat().st_mode))
        self.assertEqual(401, request(port, "POST", "/__shutdown", {})[0])
        self.assertEqual(401, request(port, "POST", "/__shutdown", {}, {"Authorization": "Bearer wrong"})[0])
        status, _headers, _raw = request(port, "POST", "/__shutdown", {}, {"Authorization": f"Bearer {token}"})
        self.assertEqual(200, status)
        self.process.wait(timeout=8)
        self.assertEqual(0, self.process.returncode)
        self.assertFalse(pidfile.exists())
        self.assertNotIn(token, logfile.read_text(encoding="utf-8"))

    def test_explicit_loopback_opt_out_still_protects_shutdown(self):
        port = self.start(extra_env={"GOJO_MCP_REQUIRE_TOKEN": "false"})
        self.assertEqual(200, request(port, "GET", "/")[0])
        self.assertEqual(404, request(port, "GET", "/manifest.json")[0])
        self.assertEqual(401, request(port, "POST", "/__shutdown", {})[0])
        status, _headers, _raw = self.authenticated_request(port, "POST", "/__shutdown", {})
        self.assertEqual(200, status)
        self.process.wait(timeout=8)
        self.assertEqual(0, self.process.returncode)

    def test_invalid_auth_env_fails_before_token_or_client_writes_but_help_works(self):
        invalid_token = self.root / "invalid" / "token"
        invalid_workspace = self.root / "invalid-workspace"
        invalid_workspace.mkdir()
        env = {"PATH": os.environ.get("PATH", ""), "HOME": str(self.root),
               "GOJO_MCP_REQUIRE_TOKEN": "garbage", "PYTHONDONTWRITEBYTECODE": "1"}
        common = [sys.executable, "-I", str(ENGINE_PATH)]
        help_result = subprocess.run(common + ["--help"], env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(0, help_result.returncode)
        self.assertIn("usage:", help_result.stdout)
        serve = subprocess.run(common + [
            "--serve", "--catalog", str(self.catalog), "--host", "127.0.0.1", "--port", str(self.free_port()),
            "--log-dir", str(self.root / "invalid-logs"), "--token-file", str(invalid_token),
        ], env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(2, serve.returncode)
        self.assertIn("GOJO_MCP_REQUIRE_TOKEN", serve.stderr)
        self.assertIn("0, false or no", serve.stderr)
        self.assertFalse(invalid_token.exists())
        client = subprocess.run(common + [
            "--client-workspace", str(invalid_workspace), "--client-base-url", "http://127.0.0.1:31987",
            "--client-routes", "alpha", "--token-file", str(invalid_token),
        ], env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(2, client.returncode)
        self.assertFalse((invalid_workspace / ".mcp.json").exists())
        self.assertFalse(invalid_token.exists())

    def test_manifest_flag_serves_the_file_and_never_the_catalog(self):
        manifest = self.root / "mcp" / "manifest.json"
        manifest.parent.mkdir()
        manifest.write_text('{"schemaVersion":1,"servers":[{"name":"alpha"}]}\n', encoding="utf-8")
        self.catalog.write_text(json.dumps({"servers": {"alpha": {
            "command": ["server", "--token=argv-secret-marker"], "env": {"LITERAL": "catalog-secret-marker"}}}}),
            encoding="utf-8")
        port = self.start(extra_args=["--manifest", str(manifest)])
        status, headers, raw = self.authenticated_request(port, "GET", "/manifest.json")
        self.assertEqual(200, status)
        self.assertEqual("application/json", headers["content-type"])
        self.assertEqual(manifest.read_bytes(), raw)
        self.assertEqual(200, self.authenticated_request(port, "GET", "/.well-known/gojo-mcp-manifest.json")[0])
        for marker in (b"argv-secret-marker", b"catalog-secret-marker"):
            self.assertNotIn(marker, raw)
        manifest.unlink()
        status, _headers, raw = self.authenticated_request(port, "GET", "/manifest.json")
        self.assertEqual(404, status)
        self.assertIn("gojo mcp manifest", json.loads(raw)["hint"])

    def test_without_the_flag_there_is_no_manifest(self):
        port = self.start()
        self.assertEqual(404, self.authenticated_request(port, "GET", "/manifest.json")[0])

    def test_non_loopback_bind_is_refused_without_explicit_opt_in(self):
        result = subprocess.run([
            sys.executable, "-I", str(ENGINE_PATH), "--serve", "--catalog", str(self.catalog),
            "--host", "0.0.0.0", "--port", "0", "--log-dir", str(self.logs),
            "--token-file", str(self.token),
        ], capture_output=True, text=True, timeout=15,
            env={"PATH": os.environ.get("PATH", ""), "HOME": str(self.root)})
        self.assertEqual(2, result.returncode)
        self.assertIn("refusing to bind a non-loopback host", result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
