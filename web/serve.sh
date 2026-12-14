#!/bin/sh
# The app, served from the repo root on this machine only: http://localhost:8765/web/
# Not plain `python3 -m http.server`: it queues 5 connections, and a cold load asks for about 30 files at once, so some
# were reset and the page never started. no-cache: a changed module is never run beside an old cached one.
cd "$(dirname "$0")/.." || exit 1
port="${1:-8765}"
# An old run of this script still holding the port is stopped first. Any other program on the port is left alone: the script stops.
for pid in $(lsof -tnP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null); do
  cmd=$(ps -o command= -p "$pid")
  case "$cmd" in
    *ThreadingHTTPServer*) echo "stopping old server on port $port (pid $pid)"; kill "$pid" ;;
    *) echo "port $port is held by another program (pid $pid): $cmd" >&2; exit 1 ;;
  esac
done
i=0
while lsof -tnP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i+1)); done
exec python3 -I -c '
import http.server as h, sys
class Handler(h.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()
h.ThreadingHTTPServer.request_queue_size = 128
class Server(h.ThreadingHTTPServer):
    def server_activate(self):
        super().server_activate()          # runs only after the bind succeeded
        print(f"FoamCNC is up: http://localhost:{self.server_address[1]}/web/", flush=True)
h.test(HandlerClass=Handler, ServerClass=Server, bind="127.0.0.1", port=int(sys.argv[1]))
' "$port"
