#!/usr/bin/env python3
"""Build small, source-clean release bundles. No Caddy credentials or local state included."""
import argparse
import hashlib
import datetime
import json
import io
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import zipfile
import importlib.util
spec = importlib.util.spec_from_file_location("caddy_builder", Path(__file__).with_name("build-caddy.py"))
caddy_builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(caddy_builder)

ROOT = Path(__file__).resolve().parents[1]

def run(args, env):
    subprocess.run(args, cwd=ROOT, env=env, check=True)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--go', default='go')
    parser.add_argument('--output', type=Path, default=ROOT / 'dist')
    parser.add_argument('--targets', default='linux-amd64,linux-arm64,windows-amd64')
    parser.add_argument('--require-clean', action='store_true', help='Release gate: require a committed clean Git tree')
    args = parser.parse_args()
    env = os.environ.copy()
    scratch = ROOT / '.local' / 'packaging'
    for key, child in [('GOCACHE', 'go-build'), ('GOMODCACHE', 'go-mod'), ('GOTMPDIR', 'tmp'), ('TEMP', 'tmp'), ('TMP', 'tmp')]:
        directory = (ROOT / '.local' / 'cache' / child) if key in ('GOCACHE', 'GOMODCACHE') else scratch / child
        directory.mkdir(parents=True, exist_ok=True)
        env[key] = str(directory)
    env['CGO_ENABLED'] = '0'
    try:
        source_commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True, stderr=subprocess.DEVNULL).strip()
        dirty = bool(subprocess.check_output(['git', 'status', '--porcelain'], cwd=ROOT, text=True))
    except (subprocess.CalledProcessError, FileNotFoundError):
        source_commit, dirty = 'uncommitted', True
    if args.require_clean and dirty:
        raise RuntimeError('Commit reviewed sources before final release packaging')
    build_info = {'version': None, 'sourceCommit': source_commit, 'sourceTreeDirty': dirty, 'builtAtUTC': datetime.datetime.now(datetime.timezone.utc).isoformat()}
    env.pop('GOOS', None)
    env.pop('GOARCH', None)
    run([args.go, 'test', './...'], env)
    version = subprocess.check_output([args.go, 'run', '.', 'version'], cwd=ROOT, env=env, text=True).strip()
    if not version or any(c not in '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-' for c in version):
        raise RuntimeError('Unexpected version output')
    build_info['version'] = version
    build_info['goVersion'] = subprocess.check_output([args.go, 'version'], cwd=ROOT, env=env, text=True).strip()
    args.output.mkdir(parents=True, exist_ok=True)
    checksums = []
    caddy_source, caddy_info, caddy_work = caddy_builder.prepare(args.go, env, scratch)
    build_info["caddy"] = caddy_info
    for target in args.targets.split(','):
        if target not in ('linux-amd64', 'linux-arm64', 'windows-amd64'):
            raise ValueError('Unsupported target: ' + target)
        goos, goarch = target.split('-')
        name = 'https-deploy-assistant-' + version + '-' + target
        with tempfile.TemporaryDirectory(prefix='bundle-', dir=scratch) as tmp:
            bundle = Path(tmp) / name
            bundle.mkdir()
            binary_name = 'https-assistant.exe' if goos == 'windows' else 'https-assistant'
            buildenv = dict(env, GOOS=goos, GOARCH=goarch)
            run([args.go, 'build', '-trimpath', '-ldflags=-s -w', '-o', str(bundle / binary_name), '.'], buildenv)
            caddy_builder.build(args.go, buildenv, caddy_source, bundle / ('caddy.exe' if goos == 'windows' else 'caddy'), bundle / 'licenses')
            for folder in ('docs', 'scripts'):
                shutil.copytree(ROOT / folder, bundle / folder, ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
            for filename in ('README.md', 'API.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md', 'CADDY-EXTENSION.md', 'GO-V3-API.md'):
                if (ROOT / filename).is_file():
                    shutil.copy2(ROOT / filename, bundle / filename)
            (bundle / 'BUILD-INFO.json').write_text(json.dumps(dict(build_info, target=target), indent=2) + '\n', encoding='utf-8')
            files = sorted(p for p in bundle.rglob('*') if p.is_file())
            sums = ''.join(hashlib.sha256(p.read_bytes()).hexdigest() + '  ' + p.relative_to(bundle).as_posix() + '\n' for p in files)
            (bundle / 'SHA256SUMS').write_text(sums, encoding='utf-8')
            if goos == 'windows':
                artifact = args.output / (name + '.zip')
                with zipfile.ZipFile(artifact, 'w', zipfile.ZIP_DEFLATED) as archive:
                    for p in sorted(bundle.rglob('*')):
                        if p.is_file(): archive.write(p, p.relative_to(bundle.parent))
            else:
                artifact = args.output / (name + '.tar.gz')
                def modes(info):
                    info.uid = info.gid = 0
                    info.uname = info.gname = 'root'
                    info.mode = 0o755 if info.isdir() or info.name.endswith(('/https-assistant', '/caddy')) or info.name.endswith('.sh') else 0o644
                    return info
                with tarfile.open(artifact, 'w:gz') as archive:
                    archive.add(bundle, arcname=name, filter=modes)
            checksum = hashlib.sha256(artifact.read_bytes()).hexdigest()
            checksums.append(checksum + '  ' + artifact.name + '\n')
            print(artifact, 'bytes=' + str(artifact.stat().st_size), 'sha256=' + checksum)
    shutil.rmtree(caddy_work)
    # Explicit source allowlist: excludes .git/.local/dist and every runtime key/database/backup.
    source_name = 'https-deploy-assistant-' + version + '-source'
    source_files = list(ROOT.glob('*.go'))
    for filename in ('go.mod', 'go.sum', 'package.json', 'package-lock.json', 'wrangler.jsonc', '.dev.vars.example', '.env.example', '.gitignore', 'README.md', 'API.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md', 'CADDY-EXTENSION.md', 'GO-V3-API.md'):
        if (ROOT / filename).is_file(): source_files.append(ROOT / filename)
    for folder in ('web', 'docs', 'scripts', 'tests', '.github', 'providers', 'cloudflare', 'caddy-extension'):
        if (ROOT / folder).is_dir():
            source_files.extend(p for p in (ROOT / folder).rglob('*') if p.is_file() and not any(part in ('__pycache__', 'node_modules', '.wrangler', '.local', 'dist', '.git', 'coverage') for part in p.relative_to(ROOT).parts) and p.suffix not in ('.pyc', '.db', '.sqlite', '.key', '.pem') and (not p.name.startswith(('.env', '.dev.vars')) or p.relative_to(ROOT).as_posix() in ('cloudflare/.dev.vars.example', 'cloudflare/.env.example')))
    source_artifact = args.output / (source_name + '.tar.gz')
    with tarfile.open(source_artifact, 'w:gz') as archive:
        metadata = (json.dumps(dict(build_info, target='source'), indent=2) + '\n').encode()
        info = tarfile.TarInfo(source_name + '/BUILD-INFO.json'); info.size = len(metadata); info.mode = 0o644
        archive.addfile(info, io.BytesIO(metadata))
        for path in sorted(set(source_files)):
            info = archive.gettarinfo(str(path), arcname=source_name + '/' + path.relative_to(ROOT).as_posix())
            info.uid = info.gid = 0; info.uname = info.gname = 'root'
            info.mode = 0o755 if path.suffix == '.sh' else 0o644
            with path.open('rb') as content: archive.addfile(info, content)
    checksum = hashlib.sha256(source_artifact.read_bytes()).hexdigest()
    checksums.append(checksum + '  ' + source_artifact.name + '\n')
    print(source_artifact, 'bytes=' + str(source_artifact.stat().st_size), 'sha256=' + checksum)
    (args.output / 'SHA256SUMS').write_text(''.join(checksums), encoding='utf-8')

if __name__ == '__main__':
    main()
