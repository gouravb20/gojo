#!/bin/bash
set -euo pipefail
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
exec python3 -I "$SOURCE/tests/engine_test.py"
