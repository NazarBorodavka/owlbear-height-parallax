#!/usr/bin/env python3
"""Serve the extension for local testing in Owlbear Rodeo.

Owlbear accepts a development extension over plain http as long as it is
on localhost: browsers treat http://localhost as a trustworthy origin, so
it is exempt from the mixed-content blocking that would otherwise stop an
https page from loading it. No tunnel and no certificates are needed.

Three things a plain `python3 -m http.server` gets wrong here, each of
which fails in a way that is hard to read:

  1. No CORS headers. Owlbear fetches manifest.json from its own origin,
     which is a cross-origin request; without Access-Control-Allow-Origin
     it fails and the extension simply never appears, with the real cause
     visible only in the browser console.
  2. Caching. The panel is iterated on constantly during testing and a
     cached main.js means staring at a bug that is already fixed.
  3. It serves the repository root, but the manifest refers to /icon.svg
     and /index.html -- absolute paths that only resolve if the extension
     directory IS the web root.

Run it from anywhere:  python3 tools/serve.py [port]
"""
import functools
import http.server
import mimetypes
import os
import socketserver
import sys

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir, "extension")
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 5174

# Belt and braces: a browser refuses to execute an ES module served with
# the wrong Content-Type, and the mapping for .mjs is not present on every
# Python build.
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("text/javascript", ".js")


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Cache-Control", "no-store, max-age=0")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.end_headers()

    def log_message(self, fmt, *args):
        # One line per request, without the date noise, so a 404 on a file
        # the manifest refers to is obvious.
        sys.stderr.write("  %s\n" % (fmt % args))


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    os.chdir(os.path.normpath(ROOT))
    handler = functools.partial(Handler, directory=os.getcwd())
    with Server(("127.0.0.1", PORT), handler) as httpd:
        print(f"""
Height Layers - local extension server
  serving {os.getcwd()}

  In Owlbear Rodeo: the plug icon -> Add Custom Extension -> paste

      http://localhost:{PORT}/manifest.json

  Leave this running while you test. Ctrl-C to stop.
""")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nstopped.")
