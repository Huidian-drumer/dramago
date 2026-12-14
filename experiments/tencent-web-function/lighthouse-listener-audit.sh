#!/bin/bash
# Read-only listener/service inventory. Never print process arguments,
# environment, application configuration, request headers or application logs.
set -euo pipefail
printf 'DRAMAGO_LISTENER_AUDIT=read_only\n'
python3 - <<'PY'
import json, os, re, subprocess
from pathlib import Path
for port in [80,443,9000]:
    result=subprocess.run(['ss','-H','-lntp',f'sport = :{port}'],capture_output=True,text=True,check=True)
    listeners=[]
    for row in result.stdout.splitlines():
        fields=row.split()
        processes=[]
        for pid_text in set(re.findall(r'pid=(\d+)',row)):
            pid=int(pid_text)
            try:
                executable=Path(os.readlink(f'/proc/{pid}/exe')).name
                cgroup=Path(f'/proc/{pid}/cgroup').read_text()
                units=sorted(set(re.findall(r'(?:^|/)([A-Za-z0-9_.@-]+\.service)(?:/|$)',cgroup,re.M)))
                processes.append({'pid':pid,'executable_basename':executable,'service_units':units})
            except (OSError,PermissionError):
                processes.append({'pid':pid,'identity':'unavailable'})
        listeners.append({'local_address':fields[3] if len(fields)>3 else 'unknown','processes':processes})
    print(json.dumps({'port':port,'listeners':listeners}))
PY
systemctl show dramago-preview.service --property=ActiveState,SubState,DynamicUser,NoNewPrivileges,ProtectSystem,ProtectHome,PrivateTmp,MemoryMax,TasksMax
printf 'PUBLIC_DEPLOYMENT_PERFORMED=false\n'
