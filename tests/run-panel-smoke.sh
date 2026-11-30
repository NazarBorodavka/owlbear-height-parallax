#!/usr/bin/env bash
# Serves the project over http (ES modules will not load from file://),
# loads the panel smoke test in headless Chrome and prints its results.
set -u
cd "$(dirname "$0")/.."
PORT=${PORT:-8731}
python3 -m http.server "$PORT" --bind 127.0.0.1 >/dev/null 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null' EXIT
for _ in $(seq 1 50); do
  curl -sf "http://127.0.0.1:$PORT/" >/dev/null && break
  sleep 0.1
done
BROWSER=${BROWSER:-chromium}
"$BROWSER" --headless=new --no-sandbox --disable-dev-shm-usage \
  --virtual-time-budget=15000 --dump-dom \
  "http://127.0.0.1:$PORT/tests/panel-smoke/index.html" 2>/dev/null |
python3 -c '
import sys, re, html
s = sys.stdin.read()
m = re.search(r"<pre id=\"results\">([\s\S]*?)</pre>", s)
print(html.unescape(re.sub("<[^>]+>", "", m.group(1))) if m else "NO RESULTS IN DOM")
sys.exit(0 if (m and "FAILURE" not in m.group(1)) else 1)
'
