#!/bin/bash
set -eu
printf 'DRAMAGO_IPV4_INSPECTION=read_only\n'
printf 'NODE_VERSION=%s\n' "$(node --version)"
systemctl is-active dramago-preview.service || true
for port in 80 443 9000; do
  printf 'PORT_%s_IPV4\n' "$port"
  ss -H -lnt4 "sport = :$port"
  printf 'PORT_%s_IPV6\n' "$port"
  ss -H -lnt6 "sport = :$port"
done
curl --ipv4 --silent --output /dev/null --write-out 'APP_LOOPBACK_IPV4_HTTP=%{http_code}\n' --max-time 5 http://127.0.0.1:9000/
printf 'LISTENER_CHANGED=false\n'
