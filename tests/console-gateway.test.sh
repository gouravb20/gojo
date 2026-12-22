#!/bin/bash
# gojo console, gateway side: negotiation of / and /mcp, the /mcp catalog and
# its redaction, the deprecated /<name> alias and reserved names, one-time login
# codes, session cookie scope, Origin/Host/CSRF rules, security headers, the
# static asset table, bridge env/argv/limits/timeouts, refresh jobs, and the
# console being off when auth is off, the bind is remote or the bundle is
# tampered. Real engine processes on ephemeral loopback ports with temp HOME,
# token and log dirs; a stub console bundle and a stub bridge (no Node needed).
# See tests/console_engine_test.py.
set -euo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
PY=$(command -v python3) || { echo "python3 missing; skipping"; exit 0; }
export PYTHONDONTWRITEBYTECODE=1
exec "$PY" -I "$SOURCE/tests/console_engine_test.py" "$SOURCE"
