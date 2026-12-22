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
"""
import json
import os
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
DOCTOR = {"ran_at": NOW, "ok": True, "failures": 0, "warnings": 1, "skipped": 0,
          "checks": [{"level": "ok", "text": "stub check passed"}, {"level": "warn", "text": "stub warning"}]}
CLIENTS = {"claude-code": True, "cursor": True, "claude-desktop": True, "codex": True}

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
