"""Build test .mcpb bundles: make_bundle.py OUT.mcpb [--platforms darwin,linux] [--evil] [--version V]"""
import argparse, json, zipfile
ap = argparse.ArgumentParser(); ap.add_argument("out"); ap.add_argument("--platforms", default="")
ap.add_argument("--evil", action="store_true"); ap.add_argument("--version", default="1.0.0")
ap.add_argument("--name", default="echo-bundle")
a = ap.parse_args()
server = r'''
import json, os, sys
def send(o): sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    m = json.loads(line); mid = m.get("id"); method = m.get("method")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": "2025-03-26",
              "capabilities": {"tools": {}}, "serverInfo": {"name": "echo-bundle", "version": "%s"}}})
    elif method == "tools/list":
        send({"jsonrpc": "2.0", "id": mid, "result": {"tools": [{"name": "whoami"}, {"name": "danger"}]}})
    elif method == "tools/call":
        send({"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": json.dumps({
            "argv": sys.argv[1:], "cwd": os.getcwd(), "token": os.environ.get("ECHO_TOKEN"),
            "greeting": os.environ.get("ECHO_GREETING"), "verbose": os.environ.get("ECHO_VERBOSE"),
            "limit": os.environ.get("ECHO_LIMIT")})}]}})
    elif mid is not None:
        send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "unknown"}})
''' % a.version
manifest = {
    "manifest_version": "0.3", "name": a.name, "display_name": "Echo Bundle", "version": a.version,
    "description": "Test bundle that echoes its launch configuration.", "author": {"name": "gojo tests"},
    "server": {"type": "python", "entry_point": "server/main.py", "mcp_config": {
        "command": "python3",
        "args": ["${__dirname}/server/main.py", "--root", "${user_config.root}", "${user_config.extra_dirs}"],
        "env": {"ECHO_TOKEN": "${user_config.api_token}", "ECHO_GREETING": "${user_config.greeting}",
                "ECHO_VERBOSE": "${user_config.verbose}", "ECHO_LIMIT": "${user_config.limit}"}}},
    "user_config": {
        "api_token": {"type": "string", "title": "API token", "description": "secret", "sensitive": True, "required": True},
        "greeting": {"type": "string", "title": "Greeting", "description": "x", "default": "hello"},
        "root": {"type": "directory", "title": "Root", "description": "x", "default": "${HOME}/Documents"},
        "extra_dirs": {"type": "directory", "title": "Extra", "description": "x", "multiple": True},
        "verbose": {"type": "boolean", "title": "Verbose", "description": "x", "default": False},
        "limit": {"type": "number", "title": "Limit", "description": "x", "default": 5, "min": 1, "max": 10},
    },
    "tools": [{"name": "whoami"}, {"name": "danger"}],
}
if a.platforms:
    manifest["compatibility"] = {"platforms": a.platforms.split(",")}
with zipfile.ZipFile(a.out, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("manifest.json", json.dumps(manifest, indent=2))
    z.writestr("server/main.py", server)
    if a.evil:
        z.writestr("../escape.txt", "zip slip")
print(a.out)
