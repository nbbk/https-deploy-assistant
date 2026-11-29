#!/usr/bin/env python3
"""Build the reviewed Caddy extension from pinned upstream sources."""
import argparse, hashlib, json, os, shutil, subprocess, tempfile, zipfile
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
MODULE = "github.com/caddyserver/caddy/v2@v2.11.9"
SUM = "h1:bhZtcRKQOq0fuLvEgCdPYvUxXyGn9kzjG4lh2332DTE="
ZIP_SHA = "fdac2c0901e3e4064bf1da1558f9860cd175eecdf7179b17611d820008268e9b"

def prepare(go, env, scratch):
    pin = json.loads(subprocess.check_output([go, "mod", "download", "-json", MODULE], cwd=ROOT, env=env, text=True,encoding="utf-8"))
    archive = Path(pin["Zip"])
    if pin.get("Sum") != SUM or hashlib.sha256(archive.read_bytes()).hexdigest() != ZIP_SHA:
        raise RuntimeError("Caddy upstream module checksum mismatch")
    work = Path(tempfile.mkdtemp(prefix="caddy-source-", dir=scratch))
    with zipfile.ZipFile(archive) as z:
        for item in z.infolist():
            path = Path(item.filename)
            if path.is_absolute() or ".." in path.parts: raise RuntimeError("Invalid source path")
        z.extractall(work)
    source = work / MODULE
    patch = ROOT / "caddy-extension/https_assistant_renew.go.txt"
    shutil.copyfile(patch, source / "modules/caddytls/https_assistant_renew.go")
    metadata = {"module":MODULE,"moduleSum":SUM,"moduleZipSha256":ZIP_SHA,"extensionSha256":hashlib.sha256(patch.read_bytes()).hexdigest(),"certMagic":"v0.25.6"}
    return source, metadata, work

def build(go, env, source, output, licenses):
    version = "v2.11.9-https-assistant" if (source/"modules/caddytls/https_assistant_renew.go").is_file() else "v2.11.9"
    subprocess.run([go,"build","-trimpath","-buildvcs=false","-ldflags=-s -w -X github.com/caddyserver/caddy/v2.CustomVersion="+version,"-o",str(output),"./cmd/caddy"], cwd=source, env=env, check=True)
    # Collect license/notice texts from modules actually linked into this binary.
    raw = subprocess.check_output([go,"list","-deps","-json","./cmd/caddy"],cwd=source,env=env,text=True,encoding="utf-8")
    decoder=json.JSONDecoder(); modules={}
    while raw.strip():
        raw=raw.lstrip(); value,end=decoder.raw_decode(raw); raw=raw[end:]
        mod=value.get("Module",{}); mod=mod.get("Replace",mod)
        if mod.get("Dir"): modules[mod["Dir"]]=mod.get("Path","caddy")
    goroot=subprocess.check_output([go,"env","GOROOT"],env=env,text=True,encoding="utf-8").strip()
    modules[goroot]="go-runtime"
    licenses.mkdir(parents=True,exist_ok=True)
    for directory,name in modules.items():
        target=licenses/name.replace("/","_").replace(":","_")
        for p in Path(directory).iterdir():
            if p.is_file() and p.name.lower().startswith(("license","copying","notice","copyright")):
                target.mkdir(parents=True,exist_ok=True)
                dest=target/p.name
                if dest.exists(): dest.chmod(0o644)
                shutil.copyfile(p,dest)
                dest.chmod(0o644)
    dest=licenses/"Caddy-LICENSE.txt"
    if dest.exists(): dest.chmod(0o644)
    shutil.copyfile(source/"LICENSE",dest)
    dest.chmod(0o644)

if __name__ == "__main__":
    p=argparse.ArgumentParser(); p.add_argument("--go",default="go"); p.add_argument("--output",type=Path,required=True)
    p.add_argument("--stock-test-output",type=Path,help="CI only: also compile unmodified upstream for upgrade/rollback tests")
    a=p.parse_args(); env=os.environ.copy(); scratch=ROOT/".local/packaging"; scratch.mkdir(parents=True,exist_ok=True)
    for key,child in [("GOCACHE","go-build"),("GOMODCACHE","go-mod"),("GOTMPDIR","tmp"),("TEMP","tmp"),("TMP","tmp")]:
        d=ROOT/".local/cache"/child; d.mkdir(parents=True,exist_ok=True); env[key]=str(d)
    env["CGO_ENABLED"]="0"; src,meta,work=prepare(a.go,env,scratch)
    try:
        a.output.parent.mkdir(parents=True,exist_ok=True); build(a.go,env,src,a.output.resolve(),a.output.parent/"licenses")
        print(json.dumps(meta))
        if a.stock_test_output:
            (src/"modules/caddytls/https_assistant_renew.go").unlink()
            a.stock_test_output.parent.mkdir(parents=True,exist_ok=True)
            build(a.go,env,src,a.stock_test_output.resolve(),a.stock_test_output.parent/"licenses")
    finally: shutil.rmtree(work)
