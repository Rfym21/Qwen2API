#!/bin/bash
# Repository copy (tools/prod-host/) of /root/v2-step2.sh on the prod host, taken
# from the host on 28.11.2026. sha256 of the host original:
#   0e80cb927ade4f42f4fc0fbffa85d828ce98cddbc8ad1fde94302b30a52528fc
# Since 28.11.2026 this file is the source; docs/prod-hybrid-deploy.md,
# «Скрипты хоста в репозитории», says how a copy gets to the host. The copy
# differs from the host original by these comment lines and by one line of its own (Qwen2API-skb):
# the mask takes an account address with a local part of one or two characters too.
# Runbook step 2 for the image of this rollout, read-only: what the prod stack is now.
#   bash /root/v2-step2.sh <full image tag, e.g. the merge commit in production>
set -u
S=m04skwsg8kck8ckwkc04ssss
TAG=${1:?full image tag}
Q=$(docker ps --format '{{.Names}}' | grep "$S" | grep -v -E 'signin-worker|dnsproxy')
W=$(docker ps --format '{{.Names}}' | grep "$S" | grep signin-worker)
date -u +%FT%TZ
mask() {
  sed -E 's#(://[^:/@ ]+:)[^@ ]+@#\1<redacted>@#g; s/eyJ[A-Za-z0-9_.-]+/<jwt>/g; s/[A-Za-z0-9+\/]{80,}/{redacted}/g' \
  | sed -E 's/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/g' \
  | sed -E 's/\x1b\[[0-9;]*m//g' | cut -c1-400
}
echo "=== 1. the runbook's own check"
bash /root/v2-verify.sh "$TAG" 2>&1 | mask
echo "=== 2. worker: the whole /health"
docker exec "$Q" bun -e 'fetch("http://signin-worker:3100/health").then(async r=>console.log(r.status, JSON.stringify(await r.json())))' 2>&1 | mask
echo "=== 3. the two variables inside the worker"
docker exec "$W" sh -c 'echo "MAX_RESIDENT_PAGES=$(printenv MAX_RESIDENT_PAGES || echo "(unset)") SIGNIN_FORGET_DELETES_PROFILE=$(printenv SIGNIN_FORGET_DELETES_PROFILE || echo "(unset)")"'
echo "=== 4. runtimes of the images"
echo "worker node: $(docker exec "$W" node --version 2>&1) | app bun: $(docker exec "$Q" bun --version 2>&1)"
echo "=== 5. worker: its first log lines"
docker logs "$W" 2>&1 | head -n 12 | mask
echo "=== 6. app: what it started with (session and transport lines of the start record)"
docker logs "$Q" 2>&1 | grep -a -A60 '服务器启动成功' | grep -a -i -E 'chatCreationTransport|completionsTransport|v2SessionMode|signin|worker|resident|streamWait|pageToken|forget|loadMin|loadMax|session' | mask | head -n 24
echo "=== 7. app: every line since the start (they are few)"
docker logs "$Q" 2>&1 | mask | tail -n 30
echo "=== 8. accounts"
bash /root/v2-acc.sh state | mask
