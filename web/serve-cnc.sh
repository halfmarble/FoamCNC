#!/bin/sh
# The app for a real controller, on this machine only: checks the local toggle, starts web/serve.sh, waits until its
# own server answers, then opens the page in Chrome on macOS (Web Serial needs Chrome or Edge). Nothing connects until
# you press "Connect CNC (over USB)" in the header and accept its confirmation; read docs/safety.md first. Ctrl-C stops
# the server.
#   web/serve-cnc.sh          # port 8765
#   web/serve-cnc.sh 9000     # another port
cd "$(dirname "$0")/.." || exit 1
port="${1:-8765}"
url="http://localhost:$port/web/"
for tool in curl lsof; do
  command -v "$tool" >/dev/null 2>&1 || { echo "this script needs $tool; or run web/serve.sh and open $url" >&2; exit 1; }
done
if ! grep -qE '^[[:space:]]*export[[:space:]]+const[[:space:]]+REAL_CNC_TOGGLE[[:space:]]*=[[:space:]]*true([^[:alnum:]_$]|$)' web/local.js 2>/dev/null; then
  echo "web/local.js is missing or does not turn the toggle on, so the page would show no Connect button." >&2
  echo "Read docs/safety.md first; then create it with this one line (it is gitignored) and run this again:" >&2
  echo "  export const REAL_CNC_TOGGLE = true;" >&2
  exit 1
fi
server=
trap '[ -n "$server" ] && kill "$server" 2>/dev/null; exit 130' INT
trap '[ -n "$server" ] && kill "$server" 2>/dev/null; exit 143' TERM HUP
web/serve.sh "$port" &
server=$!                              # serve.sh execs python, so this is the process that listens
# Until serve.sh has stopped an older copy of itself, that copy answers on the port; another program may hold it and
# answer too. Only our own listener counts.
i=0
until [ "$(lsof -tnP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null)" = "$server" ] && curl -fs -m 2 -o /dev/null "$url"; do
  if ! kill -0 "$server" 2>/dev/null || [ "$i" -ge 50 ]; then
    echo "the server did not answer at $url" >&2
    kill "$server" 2>/dev/null
    exit 1
  fi
  sleep 0.2; i=$((i+1))
done
if [ "$(uname)" = Darwin ] && open -a "Google Chrome" "$url" 2>/dev/null; then
  :
else
  echo "open $url in Chrome or Edge"
fi
wait "$server"
