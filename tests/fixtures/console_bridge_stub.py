#!/usr/bin/env python3
"""Stand-in for `node gojo.mjs` behind the gateway console bridge (stdlib only).

The engine runs `[argv..., "console", "api", <op>, "--api", "1", ...]` with the
env object from --console-bridge-json. This stub records every call (argv, env,
cwd, stdin) as one JSON line in bridge-calls.jsonl NEXT TO ITSELF (tests copy it
into a temp dir, so the log never depends on an env variable the engine might
drop), then answers per op. bridge-mode.json beside it overrides an op:
  {"<op>": {"sleep": s, "exit": n, "stdout": "...", "raw": "...", "huge": bytes,
            "grandchild": true}}
"grandchild" starts a long `sleep` whose pid lands in grandchild.pid, so a test
can prove the engine killed the whole process tree on timeout.

Phase M (console env editing): env-store.json beside the stub is a stand-in
credential store ({NAME: value}). `workspace` and `env-set` report per-server
`env` rows from STUB_ENV and, when stdin carried a 64-hex `nonce`,
`env_digests` = HMAC-SHA256(key = the nonce's 32 bytes (C7), stored value).
`env-set` applies {"set": {...}, "clear": [...]} to env-store.json. Mode
"leak": true makes env-set echo every received value on stderr and in its error
message (exit 2, unknown_variable); "leak_ok": true puts them into a row's
used_by instead. For `workspace`: "ascii_key": true keys the digests with the
nonce's hex TEXT (the pre-C7 mistake), "no_digests": true omits them,
"denied_row": true adds a row named LD_PRELOAD (the engine must drop it), and
"echo": "<text>" puts the text into workspace.team (scrub-set tests).
"""
import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
args = sys.argv[1:]
try:
    stdin = sys.stdin.read()
except Exception:  # noqa: BLE001 - stdin closed or not readable
    stdin = None
with open(HERE / "bridge-calls.jsonl", "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": args, "env": dict(os.environ), "cwd": os.getcwd(), "stdin": stdin}) + "\n")


def arg(name, default=None):
    return args[args.index(name) + 1] if name in args and args.index(name) + 1 < len(args) else default


op = None
if "console" in args and "api" in args:
    i = args.index("api")
    op = args[i + 1] if i + 1 < len(args) else None
try:
    mode = json.loads((HERE / "bridge-mode.json").read_text(encoding="utf-8")).get(op or "", {})
except (OSError, ValueError):
    mode = {}
if mode.get("grandchild"):
    # argv names this stub's folder, so a test's cleanup can find it by its temp dir
    child = subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(300)", str(HERE)])
    (HERE / "grandchild.pid").write_text(str(child.pid), encoding="utf-8")
if mode.get("sleep"):
    time.sleep(float(mode["sleep"]))
if "exit" in mode:
    sys.stdout.write(mode.get("stdout", ""))
    sys.stdout.flush()
    sys.exit(int(mode["exit"]))
if mode.get("huge"):
    # About `huge` bytes of ALLOWLISTED overview content (workspace rows with
    # 4000-char strings), so the engine's field filter cannot shrink it away.
    pad = "x" * 4000
    rows = [{"name": f"w{i}", "path": "/" + pad, "team": pad, "profile": pad, "default": False, "valid": True}
            for i in range(max(1, int(mode["huge"]) // 12100))]
    sys.stdout.write(json.dumps({"schema": 1, "workspaces": rows, "profiles": []}) + "\n")
    sys.exit(0)
if mode.get("raw") is not None:
    sys.stdout.write(mode["raw"])
    sys.exit(0)

try:
    body = json.loads(stdin) if stdin and stdin.strip() else {}
except ValueError:
    body = {}
ws = arg("--name", "wsone")
NOW = "2026-12-22T10:00:00Z"
# alpha is one of the engine's own routes; gamma is not (a catalog route this gateway does not serve).
STUB_ENV = {"alpha": [("ALPHA_KEY", True), ("SHARED_TOKEN", False), ("ENVONLY_TOKEN", False), ("SLOW_TOKEN", False)],
            "gamma": [("SHARED_TOKEN", False), ("GAMMA_KEY", True)]}
STORE_FILE = HERE / "env-store.json"


def env_store():
    try:
        doc = json.loads(STORE_FILE.read_text(encoding="utf-8"))
        return doc if isinstance(doc, dict) else {}
    except (OSError, ValueError):
        return {}


SELECTED = {"alpha"}   # the stub workspace selects alpha; gamma's names are read-only there (C8)


def env_rows(store):
    used = {}
    for server, names in STUB_ENV.items():
        for name, _req in names:
            used.setdefault(name, []).append(server)
    def row(n, req):
        settable = any(s in SELECTED for s in used[n])
        return {"name": n, "required": req, "stored": bool(store.get(n)), "used_by": sorted(used[n]),
                "settable": settable, "reason": None if settable else "not_selected"}
    return [{"name": server, "env": [row(n, req) for n, req in names]} for server, names in STUB_ENV.items()]


def env_digests(store):
    nonce = body.get("nonce") if isinstance(body, dict) else None
    if not (isinstance(nonce, str) and re.fullmatch(r"[0-9a-f]{64}", nonce)) or mode.get("no_digests"):
        return None
    key = nonce.encode() if mode.get("ascii_key") else bytes.fromhex(nonce)
    names = {n for rows in STUB_ENV.values() for n, _ in rows}
    return {n: hmac.new(key, store[n].encode("utf-8"), hashlib.sha256).hexdigest()
            for n in sorted(names) if store.get(n)}
DOCTOR = {"ran_at": NOW, "ok": True, "failures": 0, "warnings": 1, "skipped": 0,
          "checks": [{"level": "ok", "text": "stub check passed"}, {"level": "warn", "text": "stub warning"}]}
CLIENTS = {"claude-code": True, "cursor": True, "claude-desktop": True, "codex": True}

def refuse(code, message):
    sys.stdout.write(json.dumps({"error": {"code": code, "message": message}}))
    sys.exit(2)


# Like the real bridge (C26): an unknown workspace or MCP server gets a fixed text, never the name back.
if op != "overview" and ws not in ("wsone", "wstwo"):
    refuse("not_found", "no registered workspace has that name")
if op == "client-set" and isinstance(body, dict) and body.get("server") not in ("alpha", "gamma"):
    refuse("not_found", "this workspace's catalog has no MCP server with that name")

if op == "overview":
    doc = {"schema": 1,
           "workspaces": [{"name": "wsone", "path": "/abs/wsone", "team": "t", "default": True,
                           "serving": True, "profile": "base", "valid": True},
                          {"name": "wstwo", "path": "/abs/wstwo", "team": "t", "default": False,
                           "serving": False, "profile": "base", "valid": True}],
           "profiles": [{"name": "base", "kind": "bundled", "dir": "/abs/profiles/base", "used_by": ["wsone", "wstwo"]}],
           "artifacts": {"enabled_pref": None, "folder": "artifacts"}}
elif op == "workspace":
    doc = {"schema": 1, "workspace": {"name": ws, "path": "/abs/" + ws, "team": "t", "branch": "main", "profile": "base"},
           "setup": {"complete": True}, "lock": {"present": True, "ok": True, "problems": []},
           "repositories": [], "tasks": {"active": 0},
           "mcp": {"servers": [{"name": "alpha", "kind": "command", "needed": True, "configured": True, "missing": [],
                                "unavailable": None, "enabled": dict(CLIENTS), "registered": dict(CLIENTS)}],
                   "unknown": []},
           "doctor": None}
    store = env_store()
    rows = {r["name"]: r["env"] for r in env_rows(store)}
    if isinstance(mode.get("echo"), str):   # bridge output that happens to contain some text (scrub tests)
        doc["workspace"]["team"] = mode["echo"]
    doc["mcp"]["servers"][0]["env"] = rows["alpha"] + ([{"name": "LD_PRELOAD", "required": False, "stored": False,
                                                         "used_by": ["alpha"], "settable": True, "reason": None}]
                                                       if mode.get("denied_row") else [])
    doc["mcp"]["servers"].append({"name": "gamma", "kind": "url", "needed": False, "configured": True, "missing": [],
                                  "unavailable": None, "enabled": {c: False for c in CLIENTS},
                                  "registered": {c: False for c in CLIENTS}, "env": rows["gamma"]})
    digests = env_digests(store)
    if digests is not None:
        doc["env_digests"] = digests
elif op == "env-set":
    body = body if isinstance(body, dict) else {}
    sets = body.get("set") if isinstance(body.get("set"), dict) else {}
    clears = body.get("clear") if isinstance(body.get("clear"), list) else []
    values = [v for v in sets.values() if isinstance(v, str)]
    if mode.get("leak"):
        sys.stderr.write("stub stderr: " + " ".join(values) + "\n")
        sys.stdout.write(json.dumps({"error": {"code": "unknown_variable",
                                               "message": "ALPHA_KEY rejected, value was " + " ".join(values)}}))
        sys.exit(2)
    store = env_store()
    for name, value in sets.items():
        store[name] = value
    for name in clears:
        store.pop(name, None)
    STORE_FILE.write_text(json.dumps(store), encoding="utf-8")
    servers = env_rows(store)
    if mode.get("leak_ok") and values:
        servers[0]["env"][0]["used_by"] = servers[0]["env"][0]["used_by"] + values
    doc = {"schema": 1, "changed": {"set": sorted(sets), "cleared": sorted(clears)}, "mcp": {"servers": servers}}
    digests = env_digests(store)
    if digests is not None:
        doc["env_digests"] = digests
elif op == "doctor":
    doc = {"schema": 1, "doctor": DOCTOR}
elif op == "client-set":
    body = body if isinstance(body, dict) else {}
    enabled = body.get("enabled")
    doc = {"schema": 1, "server": body.get("server"), "client": body.get("client"), "enabled": enabled,
           "registered": enabled, "changed": True, "notes": []}
elif op == "clients-sync":
    doc = {"schema": 1, "ok": True, "lines": ["Cursor: 1/1 routes configured (0 added)"]}
elif op == "refresh":
    # The event stream of src/console/ops.mjs opRefresh.
    print(json.dumps({"event": "start", "steps": ["sync", "clients", "doctor"]}), flush=True)
    for step in ("sync", "clients", "doctor"):
        print(json.dumps({"event": "step", "name": step, "state": "running"}), flush=True)
        print(json.dumps({"event": "line", "step": step, "text": f"{step} output line"}), flush=True)
        print(json.dumps({"event": "step", "name": step, "state": "ok", "exit": 0, "truncated": False}), flush=True)
    print(json.dumps({"event": "doctor", "doctor": DOCTOR}), flush=True)
    print(json.dumps({"event": "done", "ok": True}), flush=True)
    sys.exit(0)
else:
    sys.stdout.write(json.dumps({"error": {"code": "bad_request", "message": f"unknown op {op}"}}))
    sys.exit(2)
sys.stdout.write(json.dumps(doc))
