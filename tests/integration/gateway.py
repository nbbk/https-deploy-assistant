#!/usr/bin/env python3
"""Real local Caddy + application integration. No public DNS, hosts, firewall or trust-store changes."""
import argparse
import base64
import hashlib
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import ssl
import struct
import subprocess
import threading
import time
import urllib.request
import urllib.error

ROOT = Path(__file__).resolve().parents[2]
HOST = '127.0.0.1'
PORTS = dict(app=19080, admin=20199, upstream=18180, http=18080, https=18443)

class Upstream(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *args): pass
    def handle(self):
        try: super().handle()
        except (ConnectionResetError, BrokenPipeError): pass
    def do_GET(self):
        if self.path == '/ws':
            accept = base64.b64encode(hashlib.sha1((self.headers['Sec-WebSocket-Key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
            self.send_response(101)
            self.send_header('Upgrade', 'websocket'); self.send_header('Connection', 'Upgrade')
            self.send_header('Sec-WebSocket-Accept', accept); self.end_headers()
            header = self.rfile.read(2)
            length = header[1] & 127
            mask = self.rfile.read(4)
            payload = self.rfile.read(length)
            decoded = bytes(v ^ mask[i % 4] for i, v in enumerate(payload))
            self.wfile.write(bytes([0x81, len(decoded)]) + decoded); self.wfile.flush()
            self.close_connection = True
            return
        if self.path == '/events':
            self.send_response(200); self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Connection', 'close'); self.end_headers()
            self.wfile.write(b'data: first\n\n'); self.wfile.flush(); time.sleep(0.8)
            self.wfile.write(b'data: second\n\n'); self.wfile.flush(); self.close_connection = True
            return
        self.echo()
    def do_POST(self): self.echo()
    def echo(self):
        length = int(self.headers.get('Content-Length', 0))
        body = self.rfile.read(length) if length else b''
        value = {'method': self.command, 'path': self.path, 'bodyBytes': len(body), 'bodySHA256': hashlib.sha256(body).hexdigest(), 'headers': dict(self.headers)}
        data = json.dumps(value).encode()
        self.send_response(200); self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data))); self.end_headers(); self.wfile.write(data)

class LocalTLS(http.client.HTTPSConnection):
    def connect(self):
        raw = socket.create_connection((HOST, PORTS['https']), self.timeout)
        self.sock = self._context.wrap_socket(raw, server_hostname=self.host)

class Harness:
    def __init__(self, args):
        stamp = time.strftime('%Y%m%d-%H%M%S') + '-' + secrets.token_hex(3)
        self.run = ROOT / '.local' / 'testing' / ('gateway-' + stamp)
        self.run.mkdir(parents=True)
        self.args = args
        self.processes = []; self.streams = []; self.checks = []
        self.cookie = ''; self.csrf = ''; self.context = None
        self.env = os.environ.copy()
        for key in ('TEMP', 'TMP', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA'):
            path = self.run / ('env-' + key.lower()); path.mkdir(); self.env[key] = str(path)
        self.password = secrets.token_urlsafe(24)
        self.before_trust = self.trust_fingerprint()
    def trust_fingerprint(self):
        if not hasattr(ssl, 'enum_certificates'): return 'not-windows'
        return hashlib.sha256(b''.join(sorted(c[0] for c in ssl.enum_certificates('ROOT')))).hexdigest()
    def start(self, command, name):
        out = (self.run / (name + '.log')).open('wb'); self.streams.append(out)
        kwargs = {'creationflags': subprocess.CREATE_NO_WINDOW} if os.name == 'nt' else {}
        p = subprocess.Popen(command, cwd=ROOT, env=self.env, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, **kwargs)
        self.processes.append(p); return p
    def record(self, name, condition):
        if not condition: raise AssertionError(name)
        self.checks.append(name); print('PASS', name, flush=True)
    def api(self, method, path, value=None, authenticated=True, csrf=True):
        headers = {'Origin': 'http://' + HOST + ':' + str(PORTS['app'])}
        if authenticated:
            headers['Cookie'] = self.cookie
            if csrf: headers['X-CSRF-Token'] = self.csrf
        data = None
        if value is not None:
            headers['Content-Type'] = 'application/json'; data = json.dumps(value).encode()
        req = urllib.request.Request('http://' + HOST + ':' + str(PORTS['app']) + path, data=data, headers=headers, method=method)
        try: response = urllib.request.urlopen(req, timeout=30)
        except urllib.error.HTTPError as e: response = e
        raw = response.read(); content = response.headers.get('Content-Type', '')
        return response.status, json.loads(raw) if 'json' in content else raw, response.headers
    def request(self, domain, path, method='GET', body=None, headers=None):
        c = LocalTLS(domain, PORTS['https'], context=self.context, timeout=5)
        c.request(method, path, body=body, headers=headers or {})
        r = c.getresponse(); result = (r.status, r.read(), dict(r.headers)); c.close(); return result
    def wait_job(self, value):
        job = value['data']
        for _ in range(120):
            _, response, _ = self.api('GET', '/api/jobs/' + job['id'])
            current = response['data']
            if current['state'] == 'failed': raise AssertionError('job failed: ' + current['message'])
            if current['state'] == 'succeeded': return current
            time.sleep(0.1)
        raise AssertionError('job did not finish')
    def add_site(self, template, domain):
        value = dict(name=template, domains=[domain], template=template, upstream='http://' + HOST + ':' + str(PORTS['upstream']), providerId='', ipv4='', ipv6='', enabled=True, streaming=True)
        status, result, _ = self.api('POST', '/api/sites', value)
        self.record(template + ' site saved', status == 200)
        site = result['data']; status, result, _ = self.api('POST', '/api/sites/' + site['id'] + '/apply', {})
        self.record(template + ' apply queued', status == 202); self.wait_job(result)
        return site
    def execute(self):
        for port in PORTS.values():
            probe = socket.socket(); probe.bind((HOST, port)); probe.close()
        upstream = ThreadingHTTPServer((HOST, PORTS['upstream']), Upstream)
        upstream.daemon_threads = True
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        self.upstream = upstream
        data = self.run / 'data'; caddy_data = self.run / 'caddy-data'
        command = [str(self.args.assistant), 'init', '--data-dir', str(data), '--username', 'test-admin', '--password-stdin', '--listen', HOST + ':' + str(PORTS['app']), '--caddy-admin', 'http://' + HOST + ':' + str(PORTS['admin']), '--caddy-data', str(caddy_data), '--http-port', str(PORTS['http']), '--https-port', str(PORTS['https']), '--internal-tls']
        subprocess.run(command, input=(self.password + '\n').encode(), check=True, cwd=ROOT, env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        config = self.run / 'initial.json'
        rendered = subprocess.check_output([str(self.args.assistant), 'render', '--data-dir', str(data)], cwd=ROOT, env=self.env)
        config.write_bytes(rendered)
        parsed = json.loads(rendered)
        self.record('local CA trust installation explicitly disabled', parsed['apps']['pki']['certificate_authorities']['local']['install_trust'] is False)
        self.record('test listeners only loopback', all(addr.startswith(HOST + ':') for srv in parsed['apps']['http']['servers'].values() for addr in srv['listen']))
        validation = subprocess.run([str(self.args.caddy), 'validate', '--config', str(config)], env=self.env, cwd=ROOT, capture_output=True, text=True, encoding='utf-8')
        (self.run / 'caddy-validate.log').write_text(validation.stdout + validation.stderr, encoding='utf-8')
        self.record('actual Caddy accepts product-generated config', validation.returncode == 0)
        caddy_process = self.start([str(self.args.caddy), 'run', '--config', str(config)], 'caddy')
        assistant_process = self.start([str(self.args.assistant), 'serve', '--data-dir', str(data)], 'assistant')
        for _ in range(100):
            try:
                if self.api('GET', '/api/session')[0] == 200: break
            except (OSError, urllib.error.URLError): time.sleep(0.1)
        else: raise AssertionError('assistant did not start')
        self.record('anonymous status denied', self.api('GET', '/api/status', authenticated=False)[0] == 401)
        status, value, headers = self.api('POST', '/api/login', dict(username='test-admin', password=self.password), authenticated=False)
        self.record('administrator login', status == 200)
        cookies = SimpleCookie(); cookies.load(headers['Set-Cookie']); self.cookie = 'ha_session=' + cookies['ha_session'].value; self.csrf = value['data']['csrfToken']
        self.record('authenticated mutation without CSRF denied', self.api('POST', '/api/sites', {}, csrf=False)[0] == 403)
        yoga = self.add_site('yoga', 'yoga.localhost')
        generic = self.add_site('generic', 'app.localhost')
        root = caddy_data / 'pki' / 'authorities' / 'local' / 'root.crt'
        self.context = ssl.create_default_context(cafile=str(root))
        for _ in range(100):
            try:
                if self.request('yoga.localhost', '/up')[0] == 200: break
            except (OSError, ssl.SSLError): time.sleep(0.1)
        else: raise AssertionError('TLS certificate not ready')
        self.record('TLS hostname and explicit local CA chain verified', True)
        status, _, headers = self.request('yoga.localhost', '/admin')
        self.record('Yoga admin trailing slash redirect', status == 301 and headers.get('Location') == '/admin/')
        for path in ('/admin/deep/route', '/uploads/photo.jpg', '/lesson-movements/test.jpg', '/api/payment/notify?order=123'):
            status, body, _ = self.request('yoga.localhost', path)
            self.record('Yoga route preserved ' + path, status == 200 and json.loads(body)['path'] == path)
        for path in ('/backups/private.zip', '/storage/config.json', '/uploads/.deleted-studio-assets/photo.jpg', '/.env', '/.git/config'):
            self.record('Yoga private path denied ' + path, self.request('yoga.localhost', path)[0] == 404)
        self.record('generic has no Yoga-only path restriction', self.request('app.localhost', '/storage/public')[0] == 200)
        payload = b'original-payment-callback-body'
        status, body, _ = self.request('yoga.localhost', '/api/payments/notify?sig=abc', 'POST', payload, {'Authorization': 'Bearer integration-only', 'X-Studio-Id': 'integration-studio', 'X-Forwarded-Proto': 'http'})
        received = json.loads(body); h = {k.lower(): v for k, v in received['headers'].items()}
        self.record('callback POST/query/body unchanged', status == 200 and received['method'] == 'POST' and received['path'] == '/api/payments/notify?sig=abc' and received['bodySHA256'] == hashlib.sha256(payload).hexdigest())
        self.record('Authorization and studio header preserved', h.get('authorization') == 'Bearer integration-only' and h.get('x-studio-id') == 'integration-studio')
        self.record('spoofed forwarded protocol replaced by HTTPS', h.get('x-forwarded-proto') == 'https')
        c = LocalTLS('app.localhost', PORTS['https'], context=self.context, timeout=5); start = time.monotonic(); c.request('GET', '/events'); r = c.getresponse(); first = r.readline(); latency = time.monotonic() - start; rest = r.read(); c.close()
        self.record('SSE first event arrives before upstream completes', first == b'data: first\n' and latency < 0.7 and b'data: second' in rest)
        sock = self.context.wrap_socket(socket.create_connection((HOST, PORTS['https']), timeout=5), server_hostname='app.localhost')
        key = base64.b64encode(b'integration-key!').decode()
        request = 'GET /ws HTTP/1.1\r\nHost: app.localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n\r\n'
        sock.sendall(request.encode()); response = b''
        while b'\r\n\r\n' not in response: response += sock.recv(1)
        self.record('WSS upgrade accepted', response.startswith(b'HTTP/1.1 101'))
        message = b'hello'; mask = b'abcd'; sock.sendall(bytes([0x81, 0x80 | len(message)]) + mask + bytes(v ^ mask[i % 4] for i, v in enumerate(message)))
        reply = sock.recv(7); sock.close(); self.record('WSS payload roundtrip', reply == b'\x81\x05hello')
        # A full process restart must load the API-applied autosave, not the empty initial file.
        caddy_process.terminate(); caddy_process.wait(timeout=10)
        caddy_process = self.start([str(self.args.caddy), 'run', '--config', str(config), '--resume'], 'caddy-resume')
        for _ in range(100):
            try:
                if self.request('yoga.localhost', '/up')[0] == 200 and self.request('app.localhost', '/up')[0] == 200: break
            except (OSError, ssl.SSLError): time.sleep(0.1)
        else: raise AssertionError('applied sites lost on --resume restart')
        self.record('Caddy --resume restart retains both applied sites', True)
        # A malformed Caddy load must not replace the last working listener/routes.
        current = json.loads(urllib.request.urlopen('http://' + HOST + ':' + str(PORTS['admin']) + '/config/').read())
        current['apps']['http']['servers']['gateway']['listen'] = ['127.0.0.1:70000']
        req = urllib.request.Request('http://' + HOST + ':' + str(PORTS['admin']) + '/load', data=json.dumps(current).encode(), headers={'Content-Type': 'application/json'}, method='POST')
        try: urllib.request.urlopen(req); rejected = False
        except urllib.error.HTTPError: rejected = True
        self.record('actual Caddy rejects invalid reload and retains traffic', rejected and self.request('yoga.localhost', '/up')[0] == 200)
        # Deleting one managed site must leave the other site and its upstream intact.
        status, result, _ = self.api('DELETE', '/api/sites/' + generic['id'])
        self.record('single-site delete queued', status == 202); self.wait_job(result)
        self.record('other site survives apply/delete', self.request('yoga.localhost', '/up')[0] == 200)
        status, backup, _ = self.api('GET', '/api/backup')
        self.record('download real gateway backup', status == 200 and isinstance(backup, bytes) and backup[:2] == b'PK')
        (self.run / 'gateway-backup.zip').write_bytes(backup)
        restored = self.run / 'restored-data'
        proc = subprocess.run([str(self.args.assistant), 'restore', '--data-dir', str(restored), '--backup', str(self.run / 'gateway-backup.zip')], env=self.env, cwd=ROOT, capture_output=True, text=True, encoding='utf-8')
        (self.run / 'restore.log').write_text(proc.stdout + proc.stderr, encoding='utf-8')
        self.record('offline backup restore to new directory', proc.returncode == 0 and (restored / 'state.db').exists() and (restored / 'master.key').exists())
        repeat = subprocess.run([str(self.args.assistant), 'restore', '--data-dir', str(restored), '--backup', str(self.run / 'gateway-backup.zip')], env=self.env, cwd=ROOT, capture_output=True)
        self.record('restore refuses overwrite of existing directory', repeat.returncode != 0)
        restored_config = self.run / 'restored-initial.json'
        restored_config.write_bytes(subprocess.check_output([str(self.args.assistant), 'render', '--data-dir', str(restored)], cwd=ROOT, env=self.env))
        restored_settings = json.loads((restored / 'config.json').read_text(encoding='utf-8'))
        self.record('restore rewrites certificate data path to new directory', Path(restored_settings['caddyData']).is_relative_to(restored) and Path(restored_settings['caddyData']).exists())
        assistant_process.terminate(); assistant_process.wait(timeout=10)
        caddy_process.terminate(); caddy_process.wait(timeout=10)
        self.start([str(self.args.caddy), 'run', '--config', str(restored_config)], 'caddy-restored')
        self.start([str(self.args.assistant), 'serve', '--data-dir', str(restored)], 'assistant-restored')
        for _ in range(100):
            try:
                if self.request('yoga.localhost', '/up')[0] == 200 and self.api('GET', '/api/session')[0] == 200: break
            except (OSError, ssl.SSLError): time.sleep(0.1)
        else: raise AssertionError('restored gateway did not start')
        self.record('restored gateway serves existing TLS chain and upstream', True)
        status, _, _ = self.api('POST', '/api/login', dict(username='test-admin', password=self.password), authenticated=False)
        self.record('restored administrator login succeeds', status == 200)
    def cleanup(self):
        for process in reversed(self.processes):
            if process.poll() is None:
                process.terminate()
                try: process.wait(timeout=10)
                except subprocess.TimeoutExpired: process.kill(); process.wait(timeout=5)
        if hasattr(self, 'upstream'):
            self.upstream.shutdown(); self.upstream.server_close()
        for stream in self.streams: stream.close()
        self.record('Windows system ROOT trust unchanged', self.before_trust == self.trust_fingerprint())
        self.record('all owned subprocesses stopped', all(p.poll() is not None for p in self.processes))

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--assistant', required=True, type=Path)
    p.add_argument('--caddy', required=True, type=Path)
    args = p.parse_args()
    harness = Harness(args); error = None
    try: harness.execute()
    except Exception as e: error = type(e).__name__ + ': ' + str(e); raise
    finally:
        try: harness.cleanup()
        finally:
            evidence = dict(status='passed' if error is None else 'failed', checks=harness.checks, error=error, publicDNSVerified=False, publicCAIssued=False, localCAOnly=True, run=str(harness.run))
            (harness.run / 'result.json').write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding='utf-8')
            print('Evidence:', harness.run / 'result.json', flush=True)

if __name__ == '__main__': main()
