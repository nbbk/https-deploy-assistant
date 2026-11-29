"""Run bootstrap download/checksum/action branches with isolated Git Bash transports."""
import hashlib,json,os,pathlib,subprocess,tarfile,tempfile
R=pathlib.Path(__file__).resolve().parents[2]
base=R/'.local'/'bootstrap-contract'; base.mkdir(parents=True,exist_ok=True)
bash=os.environ.get('BASH_EXE',r'C:\Program Files\Git\bin\bash.exe')
with tempfile.TemporaryDirectory(dir=base) as td:
 d=pathlib.Path(td); b=d/'bin'; b.mkdir(); name='https-deploy-assistant-0.2.0-linux-amd64'
 folder=d/name/'scripts'; folder.mkdir(parents=True)
 (folder/'install.sh').write_text('#!/bin/bash\nprintf "%s\\n" "$@" > "$FIXTURE/action"\necho called >> "$FIXTURE/action"\n',encoding='utf-8')
 archive=d/'asset.tar.gz'
 with tarfile.open(archive,'w:gz') as t:t.add(d/name,arcname=name)
 checksum=hashlib.sha256(archive.read_bytes()).hexdigest()
 (d/'sums').write_text(checksum+'  '+name+'.tar.gz\n')
 (b/'uname').write_text('#!/bin/bash\nif [[ $1 == -s ]]; then echo Linux; else echo x86_64; fi\n',encoding='utf-8')
 (b/'curl').write_text('#!/bin/bash\nwhile (($#)); do case "$1" in -o) out=$2; shift 2;; https://*) url=$1; shift;; *) shift;; esac; done\ncase "$url" in */SHA256SUMS) cp "$FIXTURE/sums" "$out";; *.tar.gz) cp "$FIXTURE/asset.tar.gz" "$out";; *) exit 9;; esac\n',encoding='utf-8')
 script=(R/'scripts/bootstrap.sh').read_text(encoding='utf-8').replace('set -Eeuo pipefail','set -Eeuo pipefail\nexport PATH="$FIXTURE/bin:$PATH"').replace('[[ $EUID == 0 ]]','[[ 0 == 0 ]]')
 (d/'bootstrap.sh').write_text(script,encoding='utf-8',newline='\n')
 pos=d.as_posix(); pos='/'+pos[0].lower()+pos[2:]
 env=dict(os.environ,FIXTURE=pos,TMPDIR=pos,TEMP=str(d),TMP=str(d))
 passed=[]
 def run(args):return subprocess.run([bash,pos+'/bootstrap.sh',*args],env=env,text=True,capture_output=True)
 for mode in ['install','update']:
  p=run([mode,'--','--email','admin@example.com']); assert p.returncode==0,p.stderr
  a=(d/'action').read_text(); assert '--email' in a and 'called' in a
  if mode=='update':assert '--update' in a
  passed.append(mode+' verified package dispatch')
 # Force the missing-dependency branch while preserving the actual os-release read.
 (d/'os-release').write_text('ID=ubuntu\nVERSION_ID=24.04\nVERSION="24.04.1 LTS"\n')
 (b/'apt-get').write_text('#!/bin/bash\nexit 0\n',encoding='utf-8')
 dep_script=script.replace('if ! command -v curl >/dev/null || ! command -v sha256sum >/dev/null; then','if true; then').replace('/etc/os-release',pos+'/os-release')
 (d/'bootstrap.sh').write_text(dep_script,encoding='utf-8',newline='\n')
 original_curl=(b/'curl').read_text(encoding='utf-8')
 (b/'curl').write_text(original_curl.replace('case "$url" in','[[ "$url" == *"/v0.2.0/"* ]] || exit 12\ncase "$url" in'),encoding='utf-8')
 p=run(['install']); assert p.returncode==0,p.stderr
 passed.append('dependency bootstrap preserves release version after os-release')
 (d/'bootstrap.sh').write_text(script,encoding='utf-8',newline='\n')
 (b/'curl').write_text(original_curl,encoding='utf-8')
 (d/'action').unlink(); (d/'sums').write_text('0'*64+'  '+name+'.tar.gz\n')
 p=run(['install']); assert p.returncode!=0 and not (d/'action').exists(); passed.append('checksum mismatch prevents execution')
 p=run(['--repo','bad/../escape','install']); assert p.returncode==2; passed.append('repository traversal rejected')
 p=run(['--version','../../bad','install']); assert p.returncode==2; passed.append('version traversal rejected')
 result={'passed':passed,'scope':'real bootstrap script with simulated Linux/root/network only; not OS install'}
 (base/'result.json').write_text(json.dumps(result,indent=2),encoding='utf-8'); print(json.dumps(result))
