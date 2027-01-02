"""A hub with one handoff on it, for HandoffTap.swift: no real screen and no live hub is touched. Its picture is a
page with a small box in the middle. /did lists the actions sent; /next answers the last one with a new picture
(?made=0: refused, as when the screen had changed); until then nothing answers it."""
import json, struct, sys, threading, zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

W, H = 1400, 910
def png(shade):
    rows = bytearray()
    for y in range(H):
        row = bytearray()
        for x in range(0, W, 10):
            box = 680 <= x < 720 and 435 <= y < 475
            bar = y < 60
            line = y % 70 < 14 and 100 < x < 1300
            row += bytes((40, 90, 200) if box else (70, 70, 80) if bar else (150, 150, 155) if line else (shade, shade, shade)) * 10
        rows += b'\0' + row
    def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(bytes(rows))) + chunk(b'IEND', b'')

pics = [png(245), png(225)]
lock = threading.Condition()
state = dict(seq=1, taps=0)
did = []

class Hub(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *a): pass
    def send(self, body, kind='application/json', status=200):
        if not isinstance(body, bytes): body = json.dumps(body).encode()
        self.send_response(status); self.send_header('Content-Type', kind); self.send_header('Content-Length', str(len(body)))
        self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        path, _, q = self.path.partition('?')
        q = dict(kv.split('=') for kv in q.split('&') if '=' in kv)
        if path == '/did': return self.send(did)
        if path == '/reset':
            with lock: state.update(seq=state['seq'] + 1, taps=0); did.clear(); lock.notify_all()
            return self.send({})
        if path == '/next':
            with lock: state['seq'] += 1; state['taps'] += int(q.get('made', 1)); lock.notify_all()
            return self.send({})
        if path.startswith('/img/'): return self.send(pics[int(path[5]) % 2], 'image/png')
        if path.startswith('/api/handoffs/'):
            with lock:
                if state['seq'] <= int(q['after']): lock.wait(float(q['wait']))
                s = dict(state)
            return self.send(dict(id='t', note='Tick the box', target='mac-chrome', status='open', framed=True, whole=False,
                                  img=f"/img/{s['seq'] % 2}.png?{s['seq']}", width=W, height=H, **s))
        self.send({}, status=404)
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get('Content-Length') or 0))
        if self.path.endswith('/act'): did.append(json.loads(body))
        self.send({'ok': True})

class Quiet(ThreadingHTTPServer):
    def handle_error(self, request, client): pass   # the app closing mid-request

s = Quiet(('127.0.0.1', 0), Hub)
print(s.server_port, flush=True)
s.serve_forever()
