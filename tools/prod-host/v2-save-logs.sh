#!/bin/bash
# Repository copy (tools/prod-host/) of /root/v2-save-logs.sh on the prod host, taken
# from the host on 28.11.2026. sha256 of the host original:
#   596f609f1e9b189240a55a67793fd436b88c59796771da77e2cc73d97102441d
# Since 28.11.2026 this file is the source; docs/prod-hybrid-deploy.md,
# «Скрипты хоста в репозитории», says how a copy gets to the host. The copy
# differs from the host original by these comment lines and by two lines of its own (Qwen2API-skb):
# the mask takes an account address with a local part of one or two characters too.
# Save the logs of the stack's containers to files on the host: a redeploy recreates the containers,
# and with them docker logs of the old ones are gone. Read-only for the stack. Addresses are masked
# in a second copy for reading; the first copy stays as it was (for tools/egress-log-watch.js, which
# needs the original lines).
#   bash /root/v2-save-logs.sh <name>
set -u
S=m04skwsg8kck8ckwkc04ssss
NAME=${1:?name}
OUT=/root/v2-logs-$NAME
mkdir -p "$OUT"; chmod 700 "$OUT"
Q=$(docker ps --format '{{.Names}}' | grep "$S" | grep -v -E 'signin-worker|dnsproxy')
W=$(docker ps --format '{{.Names}}' | grep "$S" | grep signin-worker)
date -u +"%Y-%m-%dT%H:%M:%SZ"
docker logs "$W" > "$OUT/worker.log" 2>&1
docker logs "$Q" > "$OUT/app.log" 2>&1
sed -E 's/eyJ[A-Za-z0-9_.-]+/<jwt>/g; s/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/g' "$OUT/worker.log" > "$OUT/worker.masked.log"
sed -E 's/\x1b\[[0-9;]*m//g; s/eyJ[A-Za-z0-9_.-]+/<jwt>/g; s/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/g' "$OUT/app.log" > "$OUT/app.masked.log"
echo "container images: app $(docker inspect --format '{{.Config.Image}}' "$Q" | sed 's/.*://' | cut -c1-7), worker $(docker inspect --format '{{.Config.Image}}' "$W" | sed 's/.*://' | cut -c1-7)"
for f in worker.log app.log worker.masked.log app.masked.log; do echo "$f: $(wc -l < "$OUT/$f") lines, $(wc -c < "$OUT/$f") bytes"; done
echo "first worker line: $(head -n 1 "$OUT/worker.log" | cut -c1-60) | last: $(tail -n 1 "$OUT/worker.log" | cut -c1-60)"
echo "first app line: $(head -n 1 "$OUT/app.log" | sed -E 's/\x1b\[[0-9;]*m//g' | cut -c1-40) | last: $(tail -n 1 "$OUT/app.log" | sed -E 's/\x1b\[[0-9;]*m//g' | cut -c1-40)"
cd "$OUT" && sha256sum worker.log app.log | cut -c1-16,65-
