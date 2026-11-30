"""Mock firewall contract: never invokes a real firewall manager."""
import os, pathlib, subprocess, tempfile, json
R=pathlib.Path(__file__).resolve().parents[2]
base=R/'.local/testing'; base.mkdir(parents=True,exist_ok=True)
bash=os.environ.get('BASH_EXE',r'C:\Program Files\Git\bin\bash.exe')
with tempfile.TemporaryDirectory(dir=base) as temp:
 d=pathlib.Path(temp); pos=d.as_posix(); pos='/'+pos[0].lower()+pos[2:] if ':' in pos else pos
 source=(R/'scripts/bootstrap.sh').read_text(encoding='utf-8')
 body=source.split('ports_menu() {',1)[1].split('\nif [[ $MODE == menu ]]',1)[0]
 # Execute real menu function, substituting only root and terminal input.
 script='set -Eeuo pipefail\nports_menu() {'+body.replace('[[ $EUID == 0 ]]','[[ 0 == 0 ]]').replace('[[ -r /dev/tty ]]','[[ true ]]').replace('</dev/tty','')+'\nports_menu\n'
 script='''ufw() {
 if [[ $1 == status ]]; then [[ $BACKEND == ufw || $BACKEND == conflict ]] && echo 'Status: active'; return 0; fi
 printf 'ufw %s\\n' "$*" >> "$LOG"
 [[ ${FAIL:-} != udp || $* != *udp* ]]
}
firewall-cmd() {
 case "$1" in
 --state) [[ $BACKEND == fire || $BACKEND == conflict ]]; return $?;;
 --get-active-zones) printf '%s' "$ZONES"; return 0;;
 esac
 printf 'fire %s\\n' "$*" >> "$LOG"
 [[ ${FAIL:-} != permanent || $* != *--permanent* ]]
}
'''+script
 (d/'test.sh').write_text(script,encoding='utf-8',newline='\n')
 passed=[]
 def run(name,backend,inp,expected=0,zones='public\n  interfaces: eth0\n',fail=''):
  log=d/'commands'; log.unlink(missing_ok=True)
  env=dict(os.environ,BACKEND=backend,ZONES=zones,FAIL=fail,LOG=pos+'/commands',TEMP=temp,TMP=temp,TMPDIR=pos)
  p=subprocess.run([bash,pos+'/test.sh'],input=inp.encode('utf-8'),env=env,capture_output=True)
  p.stdout=p.stdout.decode('utf-8'); p.stderr=p.stderr.decode('utf-8')
  commands=log.read_text() if log.exists() else ''
  assert p.returncode==expected,(name,p.returncode,p.stdout,p.stderr)
  assert not any(x in commands for x in ['reload','flush','enable','disable'])
  passed.append(name);return p,commands
 p,c=run('ufw single decimal','ufw','1\n00080\n1\nyes\n');assert c=='ufw prepend allow 80/tcp\n'
 p,c=run('ufw range both','ufw','2\n8000-8010\n3\nyes\n');assert c=='ufw prepend allow 8000:8010/tcp\nufw prepend allow 8000:8010/udp\n'
 p,c=run('all confirmation cancellation','ufw','3\n3\nno\n');assert not c and '全部 1-65535' in source
 p,c=run('all explicit confirmation','ufw','3\n2\nyes\n');assert c=='ufw prepend allow 1:65535/udp\n'
 for value in ['0','65536','-1','1;id','']:
  p,c=run('invalid port '+repr(value),'ufw','1\n'+value+'\n',2);assert not c
 for value in ['90-80','1-65536','1-2-3','0-1']:
  p,c=run('invalid range '+value,'ufw','2\n'+value+'\n',2);assert not c
 p,c=run('default protocol both','ufw','1\n443\n\nyes\n');assert c=='ufw prepend allow 443/tcp\nufw prepend allow 443/udp\n'
 p,c=run('invalid protocol','ufw','1\n80\n4\n',2);assert not c
 p,c=run('EOF cancels','ufw','1\n80\n1\n');assert not c
 p,c=run('conflicting managers','conflict','',1);assert not c
 p,c=run('inactive managers','none','',1);assert not c and 'nftables/iptables' in p.stderr
 p,c=run('firewalld single active zone','fire','1\n443\n3\nyes\n');assert c=='fire --zone=public --add-port=443/tcp\nfire --permanent --zone=public --add-port=443/tcp\nfire --zone=public --add-port=443/udp\nfire --permanent --zone=public --add-port=443/udp\n'
 p,c=run('firewalld multi zone selection','fire','2\n2\n8000-8010\n1\nyes\n',zones='public\n  interfaces: eth0\ninternal\n  interfaces: eth1\n');assert '--zone=internal --add-port=8000-8010/tcp' in c
 p,c=run('firewalld no active zone','fire','',1,zones='');assert not c
 p,c=run('firewalld permanent failure','fire','1\n443\n1\nyes\n',1,fail='permanent');assert '运行时规则已生效' in p.stderr and '规则已添加' not in p.stdout
 p,c=run('ufw second protocol failure','ufw','1\n443\n3\nyes\n',1,fail='udp');assert '可能已生效' in p.stderr and '规则已添加' not in p.stdout
 result={'passed':passed,'scope':'real menu function with mocked firewall/root/terminal; no host firewall changes'}
 (base/'ports-contract-result.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8');print(json.dumps(result,ensure_ascii=False))
