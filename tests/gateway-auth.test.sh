#!/bin/bash
# Stage 6 gateway authentication. Every process, token and client config below
# belongs to this temporary fixture; no user's gateway or configuration is used.
set -euo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
python3 -I - "$SOURCE" <<'PY'
import http.client
import json
import os
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import tomllib
from pathlib import Path

source = Path(sys.argv[1])
engine = source / "mcp" / "engine.py"
token_value = "stage6-fake-token-not-a-credential-0123456789abcdef"
init = {
    "jsonrpc": "2.0", "id": 1, "method": "initialize",
    "params": {"protocolVersion": "2025-03-26", "capabilities": {},
               "clientInfo": {"name": "stage6-test", "version": "1"}},
}
fake_server = r'''import json
import sys
for line in sys.stdin:
    try:
        msg = json.loads(line)
    except Exception:
        continue
    if "id" not in msg:
        continue
    if msg.get("method") == "initialize":
        result = {"protocolVersion": "2025-03-26", "capabilities": {},
                  "serverInfo": {"name": "stage6-fake", "version": "1"}}
    else:
        result = {"ok": True}
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
'''

temp = tempfile.TemporaryDirectory(prefix="gojo-gateway-auth-test-")
root = Path(temp.name)
home = root / "home with spaces"
state = root / "state with spaces"
workspace = root / "workspace with spaces"
for directory in (home, state, workspace):
    directory.mkdir()
token_file = root / "private with spaces" / "gateway-token"
token_file.parent.mkdir()
token_file.write_text(token_value + "\n", encoding="utf-8")
os.chmod(token_file, 0o600)
fake = root / "fake_server.py"
fake.write_text(fake_server, encoding="utf-8")
catalog = root / "catalog.json"
catalog.write_text(json.dumps({"servers": {"alpha": {"command": [sys.executable, str(fake)]}}}), encoding="utf-8")
base_env = {
    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
    "HOME": str(home),
    "GOJO_STATE_DIR": str(state),
    "PYTHONDONTWRITEBYTECODE": "1",
    "LANG": "C",
}
node = shutil.which("node", path=base_env["PATH"])
assert node, "the helper test needs node on PATH"
render_helper = subprocess.run([
    node, "--input-type=module", "-e",
    "import { headerHelperCommand } from " + json.dumps((source / "src" / "mcp" / "control.mjs").as_uri())
    + "; process.stdout.write(headerHelperCommand(process.argv[1]));",
    str(token_file),
], env=base_env, cwd=root, capture_output=True, text=True, timeout=15)
assert render_helper.returncode == 0, render_helper.stderr
header_helper = render_helper.stdout
assert header_helper and not header_helper.endswith("\n")
processes = []


def safe_text(value):
    return value.replace(token_value, "<fake-token>")


def free_port():
    while True:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        if port != 3100:
            return port


def request(port, method, path, body=None, auth=None, headers=None, timeout=3):
    request_headers = dict(headers or {})
    if auth is not None:
        request_headers["Authorization"] = auth
    if body is not None:
        body = json.dumps(body).encode("utf-8")
        request_headers.setdefault("Content-Type", "application/json")
        request_headers.setdefault("Accept", "application/json, text/event-stream")
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        connection.request(method, path, body=body, headers=request_headers)
        response = connection.getresponse()
        raw = response.read()
        return response.status, {k.lower(): v for k, v in response.getheaders()}, raw
    finally:
        connection.close()


def bearer():
    return "Bearer " + token_value


def gateway_arguments(port, host):
    return [
        sys.executable, "-I", str(engine), "--serve", "--catalog", str(catalog),
        "--host", host, "--port", str(port), "--log-dir", str(root / "logs"),
        "--token-file", str(token_file), "--bundle-cache", str(root / "bundles"),
    ]


def start_gateway(host="127.0.0.1", extra_env=None, expected=401):
    port = free_port()
    output_path = root / ("gateway-%d.log" % port)
    output = open(output_path, "w", encoding="utf-8")
    process = subprocess.Popen(
        gateway_arguments(port, host), stdout=output, stderr=output,
        env={**base_env, **(extra_env or {})})
    processes.append((process, output))
    deadline = time.time() + 20
    while time.time() < deadline:
        if process.poll() is not None:
            break
        try:
            if request(port, "GET", "/", timeout=1)[0] == expected:
                return process, port
        except OSError:
            pass
        time.sleep(0.05)
    raise AssertionError("fixture gateway did not start: " + safe_text(output_path.read_text(encoding="utf-8")))


def stop_gateway(process, port):
    status, _headers, _raw = request(port, "POST", "/__shutdown", {}, auth=bearer())
    assert status == 200, status
    process.wait(timeout=8)
    assert process.returncode == 0, process.returncode


def run_client_sync(ws, port, expected=0, require=None, extra=()):
    env = dict(base_env)
    if require is not None:
        env["GOJO_MCP_REQUIRE_TOKEN"] = require
    result = subprocess.run([
        sys.executable, "-I", str(engine), "--client-workspace", str(ws),
        "--client-base-url", "http://127.0.0.1:%d" % port,
        "--token-file", str(token_file), *extra, "--client-routes", "alpha",
        "--client-header-helper", header_helper,
    ], env=env, capture_output=True, text=True, timeout=20)
    if result.returncode != expected:
        raise AssertionError("client sync returned %d, expected %d\n%s\n%s" % (
            result.returncode, expected, safe_text(result.stdout), safe_text(result.stderr)))
    return result


try:
    # Secure by default, including the actual MCP initialize handshake. Host and
    # Origin rejection still precede request processing, and shutdown stays auth'd.
    process, port = start_gateway()
    assert request(port, "GET", "/")[0] == 401
    assert request(port, "GET", "/", auth="Bearer wrong")[0] == 401
    assert request(port, "GET", "/", auth=bearer())[0] == 200
    assert request(port, "POST", "/alpha", init)[0] == 401
    status, _headers, raw = request(port, "POST", "/alpha", init, auth=bearer())
    assert status == 200, status
    assert json.loads(raw)["result"]["serverInfo"]["name"] == "stage6-fake"
    # /mcp/<name> is the canonical route; the single-segment /<name> alias still
    # answers, flagged deprecated with a Link to its successor.
    status, canonical_headers, raw = request(port, "POST", "/mcp/alpha", init, auth=bearer())
    assert status == 200, status
    assert json.loads(raw)["result"]["serverInfo"]["name"] == "stage6-fake"
    assert "deprecation" not in canonical_headers, canonical_headers
    assert request(port, "POST", "/mcp/alpha", init)[0] == 401
    alias_headers = _headers
    assert alias_headers.get("deprecation") == "true", alias_headers
    link = alias_headers.get("link", "")
    assert "/mcp/alpha>" in link and 'rel="successor-version"' in link, link
    assert request(port, "POST", "/mcp/alpha", init, auth=bearer(),
                   headers={"Origin": "http://127.0.0.1:%d" % port})[0] == 403, "an MCP route accepted an Origin"
    assert request(port, "GET", "/", auth=bearer(), headers={"Host": "attacker.example"})[0] == 403
    assert request(port, "GET", "/", auth=bearer(), headers={"Origin": "https://attacker.example"})[0] == 403
    assert request(port, "POST", "/__shutdown", {})[0] == 401
    assert request(port, "POST", "/__shutdown", {}, auth="Bearer wrong")[0] == 401
    assert process.poll() is None
    run_client_sync(workspace, port)
    assert process.poll() is None, "client sync restarted or stopped the running fixture gateway"
    stop_gateway(process, port)
    print("ok 1 - default auth protects initialize; Host/Origin/shutdown regressions and client-sync process stability")

    # Explicit loopback opt-out is supported, but never disables shutdown auth.
    optout_process, optout_port = start_gateway(extra_env={"GOJO_MCP_REQUIRE_TOKEN": "0"}, expected=200)
    assert request(optout_port, "GET", "/")[0] == 200
    status, _headers, raw = request(optout_port, "POST", "/alpha", init)
    assert status == 200 and json.loads(raw)["result"]["serverInfo"]["name"] == "stage6-fake"
    assert request(optout_port, "POST", "/__shutdown", {})[0] == 401
    stop_gateway(optout_process, optout_port)
    print("ok 2 - GOJO_MCP_REQUIRE_TOKEN=0 opts out only for loopback routes")

    # Unknown boolean text is a startup error, not a silent choice between on/off.
    invalid_port = free_port()
    invalid = subprocess.run(
        gateway_arguments(invalid_port, "127.0.0.1"),
        env={**base_env, "GOJO_MCP_REQUIRE_TOKEN": "not-a-boolean"},
        capture_output=True, text=True, timeout=15)
    assert invalid.returncode == 2, invalid.returncode
    assert "GOJO_MCP_REQUIRE_TOKEN" in invalid.stderr
    assert token_value not in invalid.stdout + invalid.stderr
    with socket.socket() as sock:
        sock.settimeout(0.2)
        assert sock.connect_ex(("127.0.0.1", invalid_port)) != 0, "invalid env started a listener"
    print("ok 3 - invalid GOJO_MCP_REQUIRE_TOKEN fails before binding")

    # A non-loopback bind is impossible without the explicit remote opt-in, and
    # even an explicit local auth opt-out cannot weaken that remote requirement.
    remote_process, remote_port = start_gateway(
        host="0.0.0.0",
        extra_env={"GOJO_MCP_ALLOW_REMOTE": "1", "GOJO_MCP_REQUIRE_TOKEN": "0"})
    assert request(remote_port, "GET", "/")[0] == 401
    assert request(remote_port, "POST", "/alpha", init)[0] == 401
    assert request(remote_port, "GET", "/", auth=bearer())[0] == 200
    stop_gateway(remote_process, remote_port)
    print("ok 4 - non-loopback force-on overrides GOJO_MCP_REQUIRE_TOKEN=0")

    # The generated Claude Code helper carries an absolute token-file argument,
    # works without helper/token environment variables, and emits flat JSON.
    code_path = workspace / ".mcp.json"
    code_text = code_path.read_text(encoding="utf-8")
    code = json.loads(code_text)
    entry = code["mcpServers"]["alpha"]
    helper = entry.get("headersHelper")
    assert isinstance(helper, (str, list)), "Claude Code entry has no headersHelper command"
    helper_command = shlex.split(helper) if isinstance(helper, str) else list(helper)
    assert str(token_file) in helper_command, "headersHelper lacks the absolute token-file path"
    assert token_file.is_absolute()
    assert token_value not in code_text, "literal bearer written to Claude Code config"
    assert "Authorization" not in entry.get("headers", {})
    helper_env = dict(base_env)
    for name in ("GOJO_MCP_GATEWAY_TOKEN", "GOJO_MCP_TOKEN_FILE", "GOJO_MCP_REQUIRE_TOKEN"):
        helper_env.pop(name, None)
    def run_helper():
        return subprocess.run(helper_command, env=helper_env, cwd=root,
                              capture_output=True, text=True, timeout=10)

    helped = run_helper()
    assert helped.returncode == 0, safe_text(helped.stderr)
    assert helped.stdout.count("\n") == 1 and helped.stdout.endswith("\n")
    helper_headers = json.loads(helped.stdout)
    assert helper_headers == {"Authorization": bearer()}
    assert all(isinstance(key, str) and isinstance(value, str) for key, value in helper_headers.items())

    # Missing, empty, non-private and symlinked credentials fail closed without
    # emitting even a partial header. The fake token is restored for later syncs.
    original_token = token_file.read_bytes()
    hidden_token = token_file.parent / "gateway-token.unavailable"
    token_file.rename(hidden_token)
    try:
        missing = run_helper()
        assert missing.returncode != 0 and not missing.stdout
    finally:
        hidden_token.rename(token_file)
    for bad_content in (b"", b"   \n"):
        token_file.write_bytes(bad_content)
        os.chmod(token_file, 0o600)
        rejected = run_helper()
        assert rejected.returncode != 0 and not rejected.stdout
    token_file.write_bytes(original_token)
    os.chmod(token_file, 0o644)
    try:
        rejected = run_helper()
        assert rejected.returncode != 0 and not rejected.stdout
    finally:
        os.chmod(token_file, 0o600)
    token_file.rename(hidden_token)
    try:
        token_file.symlink_to(hidden_token)
        rejected = run_helper()
        assert rejected.returncode != 0 and not rejected.stdout
    finally:
        token_file.unlink()
        hidden_token.rename(token_file)

    # Parser/arity mistakes fail without stdout; the helper needs no workspace.
    invalid_commands = [
        [node, str(source / "gojo.mjs"), "mcp", "token", "--token-file", str(token_file)],
        [node, str(source / "gojo.mjs"), "mcp", "token", "--header-json", "--token-file", "relative-token"],
        [node, str(source / "gojo.mjs"), "status", "--header-json"],
    ]
    for command in invalid_commands:
        rejected = subprocess.run(command, env=helper_env, cwd=root, capture_output=True, text=True, timeout=10)
        assert rejected.returncode != 0 and not rejected.stdout
    print("ok 5 - Claude headersHelper renders absolute quoted paths, exact flat JSON, and fail-closed errors")

    # Homebrew stable-path helper: a versioned Cellar gojo.mjs with an
    # unversioned bin/gojo symlink on PATH. The helper Claude Code gets must
    # name the stable symlink, so a retargeted symlink (a brew upgrade that
    # removes the old Cellar) still runs and emits the exact flat header JSON.
    brew = root / "homebrew"
    brew_bin = brew / "bin"
    brew_bin.mkdir(parents=True)

    def install_cellar(version):
        dest = brew / "Cellar" / "gojo" / version
        dest.mkdir(parents=True)
        for name in ("gojo.mjs", "package.json", "domain.example.json",
                     "domain.schema.json", "domain.lock.schema.json", ".env.example"):
            shutil.copy2(source / name, dest / name)
        for name in ("profiles", "mcp", "skills", "src"):
            shutil.copytree(source / name, dest / name)
        os.chmod(dest / "gojo.mjs", 0o755)
        return dest

    cellar_v1 = install_cellar("1.0.0")
    brew_gojo = brew_bin / "gojo"
    brew_gojo.symlink_to(os.path.relpath(cellar_v1 / "gojo.mjs", brew_bin))
    brew_env = {**base_env, "PATH": str(brew_bin) + os.pathsep + base_env["PATH"]}

    def render_helper_from(cellar):
        return subprocess.run([
            node, "--input-type=module", "-e",
            "import { headerHelperCommand } from " + json.dumps((cellar / "src" / "mcp" / "control.mjs").as_uri())
            + "; process.stdout.write(headerHelperCommand(process.argv[1]));",
            str(token_file),
        ], env=brew_env, cwd=root, capture_output=True, text=True, timeout=15)

    rendered = render_helper_from(cellar_v1)
    assert rendered.returncode == 0, safe_text(rendered.stderr)
    brew_helper = rendered.stdout
    brew_command = shlex.split(brew_helper)
    assert str(brew_gojo) in brew_command, brew_helper
    assert str(cellar_v1) not in brew_helper, brew_helper
    assert "Cellar/gojo/1.0.0" not in brew_helper, brew_helper
    assert token_value not in brew_helper and str(token_file) in brew_command

    # Claude Code runs headersHelper with GOJO_* scrubbed and from any cwd.
    scrubbed_env = {key: value for key, value in brew_env.items() if not key.startswith("GOJO_")}
    assert not any(key.startswith("GOJO_") for key in scrubbed_env)

    def run_brew_helper():
        return subprocess.run(brew_command, env=scrubbed_env, cwd=root,
                              capture_output=True, text=True, timeout=15)

    before_upgrade = run_brew_helper()
    assert before_upgrade.returncode == 0, safe_text(before_upgrade.stderr)
    assert before_upgrade.stdout == '{"Authorization":"Bearer %s"}\n' % token_value
    assert json.loads(before_upgrade.stdout) == {"Authorization": bearer()}

    # Retarget the unversioned symlink to the next Cellar version and delete the
    # old one, as a Homebrew upgrade does.
    cellar_v2 = install_cellar("2.0.0")
    next_link = brew_bin / "gojo.next"
    next_link.symlink_to(os.path.relpath(cellar_v2 / "gojo.mjs", brew_bin))
    os.replace(next_link, brew_gojo)
    shutil.rmtree(cellar_v1)
    assert not (cellar_v1 / "gojo.mjs").exists()
    after_upgrade = run_brew_helper()
    assert after_upgrade.returncode == 0, safe_text(after_upgrade.stderr)
    assert after_upgrade.stdout == before_upgrade.stdout
    re_render = render_helper_from(cellar_v2)
    assert re_render.returncode == 0, safe_text(re_render.stderr)
    assert shlex.split(re_render.stdout) == brew_command, re_render.stdout + " vs " + brew_helper
    assert str(cellar_v2) not in re_render.stdout
    print("ok 5b - Homebrew Cellar helper uses the stable bin/gojo symlink and survives Cellar retargeting")

    # Legacy gojo-owned Claude entries gain the helper; foreign entries and all
    # their original bytes survive a conflicting sync. Idempotence is byte-exact.
    base_url = "http://127.0.0.1:%d" % port
    legacy = {
        "preserved": {"anything": True},
        "mcpServers": {
            "alpha": {"type": "http", "url": base_url + "/alpha"},
            "manual": {"type": "http", "url": "https://example.invalid/manual"},
        },
    }
    code_path.write_text(json.dumps(legacy, indent=4) + "\n", encoding="utf-8")
    legacy_result = run_client_sync(workspace, port)
    assert "kept conflicting entries" not in legacy_result.stdout, safe_text(legacy_result.stdout)
    upgraded = json.loads(code_path.read_text(encoding="utf-8"))
    # Upgrade trap: the old /<name> entry is gojo's and moves to /mcp/<name>.
    assert upgraded["mcpServers"]["alpha"]["url"] == base_url + "/mcp/alpha", upgraded["mcpServers"]["alpha"]
    assert upgraded["preserved"] == legacy["preserved"]
    assert upgraded["mcpServers"]["manual"] == legacy["mcpServers"]["manual"]
    assert upgraded["mcpServers"]["alpha"].get("headersHelper")
    assert token_value not in code_path.read_text(encoding="utf-8")
    once = code_path.read_bytes()
    run_client_sync(workspace, port)
    assert code_path.read_bytes() == once

    literal_owned = {
        "mcpServers": {
            "alpha": {"type": "http", "url": base_url + "/alpha",
                      "headers": {"Authorization": "Bearer stage6-old-fake-token"}},
            "manual": legacy["mcpServers"]["manual"],
        },
    }
    code_path.write_text(json.dumps(literal_owned, indent=2) + "\n", encoding="utf-8")
    literal_result = run_client_sync(workspace, port)
    assert "Claude Code: kept conflicting entries" not in literal_result.stdout
    literal_upgraded = json.loads(code_path.read_text(encoding="utf-8"))
    assert literal_upgraded["mcpServers"]["alpha"]["url"] == base_url + "/mcp/alpha"
    assert literal_upgraded["mcpServers"]["alpha"].get("headersHelper")
    assert "headers" not in literal_upgraded["mcpServers"]["alpha"]
    assert literal_upgraded["mcpServers"]["manual"] == legacy["mcpServers"]["manual"]
    assert "stage6-old-fake-token" not in code_path.read_text(encoding="utf-8")

    cursor_path = home / ".cursor" / "mcp.json"
    if sys.platform == "darwin":
        desktop_path = home / "Library" / "Application Support" / "Claude" / "claude_desktop_config.json"
    else:
        desktop_path = home / ".config" / "Claude" / "claude_desktop_config.json"
    cursor_legacy = {
        "preserved": True,
        "mcpServers": {
            "alpha": {"url": base_url + "/mcp/alpha"},
            "manual": {"url": "https://example.invalid/manual"},
        },
    }
    cursor_path.write_text(json.dumps(cursor_legacy, indent=4) + "\n", encoding="utf-8")
    desktop_legacy = {
        "preserved": True,
        "mcpServers": {
            "alpha": {"command": "npx", "args": ["-y", "mcp-remote@0.17.4", base_url + "/mcp/alpha"]},
            "manual": {"command": "manual-server"},
        },
    }
    desktop_path.write_text(json.dumps(desktop_legacy, indent=4) + "\n", encoding="utf-8")
    upgraded_result = run_client_sync(workspace, port)
    assert "Cursor: kept conflicting entries" not in upgraded_result.stdout
    assert "Claude Desktop: kept conflicting entries" not in upgraded_result.stdout
    cursor_upgraded = json.loads(cursor_path.read_text(encoding="utf-8"))
    assert cursor_upgraded["preserved"] is True
    assert cursor_upgraded["mcpServers"]["manual"] == cursor_legacy["mcpServers"]["manual"]
    assert cursor_upgraded["mcpServers"]["alpha"]["headers"]["Authorization"] == bearer()
    desktop_upgraded = json.loads(desktop_path.read_text(encoding="utf-8"))
    assert desktop_upgraded["preserved"] is True
    assert desktop_upgraded["mcpServers"]["manual"] == desktop_legacy["mcpServers"]["manual"]
    desktop_args = desktop_upgraded["mcpServers"]["alpha"]["args"]
    assert desktop_args[-1] == base_url + "/mcp/alpha"
    assert "mcp-remote@0.17.4" in desktop_args
    assert any(bearer() in argument for argument in desktop_args)

    # Generated auth is removable and restorable only on gojo-owned entries.
    # A subsequent no-op preserves both bytes and mtimes.
    codex_path = home / ".codex" / "config.toml"
    off_result = run_client_sync(workspace, port, require="0")
    assert "kept conflicting entries" not in off_result.stdout
    off_code = json.loads(code_path.read_text(encoding="utf-8"))
    assert off_code["mcpServers"]["alpha"] == {"type": "http", "url": base_url + "/mcp/alpha"}
    off_cursor = json.loads(cursor_path.read_text(encoding="utf-8"))
    assert "headers" not in off_cursor["mcpServers"]["alpha"]
    off_desktop = json.loads(desktop_path.read_text(encoding="utf-8"))
    off_args = off_desktop["mcpServers"]["alpha"]["args"]
    assert bearer() not in off_args and not any("Authorization" in argument for argument in off_args)
    off_codex = tomllib.loads(codex_path.read_text(encoding="utf-8"))
    assert "bearer_token_env_var" not in off_codex["mcp_servers"]["alpha"]
    assert token_value not in code_path.read_text(encoding="utf-8")

    on_result = run_client_sync(workspace, port, require="1")
    assert "kept conflicting entries" not in on_result.stdout
    on_code = json.loads(code_path.read_text(encoding="utf-8"))
    assert on_code["mcpServers"]["alpha"].get("headersHelper")
    assert "headers" not in on_code["mcpServers"]["alpha"]
    assert json.loads(cursor_path.read_text(encoding="utf-8"))["mcpServers"]["alpha"]["headers"]["Authorization"] == bearer()
    on_codex = tomllib.loads(codex_path.read_text(encoding="utf-8"))
    assert on_codex["mcp_servers"]["alpha"]["bearer_token_env_var"] == "GOJO_MCP_GATEWAY_TOKEN"
    client_paths = (code_path, cursor_path, desktop_path, codex_path)
    for config_path in client_paths:
        os.utime(config_path, (1600000000, 1600000000))
    no_op_before = {config_path: (config_path.read_bytes(), config_path.stat().st_mtime_ns)
                    for config_path in client_paths}
    run_client_sync(workspace, port)
    for config_path in client_paths:
        assert (config_path.read_bytes(), config_path.stat().st_mtime_ns) == no_op_before[config_path]

    foreign_code = b'{\n  "mcpServers": {\n    "alpha": {"type":"http","url":"https://example.invalid/foreign"}\n  }\n}\n'
    foreign_cursor = b'{\n  "mcpServers": {\n    "alpha": {"url":"https://example.invalid/foreign"}\n  }\n}\n'
    foreign_desktop = b'{\n  "mcpServers": {\n    "alpha": {"command":"npx","args":["-y","mcp-remote@0.17.4","https://example.invalid/foreign"]}\n  }\n}\n'
    for config_path, content in ((code_path, foreign_code), (cursor_path, foreign_cursor),
                                 (desktop_path, foreign_desktop)):
        config_path.write_bytes(content)
    backup_paths = tuple(Path(str(config_path) + ".bak") for config_path in (code_path, cursor_path, desktop_path))
    backups_before = {backup: (backup.read_bytes() if backup.exists() else None) for backup in backup_paths}
    conflict_result = run_client_sync(workspace, port, expected=1)
    assert "Claude Code: kept conflicting entries: alpha" in conflict_result.stdout
    assert "Cursor: kept conflicting entries: alpha" in conflict_result.stdout
    assert "Claude Desktop: kept conflicting entries: alpha" in conflict_result.stdout
    assert code_path.read_bytes() == foreign_code
    assert cursor_path.read_bytes() == foreign_cursor
    assert desktop_path.read_bytes() == foreign_desktop
    assert backups_before == {backup: (backup.read_bytes() if backup.exists() else None) for backup in backup_paths}
    # Same-URL entries with custom fields or a stdio transport are not gojo-owned.
    for foreign_entry in (
        {"type": "http", "url": base_url + "/alpha", "custom": True},
        {"type": "http", "url": base_url + "/mcp/alpha", "custom": True},
        {"type": "stdio", "command": "manual-server", "args": []},
    ):
        code_path.write_text(json.dumps({"mcpServers": {"alpha": foreign_entry}}, indent=2) + "\n", encoding="utf-8")
        before = code_path.read_bytes()
        result = run_client_sync(workspace, port, expected=1)
        assert "Claude Code: kept conflicting entries: alpha" in result.stdout
        assert code_path.read_bytes() == before
    print("ok 6 - owned clients migrate on/off/on idempotently; every foreign conflict is byte-preserved")

    # Escape hatch: --client-code-urls legacy writes the single-segment URL for
    # Claude Code only; the other clients stay on /mcp/<name>. Switching back and
    # forth rewrites the owned entry and is never a conflict.
    code_path.write_text(json.dumps({"mcpServers": {"alpha": {"type": "http", "url": base_url + "/mcp/alpha"}}}) + "\n",
                         encoding="utf-8")
    cursor_path.write_text('{"mcpServers":{}}\n', encoding="utf-8")
    desktop_path.write_text('{"mcpServers":{}}\n', encoding="utf-8")
    legacy_style = run_client_sync(workspace, port, extra=("--client-code-urls", "legacy"))
    assert "kept conflicting entries" not in legacy_style.stdout, safe_text(legacy_style.stdout)
    assert json.loads(code_path.read_text(encoding="utf-8"))["mcpServers"]["alpha"]["url"] == base_url + "/alpha"
    assert json.loads(cursor_path.read_text(encoding="utf-8"))["mcpServers"]["alpha"]["url"] == base_url + "/mcp/alpha"
    assert json.loads(desktop_path.read_text(encoding="utf-8"))["mcpServers"]["alpha"]["args"][-1] == base_url + "/mcp/alpha"
    back = run_client_sync(workspace, port, extra=("--client-code-urls", "mcp"))
    assert "kept conflicting entries" not in back.stdout, safe_text(back.stdout)
    assert json.loads(code_path.read_text(encoding="utf-8"))["mcpServers"]["alpha"]["url"] == base_url + "/mcp/alpha"
    bad_style = subprocess.run([
        sys.executable, "-I", str(engine), "--client-workspace", str(workspace),
        "--client-base-url", base_url, "--token-file", str(token_file),
        "--client-code-urls", "auto", "--client-routes", "alpha",
    ], env=dict(base_env), capture_output=True, text=True, timeout=20)
    assert bad_style.returncode != 0, "an unknown --client-code-urls value was accepted"
    assert json.loads(code_path.read_text(encoding="utf-8"))["mcpServers"]["alpha"]["url"] == base_url + "/mcp/alpha"
    # ok 7 relies on the JSON clients still holding the foreign conflicts from ok 6.
    for config_path, content in ((code_path, foreign_code), (cursor_path, foreign_cursor),
                                 (desktop_path, foreign_desktop)):
        config_path.write_bytes(content)
    print("ok 6b - --client-code-urls legacy|mcp switches only Claude Code between /<name> and /mcp/<name>, never a conflict")

    # Codex stores only an environment variable name. Legacy gojo routes migrate;
    # custom bearer names and foreign URLs remain byte-identical conflicts.
    codex = tomllib.loads(codex_path.read_text(encoding="utf-8"))
    assert codex["mcp_servers"]["alpha"]["bearer_token_env_var"] == "GOJO_MCP_GATEWAY_TOKEN"
    assert token_value not in codex_path.read_text(encoding="utf-8")
    legacy_codex = (
        "# keep this Codex comment\nmodel = \"example-model\"\n\n"
        "[mcp_servers.alpha]\nurl = %s\nstartup_timeout_sec = 30\n" % json.dumps(base_url + "/mcp/alpha")
    )
    codex_path.write_text(legacy_codex, encoding="utf-8")
    migrated_result = run_client_sync(workspace, port, expected=1)  # The JSON clients' foreign conflicts remain intentional.
    assert "Codex: kept conflicting entries" not in migrated_result.stdout
    migrated_text = codex_path.read_text(encoding="utf-8")
    migrated = tomllib.loads(migrated_text)
    assert migrated["model"] == "example-model"
    assert migrated["mcp_servers"]["alpha"]["startup_timeout_sec"] == 30
    assert migrated["mcp_servers"]["alpha"]["bearer_token_env_var"] == "GOJO_MCP_GATEWAY_TOKEN"
    assert "# keep this Codex comment" in migrated_text
    assert token_value not in migrated_text
    custom_codex = (
        "# custom bearer name is intentional\n[mcp_servers.alpha]\n"
        "url = %s\nbearer_token_env_var = \"CUSTOM_FAKE_GATEWAY_TOKEN\"\n" % json.dumps(base_url + "/mcp/alpha")
    )
    codex_path.write_text(custom_codex, encoding="utf-8")
    custom_result = run_client_sync(workspace, port, expected=1)
    assert "Codex: kept conflicting entries: alpha" in custom_result.stdout
    assert codex_path.read_text(encoding="utf-8") == custom_codex
    foreign_codex = custom_codex.replace(base_url + "/mcp/alpha", "https://example.invalid/foreign")
    codex_path.write_text(foreign_codex, encoding="utf-8")
    foreign_result = run_client_sync(workspace, port, expected=1)
    assert "Codex: kept conflicting entries: alpha" in foreign_result.stdout
    assert codex_path.read_bytes() == foreign_codex.encode("utf-8")
    print("ok 7 - Codex migrates owned routes and byte-preserves custom-env and foreign conflicts")

    # Client registration itself neither needs nor launches a listener.
    with socket.socket() as sock:
        sock.settimeout(0.2)
        assert sock.connect_ex(("127.0.0.1", port)) != 0
    run_client_sync(workspace, port, expected=1)
    with socket.socket() as sock:
        sock.settimeout(0.2)
        assert sock.connect_ex(("127.0.0.1", port)) != 0
    assert not (state / "mcp" / "logs" / "custom-mcps.pid").exists()
    print("ok 8 - client sync does not start or restart a gateway")
    print("PASS: Stage 6 gateway authentication tests")
finally:
    for process, output in reversed(processes):
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=3)
        output.close()
    temp.cleanup()
PY
