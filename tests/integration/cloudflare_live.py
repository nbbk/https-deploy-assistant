#!/usr/bin/env python3
"""Opt-in live Cloudflare lifecycle: requires explicit owned-zone permission and private credential file."""
import argparse
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import time
import urllib.request
import urllib.error
from gateway import Harness, HOST, PORTS

ROOT = Path(__file__).resolve().parents[2]

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--assistant', type=Path, required=True)
    p.add_argument('--caddy', type=Path, required=True)
    p.add_argument('--credentials', type=Path, required=True)
    p.add_argument('--confirm-owned-zone', required=True)
    args = p.parse_args()
    credential = json.loads(args.credentials.read_text(encoding='utf-8-sig'))
    if credential['zone'] != args.confirm_owned_zone: raise ValueError('Owned-zone confirmation mismatch')
    h = Harness(args)
    label = 'https-assistant-verify-' + secrets.token_hex(6)
    domain = label + '.' + credential['zone']
    cleanup_ids = set(); error = None; cleaned = False; proven_empty = False
    def cloudflare(method, suffix, value=None):
        body = None if value is None else json.dumps(value).encode()
        req = urllib.request.Request('https://api.cloudflare.com/client/v4/zones/' + credential['zoneId'] + '/dns_records' + suffix, data=body, method=method, headers={'Authorization': 'Bearer ' + credential['apiToken'], 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(req, timeout=30) as response: result = json.loads(response.read())
        except urllib.error.HTTPError as e:
            raise RuntimeError('Cloudflare HTTP ' + str(e.code)) from None
        if not result.get('success'): raise RuntimeError('Cloudflare reported failure')
        return result['result']
    def records(): return cloudflare('GET', '?name=' + domain)
    def apply(site):
        status, result, _ = h.api('PUT', '/api/sites/' + site['id'], {k: site[k] for k in ('name','domains','template','upstream','providerId','ipv4','ipv6','enabled','streaming')})
        h.record('site edit accepted', status == 200)
        status, result, _ = h.api('POST', '/api/sites/' + site['id'] + '/apply', {})
        h.record('DNS apply task queued', status == 202)
        h.wait_job(result)
        for record in records(): cleanup_ids.add(record['id'])
    try:
        h.record('random owned-zone name was unoccupied before test', records() == [])
        proven_empty = True
        data = h.run / 'data'
        subprocess.run([str(args.assistant), 'init', '--data-dir', str(data), '--username', 'test-admin', '--password-stdin', '--listen', HOST + ':' + str(PORTS['app']), '--caddy-admin', 'http://' + HOST + ':' + str(PORTS['admin']), '--caddy-data', str(h.run / 'caddy-data'), '--http-port', str(PORTS['http']), '--https-port', str(PORTS['https']), '--internal-tls'], input=(h.password + '\n').encode(), cwd=ROOT, env=h.env, check=True, capture_output=True)
        config = h.run / 'initial.json'; config.write_bytes(subprocess.check_output([str(args.assistant), 'render', '--data-dir', str(data)], cwd=ROOT, env=h.env))
        h.start([str(args.caddy), 'run', '--config', str(config)], 'caddy')
        h.start([str(args.assistant), 'serve', '--data-dir', str(data)], 'assistant')
        for _ in range(100):
            try:
                if h.api('GET', '/api/session')[0] == 200: break
            except (OSError, urllib.error.URLError): time.sleep(0.1)
        status, result, headers = h.api('POST', '/api/login', {'username':'test-admin','password':h.password}, authenticated=False)
        h.record('live-test app login', status == 200)
        h.cookie = headers['Set-Cookie'].split(';')[0]; h.csrf = result['data']['csrfToken']
        status, result, _ = h.api('POST','/api/providers', {'name':'Temporary authorized validation','type':'cloudflare','zone':credential['zone'],'zoneId':credential['zoneId'],'credentials':{'apiToken':credential['apiToken']}})
        h.record('real Cloudflare credential saved through product API', status == 200 and 'apiToken' not in json.dumps(result))
        provider = result['data']
        status, result, _ = h.api('POST','/api/providers/' + provider['id'] + '/test', {})
        h.record('real Cloudflare zone read verified', status == 200 and result['data']['ok'])
        site = dict(name='Temporary live DNS acceptance',domains=[domain],template='generic',upstream='http://127.0.0.1:18180',providerId=provider['id'],ipv4='192.0.2.10',ipv6='2001:0db8:0:0:0:0:0:10',enabled=True,streaming=False)
        status, result, _ = h.api('POST','/api/sites',site); h.record('live DNS site saved', status == 200); site['id'] = result['data']['id']
        apply(site)
        values = {r['type']: r['content'] for r in records()}
        h.record('actual A and AAAA records created with canonical IPv6', values == {'A':'192.0.2.10','AAAA':'2001:db8::10'})
        site['ipv4']='192.0.2.20'; site['ipv6']='2001:0db8:0000:0000:0000:0000:0000:0020'
        apply(site)
        values = {r['type']:r['content'] for r in records()}
        h.record('owned A and AAAA records updated through product', values == {'A':'192.0.2.20','AAAA':'2001:db8::20'})
        site['ipv6']=''; apply(site)
        values = {r['type']:r['content'] for r in records()}
        h.record('clearing IPv6 deletes only owned AAAA record', values == {'A':'192.0.2.20'})
        status, result, _ = h.api('DELETE','/api/sites/' + site['id'])
        h.record('site removal queued', status == 202); h.wait_job(result)
        h.record('site delete intentionally preserves DNS record', len(records()) == 1)
    except Exception as e:
        # Do not dump provider HTTP bodies, tokens, account IDs or production details.
        error = type(e).__name__ + ': ' + str(e)
    finally:
        try:
            # All records are restricted to a random name proven absent before creation.
            if not proven_empty: raise RuntimeError('Initial name was not confirmed empty; no DNS cleanup attempted')
            remaining = records()
            for record in remaining:
                if record['name'] != domain or record['type'] not in ('A','AAAA') or record['content'] not in ('192.0.2.10','192.0.2.20','2001:db8::10','2001:db8::20'):
                    raise RuntimeError('Unexpected record; cleanup requires review')
                cloudflare('DELETE', '/' + record['id'])
            cleaned = records() == []
            h.record('all created test DNS records deleted and absence verified', cleaned)
        finally:
            h.cleanup()
            if cleaned:
                args.credentials.unlink()
                h.record('temporary credential source removed', not args.credentials.exists())
                # Encrypted database plus its local master key is still sensitive: remove the owned run after report.
                result = dict(status='passed' if error is None else 'failed',checks=h.checks,error=error,provider='cloudflare',realDNSAPI=True,publicCAIssued=False,zoneRedacted=True,testRecordsRemoved=True,credentialFileRemoved=True)
                output = ROOT / '.local' / 'evidence' / 'cloudflare-live-result.json'; output.parent.mkdir(parents=True,exist_ok=True)
                output.write_text(json.dumps(result,indent=2,ensure_ascii=False),encoding='utf-8')
                owned = (ROOT / '.local' / 'testing').resolve()
                run = h.run.resolve()
                if run.parent != owned or not run.name.startswith('gateway-'): raise RuntimeError('Unexpected cleanup path')
                shutil.rmtree(run)
                print('Evidence:', output, flush=True)
    if error: raise RuntimeError(error)

if __name__ == '__main__': main()
