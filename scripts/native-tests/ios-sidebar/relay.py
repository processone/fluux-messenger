"""Loopback transport between the iOS Simulator demo and its XCTest runner."""
from hmac import compare_digest
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import os
import re
import secrets
import sys

output, pairing_file, swift_config = map(Path, sys.argv[1:4])
layout = sys.argv[4]
pairing = pairing_file.read_text()
if not re.fullmatch(r'[0-9a-f]{64}', pairing) or layout not in ('two', 'slide'):
    raise SystemExit('Invalid sidebar test pairing or layout')
control = 'Bearer ' + secrets.token_hex(32)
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
        try:
            incoming = json.loads(self.rfile.read(size))
        except (ValueError, UnicodeError):
            return self.respond(None, 400)
        key = incoming.pop('pairing', None) if isinstance(incoming, dict) else None
        if not isinstance(key, str) or not key.isascii() or not compare_digest(key, pairing):
            return self.respond(None, 403)
        sample = incoming
        sample_seq += 1
        self.respond(command)
        command = None

    def do_GET(self):
        global sample, command, state_after
        key = self.headers.get('Authorization', '')
        if not key.isascii() or not compare_digest(key, control):
            return self.respond(None, 403)
        route, _, arg = self.path.removeprefix('/sidebar/').partition('/')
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


# The generated test input doubles as readiness: only this successfully bound
# process can write its private credential to the fresh runner directory.
with HTTPServer(('127.0.0.1', 45895), Relay) as relay:
    fd = os.open(swift_config, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as config:
        config.write(f'enum RelayConfig {{ static let authorization = "{control}"; static let landscape = "{layout}" }}\n')
    relay.serve_forever()
