#!/usr/bin/env bash
# 一键本地启动“沟通板语音 · 本人声音拼合表达”修复版。
# 仅需容器预装 Python 3.12（标准库），先重建 dist 再托管。
set -euo pipefail
cd "$(dirname "$0")/.."

PY="${PYTHON_BIN:-}"
if [ -z "$PY" ]; then
  if [ -x /opt/python-3.12/bin/python3 ]; then PY=/opt/python-3.12/bin/python3; else PY=python3; fi
fi

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8080}"

"$PY" build.py >/dev/null
echo "启动沟通板语音： http://${HOST}:${PORT}/"
echo "  搭档（听）屏： http://${HOST}:${PORT}/"
echo "  本人（录）屏： http://${HOST}:${PORT}/?speaker"
echo "  健康检查：    http://${HOST}:${PORT}/healthz"
exec "$PY" lab.py dist --host "$HOST" --port "$PORT" "$@"
