#!/usr/bin/env python3
"""Execute installer control-flow in a redirected filesystem with mocked OS/services/network.
This is NOT a real Linux/systemd installation test. No host users/services/ports are changed.
POSIX ownership/modes are simulated, so this test cannot prove Linux permission enforcement.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import time

ROOT = Path(__file__).resolve().parents[2]


def bashpath(path):
    text = path.resolve().as_posix()
    return '/' + text[0].lower() + text[2:] if len(text) > 1 and text[1] == ':' else text


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8', newline='\n')
    path.chmod(0o755)


FAKE_APP = r'''#!/usr/bin/env bash
set -eu
case "$1" in
 version) echo 0.3.0;;
 init)
 shift; DATA=; CADDY=; DOMAIN=
 while (($#)); do case "$1" in --data-dir) DATA=$2; shift 2;; --caddy-data) CADDY=$2; shift 2;; --management-domain) DOMAIN=$2; shift 2;; --password-stdin) shift;; *) shift 2;; esac; done
 read -r PASSWORD
 [[ ${#PASSWORD} -ge 12 && $DOMAIN != invalid ]] || { echo 'Injected CLI validation rejection' >&2; exit 1; }
 mkdir -p "$DATA" "$CADDY"; printf '{}\n' > "$DATA/config.json";;
 render) echo '{}';;
 *) exit 1;;
esac
'''

FAKE_CADDY = '#!/usr/bin/env bash\n[[ $1 == version ]] || exit 1\necho v2.11.9-enhanced-fixture\n'

STUBS = {
    'flock': r'''#!/usr/bin/env bash
# Serial isolated test invocation; advisory locking is not a Windows fixture assertion.
[[ $* == '-n 9' ]] || exit 2
''',
    'id': r'''#!/usr/bin/env bash
[[ -e "$FAKE_ROOT/account" ]]
''',
    'useradd': r'''#!/usr/bin/env bash
touch "$FAKE_ROOT/account"
''',
    'chown': r'''#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_ROOT/chown.log"
''',
    'chmod': r'''#!/usr/bin/env bash
# File modes are a contract assertion, never Windows ACL operations.
printf '%s\n' "$*" >> "$FAKE_ROOT/chmod.log"
''',
    'stat': r'''#!/usr/bin/env bash
if [[ $# == 3 && $1 == -c && $2 == %a && $3 == "$FAKE_ROOT/password" ]]; then
 printf '%s\n' "${FAKE_PASSWORD_MODE:-600}"
else
 exec /usr/bin/stat "$@"
fi
''',
    'runuser': r'''#!/usr/bin/env bash
shift 3
exec "$@"
''',
    'sleep': r'''#!/usr/bin/env bash
exit 0
''',
    'ss': r'''#!/usr/bin/env bash
[[ ${FAKE_PORT_BUSY:-0} != 1 ]] || echo 'LISTEN 127.0.0.1:80'
exit 0
''',
    'uname': r'''#!/usr/bin/env bash
[[ $1 == -m ]] || exit 1
echo x86_64
''',
    'apt-get': r'''#!/usr/bin/env bash
echo 'Unexpected package manager call in isolated fixture' >&2
exit 1
''',
    'install': r'''#!/usr/bin/env bash
set -eu
# Do not delegate to /usr/bin/install: its chmod uses unsupported Windows POSIX modes.
# Keep the arguments observable and simulate only the two forms used by these scripts.
printf '%s\n' "$*" >> "$FAKE_ROOT/install.log"
DIRECTORY=0; ARGS=()
while (($#)); do
 case "$1" in
  -d) DIRECTORY=1; shift;;
  -m|-o|-g) (($# >= 2)) || exit 2; shift 2;;
  --) shift; ARGS+=("$@"); break;;
  -*) echo "Unsupported fixture install option: $1" >&2; exit 2;;
  *) ARGS+=("$1"); shift;;
 esac
done
for path in "${ARGS[@]}"; do
 [[ $path == "$FAKE_ROOT/"* ]] || { echo 'Fixture path escaped sandbox' >&2; exit 2; }
done
if ((DIRECTORY)); then
 ((${#ARGS[@]} > 0)) || exit 2
 mkdir -p -- "${ARGS[@]}"
else
 ((${#ARGS[@]} == 2)) || exit 2
 cp -- "${ARGS[0]}" "${ARGS[1]}"
fi
''',
    'curl': r'''#!/usr/bin/env bash
OUT=; URL=
while (($#)); do case "$1" in -o) OUT=$2; shift 2;; --max-time|--retry) shift 2;; https:*|http:*) URL=$1; shift;; *) shift;; esac; done
if [[ $URL == http://localhost/https-assistant/renew || $URL == http://localhost/config/ ]]; then
 [[ -f "$FAKE_ROOT/caddy-active" ]] || exit 1
 if [[ $URL == */renew ]]; then
  ! grep -Eq 'UNREADY_CADDY=1|STOCK_CADDY=1' "$FAKE_ROOT/opt/https-assistant/bin/caddy" || exit 1
  echo '{"forceRenew":true}'
 else echo '{}'; fi
 exit 0
fi
if [[ $URL == http://127.0.0.1:9080/api/session ]]; then
 [[ -f "$FAKE_ROOT/backend-active" && ${FAKE_NOT_READY:-0} != 1 ]] || exit 1
 ! grep -q UNREADY_UPDATE=1 "$FAKE_ROOT/opt/https-assistant/bin/https-assistant"
 exit $?
fi
echo 'Unexpected network request in isolated fixture' >&2
exit 1
''',
    'systemctl': r'''#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_ROOT/systemctl.log"
case "$1" in
 cat) [[ ${FAKE_EXISTING_CADDY:-0} == 1 ]];;
 daemon-reload) exit 0;;
 enable)
 if [[ $* == *https-assistant-caddy.service* ]]; then touch "$FAKE_ROOT/caddy-active"; else touch "$FAKE_ROOT/backend-active"; fi;;
 disable)
 rm -f -- "$FAKE_ROOT/backend-active" "$FAKE_ROOT/caddy-active";;
 restart)
 if [[ $* == *https-assistant-caddy.service* ]]; then
  if grep -q BROKEN_CADDY=1 "$FAKE_ROOT/opt/https-assistant/bin/caddy"; then rm -f "$FAKE_ROOT/caddy-active"; exit 1; fi
  touch "$FAKE_ROOT/caddy-active"
 else
  if grep -q BROKEN_UPDATE=1 "$FAKE_ROOT/opt/https-assistant/bin/https-assistant"; then rm -f "$FAKE_ROOT/backend-active"; exit 1; fi
  touch "$FAKE_ROOT/backend-active"
 fi;;
 is-active)
 if [[ $* == *https-assistant-caddy.service* ]]; then test -f "$FAKE_ROOT/caddy-active"; else test -f "$FAKE_ROOT/backend-active"; fi;;
 *) echo "Unsupported fixture service call: $*" >&2; exit 1;;
esac
'''
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bash', default='bash')
    args = parser.parse_args()
    run = ROOT / '.local' / 'testing' / ('installer-contract-' + time.strftime('%Y%m%d-%H%M%S') + '-' + secrets.token_hex(3))
    run.mkdir(parents=True)
    checks = []
    result = {
        'status': 'failed', 'checks': checks,
        'scope': 'mocked Linux OS/service/network contract only; not Linux deployment',
        'permissions': 'requested modes/owners and permission rejection branch only; no native Linux enforcement',
        'run': str(run),
    }

    def check(name, condition):
        if not condition:
            raise AssertionError(name)
        checks.append(name)
        print('PASS', name, flush=True)

    def setup(name):
        sandbox = run / name
        sandbox.mkdir()
        bundle = sandbox / 'bundle'
        (bundle / 'scripts').mkdir(parents=True)
        for filename in ('install.sh', 'uninstall.sh'):
            source = (ROOT / 'scripts' / filename).read_text(encoding='utf-8')
            assert source.count('[[ $EUID == 0 ]]') == 1, 'Review fixture root-check mapping'
            assert source.count('set -Eeuo pipefail') == 1, 'Review fixture PATH injection'
            source = source.replace('[[ $EUID == 0 ]]', '[[ true ]]')
            # Git Bash startup prepends its own paths: restore the stubs after shell startup.
            source = source.replace('set -Eeuo pipefail', 'set -Eeuo pipefail\nexport PATH="$FAKE_ROOT/bin:$PATH"')
            for prefix in ('/etc/', '/run/', '/var/', '/opt/'):
                source = source.replace(prefix, bashpath(sandbox) + prefix)
            write(bundle / 'scripts' / filename, source)
        for source in (ROOT / 'scripts' / 'systemd').iterdir():
            write(bundle / 'scripts' / 'systemd' / source.name, source.read_text(encoding='utf-8'))
        write(bundle / 'https-assistant', FAKE_APP)
        write(bundle / 'caddy', FAKE_CADDY)
        write(bundle / 'licenses/Caddy-LICENSE.txt', 'Fixture Apache license\n')
        checksum(bundle)
        write(sandbox / 'etc' / 'os-release', 'ID=ubuntu\nVERSION_ID=24.04\n')
        for child in ('run/systemd/system', 'var/tmp', 'etc/systemd/system', 'bin', 'tmp'):
            (sandbox / child).mkdir(parents=True, exist_ok=True)
        for stub, text in STUBS.items():
            write(sandbox / 'bin' / stub, text)
        write(sandbox / 'password', 'a-valid-test-password\n')
        env = os.environ.copy()
        env['FAKE_ROOT'] = bashpath(sandbox)
        env['PATH'] = str(sandbox / 'bin') + os.pathsep + env['PATH']
        env['TEMP'] = env['TMP'] = str(sandbox / 'tmp')
        env['TMPDIR'] = bashpath(sandbox / 'tmp')

        def execute(label, extra=(), changes=None, uninstall=False):
            current = env.copy()
            current.update(changes or {})
            script = 'uninstall.sh' if uninstall else 'install.sh'
            command = [args.bash, bashpath(bundle / 'scripts' / script)]
            if uninstall:
                command += list(extra)
            else:
                command += ['--non-interactive', '--password-file', bashpath(sandbox / 'password'), *extra]
            completed = subprocess.run(command, cwd=ROOT, env=current, capture_output=True, text=True, encoding='utf-8', timeout=120)
            (sandbox / (label + '-output.txt')).write_text(completed.stdout + completed.stderr, encoding='utf-8')
            return completed
        return sandbox, bundle, execute

    def checksum(bundle):
        write(bundle / 'SHA256SUMS', ''.join(hashlib.sha256((bundle / n).read_bytes()).hexdigest() + '  ' + n + '\n' for n in ('https-assistant', 'caddy', 'licenses/Caddy-LICENSE.txt')))

    def state_files(box):
        state = box / 'var' / 'lib' / 'https-assistant'
        return {p.relative_to(state).as_posix(): p.read_bytes() for p in state.rglob('*') if p.is_file()}

    def no_install(box):
        return not any((box / path).exists() for path in ('account', 'opt/https-assistant', 'var/lib/https-assistant'))

    try:
        backend_unit = (ROOT / 'scripts/systemd/https-assistant.service').read_text(encoding='utf-8')
        caddy_unit = (ROOT / 'scripts/systemd/https-assistant-caddy.service').read_text(encoding='utf-8')
        writable_paths = [path for line in backend_unit.splitlines() if line.startswith('ReadWritePaths=') for path in line.split('=', 1)[1].split()]
        check('backend unit does not bind-mount Caddy runtime directory (static)', '/var/lib/https-assistant' in writable_paths and all('/run/https-assistant' not in path for path in writable_paths))
        check('Caddy unit preserves its runtime directory across restart (static)', 'RuntimeDirectory=https-assistant' in caddy_unit.splitlines() and 'RuntimeDirectoryPreserve=restart' in caddy_unit.splitlines())
        result['sourceSHA256'] = {path: hashlib.sha256((ROOT / path).read_bytes()).hexdigest() for path in ('scripts/install.sh', 'scripts/uninstall.sh', 'scripts/systemd/https-assistant.service', 'scripts/systemd/https-assistant-caddy.service', 'tests/integration/installer_contract.py')}
        box, bundle, execute = setup('bundle-integrity')
        write(bundle / 'caddy', FAKE_CADDY + '# tampered\n')
        output = execute('tampered-caddy')
        check('Caddy checksum mismatch rejects before persistent changes', output.returncode != 0 and 'Caddy checksum mismatch' in output.stderr and no_install(box))
        checksum(bundle)
        (bundle / 'licenses/Caddy-LICENSE.txt').unlink()
        output = execute('missing-license')
        check('missing bundled Caddy license rejects before persistent changes', output.returncode != 0 and 'licenses missing' in output.stderr and no_install(box))
        box, bundle, execute = setup('invalid-input')
        write(box / 'password', 'short\n')
        output = execute('invalid-password')
        check('CLI input rejection occurs before persistent account/install creation', output.returncode != 0 and 'Injected CLI validation rejection' in output.stderr and no_install(box))
        check('failed preflight removes its temporary installation directory', not list((box / 'var' / 'tmp').iterdir()))
        write(box / 'password', 'a-valid-test-password\n')
        output = execute('invalid-domain', ['--management-domain', 'invalid'])
        check('invalid management domain remains retryable without persistent state', output.returncode != 0 and 'Injected CLI validation rejection' in output.stderr and no_install(box))
        output = execute('unsafe-password-mode', changes={'FAKE_PASSWORD_MODE': '644'})
        check('password-file permission check rejects group/world access', output.returncode != 0 and 'permissions must be 600' in output.stderr and no_install(box))
        output = execute('corrected-install')
        check('corrected input can retry and finish installation', output.returncode == 0 and (box / 'backend-active').exists() and (box / 'caddy-active').exists())
        check('fresh install includes bundled gateway and license', (box / 'opt/https-assistant/bin/caddy').read_bytes() == (bundle / 'caddy').read_bytes() and (box / 'opt/https-assistant/licenses/Caddy-LICENSE.txt').read_bytes() == (bundle / 'licenses/Caddy-LICENSE.txt').read_bytes())
        install_log = (box / 'install.log').read_text(encoding='utf-8')
        check('private data and account-owned directory modes are requested', '-d -m 0700 -o https-assistant -g https-assistant' in install_log and '-d -m 0750 -o https-assistant -g https-assistant' in install_log and '0600 ' in (box / 'chmod.log').read_text(encoding='utf-8'))
        binary = box / 'opt' / 'https-assistant' / 'bin' / 'https-assistant'
        existing = binary.read_bytes()
        output = execute('repeat-install')
        check('repeat installation refuses existing state', output.returncode != 0 and 'Existing installation found' in output.stderr and binary.read_bytes() == existing)
        write(box / 'var/lib/https-assistant/data/preserved-site', 'keep-sites-and-secrets\n')
        write(box / 'var/lib/https-assistant/caddy/preserved-certificate', 'test-certificate-state\n')
        before = state_files(box)
        caddy_before = (box / 'opt/https-assistant/bin/caddy').read_bytes()
        write(bundle / 'https-assistant', FAKE_APP + '\n# SUCCESSFUL_UPDATE=1\n')
        write(bundle / 'caddy', FAKE_CADDY + '\n# SUCCESSFUL_CADDY_UPDATE=1\n')
        checksum(bundle)
        output = execute('successful-update', ['--update'])
        check('successful update replaces both binaries and preserves data and certificates', output.returncode == 0 and binary.read_bytes() == (bundle / 'https-assistant').read_bytes() and state_files(box) == before and (box / 'opt/https-assistant/bin/caddy').read_bytes() == (bundle / 'caddy').read_bytes() != caddy_before)
        caddy_before = (box / 'opt/https-assistant/bin/caddy').read_bytes()
        existing = binary.read_bytes()
        write(bundle / 'https-assistant', FAKE_APP + '\n# BROKEN_UPDATE=1\n')
        checksum(bundle)
        output = execute('restart-failed-update', ['--update'])
        check('failed update restores previous binary and restarts it', output.returncode != 0 and 'Update failed; previous assistant and Caddy binaries restored' in output.stderr and binary.read_bytes() == existing and (box / 'opt/https-assistant/bin/caddy').read_bytes() == caddy_before and (box / 'backend-active').exists() and (box / 'caddy-active').exists() and 'gateway=1 backend=1' in output.stderr and state_files(box) == before)
        write(bundle / 'https-assistant', FAKE_APP + '\n# UNREADY_UPDATE=1\n')
        checksum(bundle)
        output = execute('unready-update', ['--update'])
        check('active but HTTP-unready update restores previous working binary', output.returncode != 0 and 'Update failed; previous assistant and Caddy binaries restored' in output.stderr and binary.read_bytes() == existing and (box / 'opt/https-assistant/bin/caddy').read_bytes() == caddy_before and (box / 'backend-active').exists() and (box / 'caddy-active').exists() and 'gateway=1 backend=1' in output.stderr and state_files(box) == before)
        for marker in ('BROKEN_CADDY=1', 'UNREADY_CADDY=1'):
            write(bundle / 'https-assistant', FAKE_APP + '\n# NEXT_APP=1\n')
            write(bundle / 'caddy', FAKE_CADDY + '\n# ' + marker + '\n')
            checksum(bundle)
            output = execute(marker.split('=')[0].lower(), ['--update'])
            check(marker + ' rolls back both binaries and restores health', output.returncode != 0 and binary.read_bytes() == existing and (box / 'opt/https-assistant/bin/caddy').read_bytes() == caddy_before and 'gateway=1 backend=1' in output.stderr and state_files(box) == before)
        # Previous releases used stock Caddy: rollback health must use config, not enhanced capability.
        write(box / 'opt/https-assistant/bin/caddy', FAKE_CADDY + '\n# STOCK_CADDY=1\n')
        stock_before = (box / 'opt/https-assistant/bin/caddy').read_bytes()
        output = execute('stock-caddy-rollback', ['--update'])
        check('failed enhanced upgrade restores healthy stock gateway without requiring renew endpoint', output.returncode != 0 and 'gateway=1 backend=1' in output.stderr and binary.read_bytes() == existing and (box / 'opt/https-assistant/bin/caddy').read_bytes() == stock_before and state_files(box) == before)
        write(box / 'other-project' / 'database', 'unrelated-business-data\n')
        other_before = (box / 'other-project' / 'database').read_bytes()
        output = execute('unconfirmed-uninstall', uninstall=True)
        check('uninstall requires explicit confirmation', output.returncode != 0 and binary.exists() and (box / 'backend-active').exists())
        output = execute('confirmed-uninstall', ['--confirm'], uninstall=True)
        check('uninstall removes managed services and binaries only', output.returncode == 0 and not binary.exists() and not (box / 'opt/https-assistant/bin/caddy').exists() and not (box / 'backend-active').exists() and not (box / 'caddy-active').exists() and not (box / 'etc/systemd/system/https-assistant.service').exists() and not (box / 'etc/systemd/system/https-assistant-caddy.service').exists())
        check('uninstall preserves data certificates account and other projects', state_files(box) == before and (box / 'account').exists() and (box / 'other-project' / 'database').read_bytes() == other_before)
        box, _, execute = setup('not-ready')
        output = execute('install-not-ready', changes={'FAKE_NOT_READY': '1'})
        check('startup HTTP readiness failure is reported with retained data', output.returncode != 0 and (box / 'var/lib/https-assistant/data/config.json').exists() and 'HTTP did not become ready' in output.stderr)
        box, _, execute = setup('occupied')
        output = execute('occupied-port', changes={'FAKE_PORT_BUSY': '1'})
        check('occupied gateway port rejects without creating account/state', output.returncode != 0 and 'already occupied' in output.stderr and no_install(box))
        box, _, execute = setup('other-caddy')
        output = execute('existing-caddy', changes={'FAKE_EXISTING_CADDY': '1'})
        check('existing Caddy service is not adopted or replaced', output.returncode != 0 and 'does not take it over' in output.stderr and no_install(box))
        result['status'] = 'passed'
    except Exception as exc:
        result['error'] = str(exc)
        raise
    finally:
        (run / 'result.json').write_text(json.dumps(result, indent=2), encoding='utf-8')
        print('Evidence:', run / 'result.json', flush=True)


if __name__ == '__main__':
    main()