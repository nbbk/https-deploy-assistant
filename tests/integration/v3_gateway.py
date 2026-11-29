#!/usr/bin/env python3
"""v0.3 real local routing/streaming and backup roundtrip; no public DNS or system trust changes."""
import argparse
import json
from pathlib import Path
from gateway import Harness, HOST, PORTS


class RoutedHarness(Harness):
    def add_site(self, template, domain):
        site = super().add_site(template, domain)
        upstream = 'http://' + HOST + ':' + str(PORTS['upstream'])
        site['routes'] = [
            dict(pathPrefix='/probe', upstream=upstream, enabled=True, stripPrefix=True),
            dict(pathPrefix='/ws', upstream=upstream, enabled=True, stripPrefix=False),
            dict(pathPrefix='/events', upstream=upstream, enabled=True, stripPrefix=False),
        ]
        payload = {k: site[k] for k in ('name', 'domains', 'template', 'upstream', 'providerId', 'ipv4', 'ipv6', 'enabled', 'streaming', 'routes') if k in site}
        status, updated, _ = self.api('PUT', '/api/sites/' + site['id'], payload)
        if status != 200: raise AssertionError('route update response: ' + str(updated))
        self.record(template + ' explicit route rules saved', status == 200 and len(updated['data']['routes']) == 3)
        status, queued, _ = self.api('POST', '/api/sites/' + site['id'] + '/apply', {})
        self.record(template + ' explicit route rules applied', status == 202)
        self.wait_job(queued)
        return updated['data']

    def execute(self):
        # Existing HTTP, TLS, WS, SSE, Yoga and restore checks now exercise explicit route config.
        super().execute()
        status, body, _ = self.request('yoga.localhost', '/probe/api/payment?x=1')
        self.record('restored explicit strip route preserves query and reaches upstream', status == 200 and json.loads(body)['path'] == '/api/payment?x=1')
        status, _, headers = self.request('yoga.localhost', '/probe/admin')
        self.record('restored stripped Yoga admin redirect preserves external route prefix', status == 301 and headers.get('Location') == '/probe/admin/')
        for path in ('/probe/storage/config.json', '/probe/.env', '/probe/%73torage/config.json'):
            self.record('restored stripped Yoga private route denied ' + path, self.request('yoga.localhost', path)[0] == 404)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--assistant', type=Path, required=True)
    p.add_argument('--caddy', type=Path, required=True)
    h = RoutedHarness(p.parse_args())
    error = None
    try:
        h.execute()
    except Exception as exc:
        error = type(exc).__name__ + ': ' + str(exc)
        raise
    finally:
        try:
            h.cleanup()
        finally:
            receipt = dict(status='passed' if error is None else 'failed', checks=h.checks, error=error, runtime='real local Go+Caddy+TLS+HTTP+WebSocket+SSE', publicDNSVerified=False, publicCAIssued=False, localCAOnly=True)
            (h.run / 'v3-result.json').write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding='utf-8')
            print('Evidence:', h.run / 'v3-result.json', flush=True)


if __name__ == '__main__':
    main()
