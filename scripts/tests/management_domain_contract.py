"""Maintenance wrapper lifecycle tests; systemctl/runuser are isolated fixtures."""
import json,os,pathlib,subprocess,tempfile
R=pathlib.Path(__file__).resolve().parents[2]
base=R/'.local'/'management-domain';base.mkdir(parents=True,exist_ok=True)
bash=os.environ.get('BASH_EXE',r'C:\Program Files\Git\bin\bash.exe')
with tempfile.TemporaryDirectory(dir=base) as td:
 d=pathlib.Path(td); b=d/'bin';b.mkdir()
 pos=d.as_posix()
 if os.name=='nt':pos='/'+pos[0].lower()+pos[2:]
 script=(R/'scripts/bootstrap.sh').read_text(encoding='utf-8').replace('[[ $EUID == 0 ]]','[[ 0 == 0 ]]').replace('/opt/https-assistant/bin/https-assistant',pos+'/app').replace('/var/lib/https-assistant/data',pos+'/data').replace('/run/https-assistant-install.lock',pos+'/install.lock')
 script=script.replace('set -Eeuo pipefail','set -Eeuo pipefail\nexport PATH="$FIXTURE/bin:$PATH"')
 (d/'bootstrap').write_text(script,encoding='utf-8',newline='\n');(d/'data').mkdir();(d/'data/config.json').write_text('{}')
 fixtures={'app':'echo "${VERSION_FIXTURE:-0.3.2}"','uname':'if [[ $1 == -s ]]; then echo Linux; else echo x86_64; fi','systemctl':'echo "$*" >> "$FIXTURE/calls"; [[ $1 != stop || ${FAIL_STOP:-0} == 0 ]]','runuser':'echo runuser >> "$FIXTURE/calls"; if [[ ${SIGNAL_CLI:-0} == 1 ]]; then kill -TERM "$PPID"; fi; exit "${FAIL_CLI:-0}"','curl':'exit 0'}
 if os.name=='nt':fixtures['flock']='exit 0' # Git Bash does not ship flock; real lock covered by Linux CI.
 for name,body in fixtures.items():
  p=d/'app' if name=='app' else b/name;p.write_text('#!/bin/bash\n'+body+'\n',encoding='utf-8',newline='\n');p.chmod(0o755)
 env=dict(os.environ,FIXTURE=pos,TEMP=str(d),TMP=str(d),TMPDIR=pos)
 passed=[]
 for scenario,extra in [('success',{}),('stop-failure',{'FAIL_STOP':'1'}),('cli-failure',{'FAIL_CLI':'7'}),('old-version',{'VERSION_FIXTURE':'0.3.1'}),('signal',{'SIGNAL_CLI':'1'})]:
  calls=d/'calls';calls.unlink(missing_ok=True)
  p=subprocess.run([bash,pos+'/bootstrap','domain'],env=env|extra,text=True,encoding='utf-8',capture_output=True)
  trace=calls.read_text().splitlines() if calls.exists() else []
  if scenario=='old-version':assert p.returncode!=0 and not trace and '请先运行 https update' in p.stderr,(p,trace)
  else:
   assert trace, (p.returncode,p.stdout,p.stderr)
   assert trace[0]=='stop https-assistant.service' and trace[-1]=='start https-assistant.service',trace
   assert ('runuser' in trace)==(scenario!='stop-failure'),trace
   assert (p.returncode==0)==(scenario=='success'),p
  passed.append(scenario)
 print(json.dumps({'passed':passed}));(base/'shell-result.json').write_text(json.dumps({'passed':passed}),encoding='utf-8')
