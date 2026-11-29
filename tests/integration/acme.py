#!/usr/bin/env python3
"""Real ACME HTTP-01 and renewal against local Pebble; no public certificate/DNS claims."""
import argparse
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import time
import urllib.request
from gateway import Harness, HOST, PORTS, Upstream, ThreadingHTTPServer
import threading

ROOT = Path(__file__).resolve().parents[2]

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--assistant', type=Path, required=True)
    p.add_argument('--caddy', type=Path, required=True)
    p.add_argument('--pebble-dir', type=Path, required=True)
    args = p.parse_args()
    h = Harness(args)
    error = None
    try:
        for port in [*PORTS.values(), 14000, 15000, 15353, 18055]:
            probe = socket.socket(); probe.bind((HOST, port)); probe.close()
        pebble = next(args.pebble_dir.rglob('pebble.exe'))
        dns = next(args.pebble_dir.rglob('pebble-challtestsrv.exe'))
        certs = args.pebble_dir / 'test' / 'certs'
        config = dict(pebble=dict(listenAddress='127.0.0.1:14000', managementListenAddress='127.0.0.1:15000', certificate=str(certs / 'localhost' / 'cert.pem'), privateKey=str(certs / 'localhost' / 'key.pem'), httpPort=PORTS['http'], tlsPort=PORTS['https'], externalAccountBindingRequired=False, retryAfter=dict(authz=1, order=1), profiles={'default': {'description': 'local short lifetime renewal test', 'validityPeriod': 45}}))
        pebble_config = h.run / 'pebble.json'; pebble_config.write_text(json.dumps(config), encoding='utf-8')
        h.env['PEBBLE_VA_NOSLEEP'] = '1'
        h.env['PEBBLE_WFE_NONCEREJECT'] = '0'
        h.env.pop('PEBBLE_VA_ALWAYS_VALID', None)
        h.env.pop('PEBBLE_AUTHZREUSE', None)
        h.start([str(dns), '-dnsserver', '127.0.0.1:15353', '-management', '127.0.0.1:18055', '-http01', '', '-https01', '', '-tlsalpn01', '', '-defaultIPv4', HOST, '-defaultIPv6', ''], 'pebble-dns')
        h.start([str(pebble), '-config', str(pebble_config), '-dnsserver', '127.0.0.1:15353'], 'pebble')
        ca_context = ssl.create_default_context(cafile=str(certs / 'pebble.minica.pem'))
        for _ in range(100):
            try:
                root = urllib.request.urlopen('https://localhost:15000/roots/0', context=ca_context, timeout=2).read()
                break
            except (OSError, urllib.error.URLError): time.sleep(0.1)
        else: raise AssertionError('Pebble did not start')
        (h.run / 'issued-root.pem').write_bytes(root)
        h.context = ssl.create_default_context(cafile=str(h.run / 'issued-root.pem'))
        h.record('Pebble API trusted only by explicit test CA', True)
        server = ThreadingHTTPServer((HOST, PORTS['upstream']), Upstream); server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start(); h.upstream = server
        data = h.run / 'data'
        subprocess.run([str(args.assistant), 'init', '--data-dir', str(data), '--username', 'test-admin', '--password-stdin', '--listen', HOST + ':' + str(PORTS['app']), '--caddy-admin', 'http://' + HOST + ':' + str(PORTS['admin']), '--caddy-data', str(h.run / 'internal-data'), '--http-port', str(PORTS['http']), '--https-port', str(PORTS['https']), '--internal-tls'], input=(h.password + '\n').encode(), env=h.env, cwd=ROOT, check=True, capture_output=True)
        # Start the product normally, use the real API to generate a managed site, then replace only CA/storage in an isolated config fixture.
        rendered = subprocess.check_output([str(args.assistant), 'render', '--data-dir', str(data)], env=h.env, cwd=ROOT)
        initial = h.run / 'initial.json'; initial.write_bytes(rendered)
        caddy_proc = h.start([str(args.caddy), 'run', '--config', str(initial)], 'caddy-internal')
        app = h.start([str(args.assistant), 'serve', '--data-dir', str(data)], 'assistant')
        for _ in range(100):
            try:
                if h.api('GET', '/api/session')[0] == 200: break
            except (OSError, urllib.error.URLError): time.sleep(0.1)
        status, value, headers = h.api('POST', '/api/login', {'username': 'test-admin', 'password': h.password}, authenticated=False)
        h.cookie = headers['Set-Cookie'].split(';')[0]; h.csrf = value['data']['csrfToken']
        h.add_site('generic', 'acme.integration.test')
        live = json.loads(urllib.request.urlopen('http://' + HOST + ':' + str(PORTS['admin']) + '/config/').read())
        app.terminate(); app.wait(timeout=10); caddy_proc.terminate(); caddy_proc.wait(timeout=10)
        live['storage']['root'] = str(h.run / 'acme-data')
        live['apps']['tls']['automation']['policies'][0]['issuers'] = [{'module': 'acme', 'ca': 'https://localhost:14000/dir', 'trusted_roots_pem_files': [str(certs / 'pebble.minica.pem')], 'challenges': {'http': {'alternate_port': PORTS['http']}, 'tls-alpn': {'disabled': True}, 'bind_host': HOST}}]
        live['apps']['tls']['automation']['renew_interval'] = 5_000_000_000
        fixture = h.run / 'acme-caddy.json'; fixture.write_text(json.dumps(live), encoding='utf-8')
        h.start([str(args.caddy), 'run', '--config', str(fixture)], 'caddy-acme')
        first_der = None
        deadline = time.monotonic() + 35
        while time.monotonic() < deadline:
            try:
                with h.context.wrap_socket(socket.create_connection((HOST, PORTS['https']), timeout=2), server_hostname='acme.integration.test') as s:
                    first_der = s.getpeercert(binary_form=True)
                break
            except (OSError, ssl.SSLError): time.sleep(0.25)
        h.record('real ACME HTTP-01 issuance and trusted hostname verification', first_der is not None)
        h.record('ACME-issued certificate serves real upstream', h.request('acme.integration.test', '/up')[0] == 200)
        renewed = False
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            time.sleep(1)
            with h.context.wrap_socket(socket.create_connection((HOST, PORTS['https']), timeout=3), server_hostname='acme.integration.test') as s:
                if s.getpeercert(binary_form=True) != first_der:
                    renewed = True; break
        h.record('automatic renewal replaces certificate without gateway restart', renewed)
        logs = (h.run / 'pebble.log').read_text(encoding='utf-8', errors='replace')
        caddy_log = (h.run / 'caddy-acme.log').read_text(encoding='utf-8', errors='replace')
        h.record('HTTP-01 challenge recorded and validation not bypassed', 'Attempting to validate w/ HTTP:' in logs and '/.well-known/acme-challenge/' in logs and 'set VALID by completed challenge' in logs and 'http-01' in caddy_log and 'PEBBLE_VA_ALWAYS_VALID' not in h.env)
    except Exception as e:
        error = type(e).__name__ + ': ' + str(e)
        raise
    finally:
        h.cleanup()
        result = {'status': 'passed' if error is None else 'failed', 'checks': h.checks, 'error': error, 'localACMEChallenge': 'http-01', 'publicCAIssued': False, 'publicDNSVerified': False, 'fixtureChanges': ['only local CA endpoint/trust roots', 'fresh isolated storage', 'short renewal interval'], 'run': str(h.run)}
        (h.run / 'acme-result.json').write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding='utf-8')
        print('Evidence:', h.run / 'acme-result.json', flush=True)

if __name__ == '__main__': main()
