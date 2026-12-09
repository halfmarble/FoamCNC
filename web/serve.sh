#!/bin/sh
# The app, served from the repo root on this machine only: http://localhost:8765/web/
# Not plain `python3 -m http.server`: it queues 5 connections, and a cold load asks for about 30 files at once, so some
# were reset and the page never started. no-cache: a changed module is never run beside an old cached one.
cd "$(dirname "$0")/.." && exec python3 -I -c '
import http.server as h, sys
class Handler(h.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()
h.ThreadingHTTPServer.request_queue_size = 128
h.test(HandlerClass=Handler, ServerClass=h.ThreadingHTTPServer, bind="127.0.0.1", port=int(sys.argv[1]))
' "${1:-8765}"
