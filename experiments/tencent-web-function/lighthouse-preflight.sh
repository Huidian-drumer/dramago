#!/bin/sh
# Read-only host checks. Do not dump environment variables, process arguments,
# cloud metadata, credentials, shell history or application configuration.
set -eu
printf 'DRAMAGO_PREFLIGHT=read_only\n'
printf 'ARCH=%s\n' "$(uname -m)"
if [ -r /etc/os-release ]; then
  awk -F= '/^(ID|VERSION_ID)=/ {gsub(/"/, "", $2); print "OS_" $1 "=" $2}' /etc/os-release
fi
if command -v node >/dev/null 2>&1; then
  printf 'NODE_VERSION=%s\n' "$(node --version)"
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); console.log("NODE_COMPATIBLE="+(a>20||(a===20&&b>=19)));'
else
  printf 'NODE_VERSION=missing\nNODE_COMPATIBLE=false\n'
fi
for command_name in systemctl curl python3 nginx unzip; do
  if command -v "$command_name" >/dev/null 2>&1; then
    printf 'HAS_%s=true\n' "$command_name"
  else
    printf 'HAS_%s=false\n' "$command_name"
  fi
done
if command -v ss >/dev/null 2>&1; then
  for port_number in 80 443 9000; do
    port_count=$(ss -H -lnt "sport = :$port_number" | wc -l | tr -d ' ')
    if [ "$port_count" -gt 0 ]; then
      printf 'PORT_%s=occupied\n' "$port_number"
    else
      printf 'PORT_%s=available\n' "$port_number"
    fi
  done
fi
printf 'ROOT_DISK_AVAILABLE_KB=%s\n' "$(df -Pk / | awk 'NR==2 {print $4}')"
printf 'PUBLIC_DEPLOYMENT_PERFORMED=false\n'
