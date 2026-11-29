#!/usr/bin/env python3
"""Local-only ACME manual renewal/cache continuity plus subsequent automatic renewal."""
import argparse, json, os, socket, ssl, subprocess, threading, time, urllib.request, urllib.error
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT=Path(__file__).resolve().parents[1]
class Upstream(BaseHTTPRequestHandler):
 def do_GET(self):
  self.send_response(200);self.end_headers();self.wfile.write(b'renewal-upstream')
 def log_message(self,*a):pass

def port():
 with socket.socket() as s:s.bind(('127.0.0.1',0));return s.getsockname()[1]
def request(url,data=None,context=None,timeout=10):
 req=urllib.request.Request(url,data=None if data is None else json.dumps(data).encode(),headers={'Content-Type':'application/json'})
 try:
  with urllib.request.urlopen(req,context=context,timeout=timeout) as r:return r.status,r.read()
 except urllib.error.HTTPError as e:return e.code,e.read()

def suite(args,base,short):
 run=base/('short-auto' if short else 'default-tick');run.mkdir();processes=[];logs=[];results=[];stop=threading.Event();failures=[];samples=[]
 def check(label,value):
  results.append({'check':label,'passed':bool(value)});print(label, bool(value),flush=True)
  if not value:raise AssertionError(label)
 env=os.environ.copy();env.update(TEMP=str(run),TMP=str(run),XDG_DATA_HOME=str(run/'xdg-data'),XDG_CONFIG_HOME=str(run/'xdg-config'),PEBBLE_VA_NOSLEEP='1',PEBBLE_WFE_NONCEREJECT='0',PEBBLE_AUTHZREUSE='0')
 env.pop('PEBBLE_VA_ALWAYS_VALID',None)
 def start(argv,name):
  f=open(run/(name+'.log'),'wb');logs.append(f);p=subprocess.Popen(list(map(str,argv)),cwd=ROOT,env=env,stdout=f,stderr=f);processes.append(p);return p
 ports={k:port() for k in ['ca','management','dns','dnsmanagement','http','https','admin','upstream']}
 certs=args.pebble_source/'test/certs';domain='renew.integration.test'
 up=ThreadingHTTPServer(('127.0.0.1',ports['upstream']),Upstream);threading.Thread(target=up.serve_forever,daemon=True).start()
 def peer(context):
  with context.wrap_socket(socket.create_connection(('127.0.0.1',ports['https']),timeout=2),server_hostname=domain) as s:
   return s.getpeercert(),s.getpeercert(binary_form=True)
 try:
  pc={'pebble':{'listenAddress':f"127.0.0.1:{ports['ca']}",'managementListenAddress':f"127.0.0.1:{ports['management']}",'certificate':str(certs/'localhost/cert.pem'),'privateKey':str(certs/'localhost/key.pem'),'httpPort':ports['http'],'tlsPort':ports['https'],'externalAccountBindingRequired':False,'retryAfter':{'authz':1,'order':1},'profiles':{'default':{'description':'isolated renewal test','validityPeriod':45 if short else 600}}}}
  (run/'pebble.json').write_text(json.dumps(pc))
  start([args.pebble_bin/'pebble-challtestsrv.exe','-dnsserver',f"127.0.0.1:{ports['dns']}",'-management',f"127.0.0.1:{ports['dnsmanagement']}",'-http01','','-https01','','-tlsalpn01','','-defaultIPv4','127.0.0.1','-defaultIPv6',''],'dns')
  ca=start([args.pebble_bin/'pebble.exe','-config',run/'pebble.json','-dnsserver',f"127.0.0.1:{ports['dns']}"],'pebble')
  ca_ctx=ssl.create_default_context(cafile=str(certs/'pebble.minica.pem'))
  for _ in range(100):
   try:
    status,root=request(f"https://localhost:{ports['management']}/roots/0",context=ca_ctx);break
   except (OSError,urllib.error.URLError):time.sleep(.1)
  else:raise AssertionError('Pebble not ready')
  (run/'issued-root.pem').write_bytes(root);ctx=ssl.create_default_context(cafile=str(run/'issued-root.pem'))
  automation={'policies':[{'issuers':[{'module':'acme','ca':f"https://localhost:{ports['ca']}/dir",'trusted_roots_pem_files':[str(certs/'pebble.minica.pem')],'challenges':{'http':{'alternate_port':ports['http']},'tls-alpn':{'disabled':True},'bind_host':'127.0.0.1'}}]}]}
  if short:automation['renew_interval']=2_000_000_000
  config={'admin':{'listen':f"127.0.0.1:{ports['admin']}"},'storage':{'module':'file_system','root':str(run/'caddy-data')},'apps':{'http':{'http_port':ports['http'],'https_port':ports['https'],'servers':{'gateway':{'listen':[f"127.0.0.1:{ports['https']}"],'routes':[{'match':[{'host':[domain]}],'handle':[{'handler':'reverse_proxy','upstreams':[{'dial':f"127.0.0.1:{ports['upstream']}"}]}],'terminal':True}]}}},'tls':{'automation':automation}}}
  (run/'caddy.json').write_text(json.dumps(config));caddy=start([args.caddy,'run','--config',run/'caddy.json'],'caddy')
  first=None
  for _ in range(160):
   try:first=peer(ctx);break
   except (OSError,ssl.SSLError):time.sleep(.15)
  check('trusted HTTP-01 certificate issued',first is not None)
  admin=f"http://127.0.0.1:{ports['admin']}";before=json.loads(request(admin+'/config/')[1])
  check('capability endpoint present',json.loads(request(admin+'/https-assistant/renew')[1])['forceRenew'])
  def continuity():
   while not stop.is_set():
    try:
     with ctx.wrap_socket(socket.create_connection(('127.0.0.1',ports['https']),timeout=2),server_hostname=domain) as s:
      s.sendall(f'GET / HTTP/1.1\r\nHost: {domain}\r\nConnection: close\r\n\r\n'.encode());resp=s.recv(4096)
      if b'200 OK' not in resp:raise AssertionError(resp[:100])
      samples.append(s.getpeercert().get('serialNumber'))
    except Exception as e:failures.append(str(e))
    stop.wait(.04)
  reader=threading.Thread(target=continuity,daemon=True);reader.start();time.sleep(1.2)
  result=[]
  worker=threading.Thread(target=lambda:result.append(request(admin+'/https-assistant/renew',{'domain':domain},timeout=60)));worker.start()
  time.sleep(.02);duplicate=request(admin+'/https-assistant/renew',{'domain':domain},timeout=60)
  worker.join(65);check('same-domain concurrent renewal rejected',duplicate[0]==409)
  check('manual renewal completed',len(result)==1 and result[0][0]==200)
  fresh=peer(ctx);check('manual changed live TLS serial without restart',fresh[0]['serialNumber']!=first[0]['serialNumber'] and caddy.poll() is None)
  check('manual certificate expires no earlier',ssl.cert_time_to_seconds(fresh[0]['notAfter'])>=ssl.cert_time_to_seconds(first[0]['notAfter']))
  check('automatic policy and complete config unchanged',json.loads(request(admin+'/config/')[1])==before)
  if short:
   renewed=None;deadline=time.monotonic()+80
   while time.monotonic()<deadline:
    time.sleep(.5);current=peer(ctx)
    if current[0]['serialNumber']!=fresh[0]['serialNumber']:renewed=current;break
   check('same process subsequently automatically renews managed certificate',renewed is not None)
  else:
   ca.terminate();ca.wait(timeout=5);failed=request(admin+'/https-assistant/renew',{'domain':domain},timeout=60)
   check('CA outage reports failure',failed[0]>=400)
   check('CA outage keeps last valid live certificate',peer(ctx)[0]['serialNumber']==fresh[0]['serialNumber'])
   check('default maintenance interval not overridden','renew_interval' not in before['apps']['tls']['automation'])
  stop.set();reader.join(5);check('continuous trusted HTTPS remained available',len(samples)>10 and not failures)
  check('real HTTP-01 validation recorded','Attempting to validate w/ HTTP:' in (run/'pebble.log').read_text(errors='replace'))
  return {'state':'passed','checks':results,'samples':len(samples),'failures':failures,'defaultMaintenance':not short}
 finally:
  stop.set();up.shutdown();up.server_close()
  for p in reversed(processes):
   if p.poll() is None:p.terminate()
   try:p.wait(timeout=10)
   except subprocess.TimeoutExpired:p.kill();p.wait()
  for f in logs:f.close()

def main():
 p=argparse.ArgumentParser();p.add_argument('--caddy',type=Path,required=True);p.add_argument('--pebble-source',type=Path,required=True);p.add_argument('--pebble-bin',type=Path,required=True);args=p.parse_args()
 run=ROOT/'.local/evidence'/('renew-'+time.strftime('%Y%m%d-%H%M%S'));run.mkdir(parents=True);result={}
 try:
  result['default']=suite(args,run,False);result['short']=suite(args,run,True);result['state']='passed'
 except Exception as e:
  result['state']='failed';result['error']=repr(e);raise
 finally:
  (run/'result.json').write_text(json.dumps(result,ensure_ascii=False,indent=2));print('Evidence:',run,flush=True)
if __name__=='__main__':main()
