#!/bin/bash
# Install only the already verified preview archive. No public listener, DNS,
# firewall change, model credential, package manager or existing-app migration.
set -euo pipefail
test "$(id -u)" = 0 || { printf 'ROOT_EXECUTION_REQUIRED\n'; exit 1; }
archive=/root/tencent-web-function-iwEVsn.zip
release=/opt/dramago/releases/web-318ce9a0aeb3
unit=/etc/systemd/system/dramago-preview.service
printf '318ce9a0aeb31f459f62180f8b62409071216c6f594c4d8f0e0504edbbca8c70  %s\n' "$archive" | sha256sum --check --status
test ! -e "$release" || { printf 'RELEASE_ALREADY_EXISTS_STOP\n'; exit 1; }
test ! -e "$unit" || { printf 'SERVICE_ALREADY_EXISTS_STOP\n'; exit 1; }
drama_node=$(command -v node)
case "$drama_node" in /usr/bin/node|/usr/local/bin/node|/bin/node) ;; *) printf 'SYSTEM_NODE_PATH_REQUIRED\n'; exit 1;; esac
"$drama_node" -e 'const [a,b]=process.versions.node.split(".").map(Number);if(!(a>20||(a===20&&b>=19)))process.exit(1);'
if ss -H -lnt 'sport = :9000' | grep -q .; then printf 'PORT_9000_IN_USE_STOP\n'; exit 1; fi
python3 - "$archive" "$release" "$unit" "$drama_node" <<'PY'
import os, stat, sys, zipfile
from pathlib import Path, PurePosixPath
archive, release, unit, node = sys.argv[1:]
base = Path('/opt/dramago')
if base.resolve() != base:
    raise SystemExit('UNEXPECTED_BASE_SYMLINK')
os.umask(0o022)
with zipfile.ZipFile(archive) as source:
    entries = source.infolist()
    if len(entries) != 25 or len({entry.filename for entry in entries}) != 25:
        raise SystemExit('UNEXPECTED_ARCHIVE_FILES')
    if sum(entry.file_size for entry in entries) > 10_000_000 or source.testzip() is not None:
        raise SystemExit('ARCHIVE_VALIDATION_FAILED')
    for entry in entries:
        name = PurePosixPath(entry.filename)
        if name.is_absolute() or '..' in name.parts or '\\' in entry.filename or entry.is_dir() or stat.S_ISLNK(entry.external_attr >> 16):
            raise SystemExit('UNSAFE_ARCHIVE_ENTRY')
    parent = base / 'releases'
    parent.mkdir(parents=True, exist_ok=True)
    if parent.resolve() != parent:
        raise SystemExit('UNEXPECTED_RELEASE_SYMLINK')
    destination = Path(release)
    destination.mkdir()
    for entry in entries:
        target = destination.joinpath(*PurePosixPath(entry.filename).parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('xb') as output:
            output.write(source.read(entry))
        target.chmod(0o755 if entry.filename == 'scf_bootstrap' else 0o644)
service = f'''[Unit]
Description=DramaGo isolated synthetic preview
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=3

[Service]
Type=simple
DynamicUser=yes
WorkingDirectory={release}
ExecStart={node} {release}/server.mjs
Environment=NODE_ENV=production
Environment=DRAMAGO_PUBLIC_ORIGIN=https://dramago.cc
Environment=DRAMAGO_PROVIDER_EXECUTION_MODE=preview_mock
Environment=DRAMAGO_BIND_HOST=127.0.0.1
Environment=PORT=9000
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet=
AmbientCapabilities=
MemoryMax=512M
TasksMax=128
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
'''
with open(unit, 'x', encoding='utf-8') as output:
    output.write(service)
print('ARCHIVE_SHA256_VERIFIED=true')
print('PRIVATE_RELEASE_PREPARED=true')
PY
systemd-analyze verify "$unit"
systemctl daemon-reload
trap 'systemctl stop dramago-preview.service' ERR
systemctl start dramago-preview.service
python3 - <<'PY'
import json, time, urllib.error, urllib.request
origin = 'http://127.0.0.1:9000'
for attempt in range(20):
    try:
        with urllib.request.urlopen(origin+'/', timeout=2) as response:
            body = response.read().decode('utf-8')
            assert response.status == 200
            assert "transportProfile:'web_function'" in body
        break
    except (OSError, AssertionError):
        if attempt == 19:
            raise SystemExit('LOCAL_STARTUP_CHECK_FAILED')
        time.sleep(0.25)
for route, expected in [('/server.mjs',404),('/.env',404),('/api/session',405)]:
    try:
        urllib.request.urlopen(origin+route, timeout=2)
        raise SystemExit('PRIVATE_HTTP_GUARD_FAILED')
    except urllib.error.HTTPError as error:
        assert error.code == expected
request = urllib.request.Request(origin+'/api/session', data=b'{}', headers={
    'Origin':'https://dramago.cc','Sec-Fetch-Site':'same-origin','Content-Type':'application/json'})
try:
    urllib.request.urlopen(request, timeout=2)
    raise SystemExit('ANONYMOUS_AUTH_GUARD_FAILED')
except urllib.error.HTTPError as error:
    assert error.code == 401
print(json.dumps({'local_http_checks':5,'pass':True,'real_model_calls':0,'publicly_exposed':False}))
PY
systemctl enable dramago-preview.service >/dev/null
trap - ERR
systemctl is-active dramago-preview.service
printf 'BIND=127.0.0.1:9000\nMODE=preview_mock\nPUBLIC_DEPLOYMENT_PERFORMED=false\n'
