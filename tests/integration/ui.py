#!/usr/bin/env python3
"""Launch an isolated app/Caddy pair and run the real headless-browser acceptance suite."""
import argparse
import json
from pathlib import Path
import socket
import subprocess
import time
import urllib.error
from gateway import Harness, HOST, PORTS

ROOT=Path(__file__).resolve().parents[2]

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--assistant',type=Path,required=True)
    p.add_argument('--caddy',type=Path,required=True)
    p.add_argument('--node',default='node')
    args=p.parse_args();h=Harness(args)
    try:
        for port in (PORTS['app'],PORTS['admin'],PORTS['http'],PORTS['https'],19091):
            s=socket.socket();s.bind((HOST,port));s.close()
        data=h.run/'data'
        subprocess.run([str(args.assistant),'init','--data-dir',str(data),'--username','test-admin','--password-stdin','--listen',HOST+':'+str(PORTS['app']),'--caddy-admin','http://'+HOST+':'+str(PORTS['admin']),'--caddy-data',str(h.run/'caddy-data'),'--http-port',str(PORTS['http']),'--https-port',str(PORTS['https']),'--internal-tls'],input=(h.password+'\n').encode(),env=h.env,cwd=ROOT,check=True,capture_output=True)
        config=h.run/'initial.json'
        config.write_bytes(subprocess.check_output([str(args.assistant),'render','--data-dir',str(data)],env=h.env,cwd=ROOT))
        h.start([str(args.caddy),'run','--config',str(config)],'caddy')
        h.start([str(args.assistant),'serve','--data-dir',str(data)],'assistant')
        for _ in range(100):
            try:
                if h.api('GET','/api/session')[0]==200:break
            except (OSError,urllib.error.URLError):time.sleep(.1)
        else:raise RuntimeError('Test app failed to start')
        env=dict(h.env,HTTPS_TEST_APPLY='1',HTTPS_TEST_URL='http://'+HOST+':'+str(PORTS['app']),HTTPS_TEST_USERNAME='test-admin',HTTPS_TEST_PASSWORD=h.password,HTTPS_TEST_EVIDENCE=str(h.run/'browser'))
        subprocess.run([args.node,str(ROOT/'web'/'tests'/'browser-smoke.cjs')],env=env,cwd=ROOT,check=True)
        result=json.loads((h.run/'browser'/'result.json').read_text(encoding='utf-8'))
        if result['failures']:raise AssertionError('Browser acceptance reported failures')
        print('Browser checks:',len(result['passed']),flush=True)
    finally:
        h.cleanup()
        print('Evidence:',h.run/'browser'/'result.json',flush=True)

if __name__=='__main__':main()
