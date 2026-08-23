#!/usr/bin/env bash
# 启动本地 mock API、测试页面服务器和加载扩展的 headless Chrome。
# 适用于 Chrome for Testing；普通桌面 Chrome 请直接 chrome://extensions 加载项目根目录。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHROME_BIN="${CHROME_BIN:-google-chrome}"
PROFILE="$(mktemp -d)"

node "$ROOT/tests/mock-openai-server.js" 11434 > /tmp/ai-translator-mock.log 2>&1 &
MOCK_PID=$!
node "$ROOT/tests/serve-fixtures.js" 7777 > /tmp/ai-translator-fixtures.log 2>&1 &
FIX_PID=$!
trap 'kill $MOCK_PID $FIX_PID 2>/dev/null || true' EXIT

"$CHROME_BIN" \
  --headless=new \
  --no-sandbox \
  --disable-gpu \
  --disable-crashpad-for-testing \
  --disable-dev-shm-usage \
  --user-data-dir="$PROFILE" \
  --remote-debugging-port=9222 \
  --load-extension="$ROOT" \
  --no-first-run \
  --no-default-browser-check \
  about:blank
