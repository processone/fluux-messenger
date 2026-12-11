"""Loopback transport between the iOS Simulator demo and its XCTest runner."""
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import sys

output = Path(sys.argv[1])
sample = command = None
sample_seq = state_after = 0


class Relay(BaseHTTPRequestHandler):
    def respond(self, obj, status=200):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.respond(None)

    def do_POST(self):
        global sample, command, sample_seq
        if self.path != '/sidebar/sample':
            return self.respond(None, 404)
        size = int(self.headers.get('Content-Length', 0))
        if not 0 < size < 128000:
            return self.respond(None, 413)
        sample = json.loads(self.rfile.read(size))
        sample_seq += 1
        self.respond(command)
        command = None

    def do_GET(self):
        global sample, command, state_after
        route, _, arg = self.path.removeprefix('/sidebar/').partition('/')
        if route == 'health':
            return self.respond(True)
        if route == 'reset':
            sample, command, state_after = None, None, 0
            return self.respond(True)
        if not sample:
            return self.respond(None, 404)
        if route in ('center', 'fill') and arg in ('chat', 'archive', 'room'):
            command = {'action': route, 'kind': arg}
            # Return state only after the WebView receives and applies this command.
            state_after = sample_seq + 2
            return self.respond(True)
        if route == 'reading' and sample_seq >= state_after:
            return self.respond(sample)
        if route == 'save' and arg:
            with output.open('a') as log:
                log.write(json.dumps({'stage': arg, **sample}) + '\n')
            return self.respond(sample)
        self.respond(None, 404)

    def log_message(self, *_):
        pass


HTTPServer(('127.0.0.1', 45895), Relay).serve_forever()
