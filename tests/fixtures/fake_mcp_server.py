#!/usr/bin/env python3
"""Minimal stdio MCP server for gateway suites (stdlib only, no network).

initialize answers with serverInfo.name = argv[1] (default "fake-mcp");
tools/list returns two tools; anything else with an id gets {"ok": true}.
"""
import json
import sys

NAME = sys.argv[1] if len(sys.argv) > 1 else "fake-mcp"

for line in sys.stdin:
    try:
        msg = json.loads(line)
    except Exception:
        continue
    if not isinstance(msg, dict) or "id" not in msg:
        continue
    method = msg.get("method")
    if method == "initialize":
        result = {"protocolVersion": "2025-03-26", "capabilities": {"tools": {}},
                  "serverInfo": {"name": NAME, "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "one", "inputSchema": {"type": "object"}},
                            {"name": "two", "inputSchema": {"type": "object"}}]}
    else:
        result = {"ok": True}
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
