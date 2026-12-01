#!/bin/bash
# Repository script (tools/prod-host/) of the development machine, since 28.11.2026
# (Qwen2API-skb, item 8). The saved logs of both containers, from the prod host to
# this machine, checked. On the host its own v2-save-logs.sh saves them under a name
# — and only if its sha256 is one this script knows: that of the repository copy of
# it (the file that goes to the host) or that of the host original its header names.
# The four files are fetched, their sha256 compared with what the host printed, the
# log counter (tools/egress-log-watch.js) run over the raw pair, and what is printed
# goes through print.js, masked. The statistics of the window are written by
# hour-stats.js, which masks on its own. Read-only for the stack.
# The raw copies hold account addresses: the counter and the statistics read them,
# then they are removed — when the script ends, well or ill; KEEP_RAW=1 leaves them.
# What the script writes is for its user alone where the system has modes (umask
# 077, and chmod at the end); on a Windows machine without them — in the user's
# own temporary directory.
#   PROD_HOST=root@<host of the prod> bash tools/prod-host/fetch-logs.sh <name> [out dir]
# <name> is a plain word — letters, digits, dot, dash, underscore: it names a
# directory on the host. PROD_HOST is not in the repository: the host's name is the
# owner's, and it is masked in what is printed and kept. The out dir defaults to
# $TMPDIR/qwen2api-logs (or /tmp/qwen2api-logs).
# Since Qwen2API-056 (2026-11-30) the directory the host made goes once everything of
# it is here — the four files as the host printed them, the counter and the statistics
# written. Raw logs hold account addresses, and by 29.11 fourteen of these directories
# had piled up under /root, removed one by one by a volatile script. Before it goes, the
# host checks the directory as that script did (del-log-dir.sh of 29.11.2026, sha256
# cab21387306071132f61ab932960d04905b6df1fe9a4a6ecc69947d89e6c0738): the name is a plain
# word; it is a directory and not a link; root's, mode 700; nothing inside but the four
# files, each a regular file; and the listing that says so must have succeeded — a
# listing that failed stops the removal. A check that does not hold leaves it and says
# why. KEEP_HOST=1 leaves it. On
# any failure before that point it stays — it is wanted for the retry and for the look —
# and the output says so.
# Exit: 0 — the four files as the host printed them; 1 — a sha256 differs;
# 2 — the arguments; 3 — the host's v2-save-logs.sh is not one this script knows;
# 4 — ssh failed; 5 — scp failed; 6 — a log without one line of its own side's
# (was the container found on the host?); 7 — the logs are here, but the directory on
# the host was not removed — the output says why.
# Since Qwen2API-zps (2026-12-01) the counter's own fall keeps the directory too: its
# code of its own is 3 (a verdict is 0, 1 or 2), and while it has not passed, the raw
# pair on the host is wanted for the next run — a verdict of LOOK or NOTHING TO JUDGE
# is a counter that passed, and removes as before.
set -u
umask 077
NAME=${1:-}
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
OUT_ROOT=${2:-${TMPDIR:-/tmp}/qwen2api-logs}
fail() { echo "fetch-logs: $*" >&2; exit 2; }
# Said on every failure before the removal: what this run left on the host stays — $1 says
# whether this run made it —, and how it goes.
kept_host() { echo "left on the host: /root/v2-logs-$NAME${1:-} — it goes by a fetch that ends well (this script again), or by hand after a look: rm -rf -- /root/v2-logs-$NAME"; }
case "$NAME" in '') fail 'usage: PROD_HOST=root@<host> bash fetch-logs.sh <name> [out dir]' ;; esac
case "$NAME" in .|..|.*|*[!A-Za-z0-9._-]*) fail "the name is not a plain word (letters, digits, dot, dash, underscore): $NAME" ;; esac
[ -n "${PROD_HOST:-}" ] || fail 'PROD_HOST is not set (root@<host of the prod>)'
HOSTPART=${PROD_HOST#*@}
D=$OUT_ROOT/$NAME
LOG=$OUT_ROOT/$NAME.out
COUNTER=$OUT_ROOT/$NAME.counter.txt
STATS=$OUT_ROOT/$NAME.stats.txt
mkdir -p "$D" "$OUT_ROOT" || fail "cannot make $OUT_ROOT"
# The sums this script knows for /root/v2-save-logs.sh: the repository copy's own, and the host original's — the one in its header.
WANT_COPY=$(sha256sum < "$HERE/v2-save-logs.sh" | cut -c1-64)
WANT_ORIG=$(sed -n '4s/^#   \([0-9a-f]\{64\}\)$/\1/p' "$HERE/v2-save-logs.sh")
[ "${#WANT_COPY}" = 64 ] && [ "${#WANT_ORIG}" = 64 ] || fail "no sha256 to expect for v2-save-logs.sh — read $HERE/v2-save-logs.sh"
# Printed through print.js, and with the host's name out: ssh and scp name it when they fail.
show() { node "$HERE/print.js" "$1" | sed -e "s#${HOSTPART}#<host>#g"; }
# When the script ends, be it well or ill: the raw pair goes (KEEP_RAW=1 keeps it), and the host's name with it.
finish() {
  if [ "${KEEP_RAW:-0}" != 1 ]; then rm -f "$D/worker.log" "$D/app.log"; fi
  [ -f "$LOG" ] && sed -i -e "s#${HOSTPART}#<host>#g" "$LOG"
  # For its user alone where the system has modes — files that were there from an earlier run included.
  chmod 700 "$D" 2>/dev/null
  chmod 600 "$LOG" "$COUNTER" "$STATS" "$D"/*.log 2>/dev/null
  return 0
}
trap finish EXIT

{
  echo "=== save on the host: v2-save-logs.sh $NAME"
  ssh -o BatchMode=yes -o ConnectTimeout=20 "$PROD_HOST" "WANT_COPY=$WANT_COPY WANT_ORIG=$WANT_ORIG NAME=$NAME bash -s" <<'REMOTE' 2>&1
case "$NAME" in .|..|.*|*[!A-Za-z0-9._-]*) echo "NAME-REFUSED"; exit 3 ;; esac
S=$(sha256sum < /root/v2-save-logs.sh | cut -c1-64)
echo "host script sha256 $S"
if [ "$S" != "$WANT_COPY" ] && [ "$S" != "$WANT_ORIG" ]; then
  echo "SHA-DIFF-NOT-RUN"
  echo "--- host copy of the script"
  cat /root/v2-save-logs.sh
  exit 3
fi
bash /root/v2-save-logs.sh "$NAME" </dev/null
echo "rc=$?"
cd "/root/v2-logs-$NAME" && sha256sum worker.log app.log worker.masked.log app.masked.log
date -u +"saved at %Y-%m-%dT%H:%M:%SZ"
REMOTE
  SSH_RC=$?
} > "$LOG" 2>&1
# The host's script is not one this script knows: the host said so itself, and exited 3 — read before the exit of ssh
# is, for it is that 3 (Qwen2API-056: until then this case ended as "ssh to the host failed", exit 4, and the exit 3
# the header names was never given).
if grep -q 'SHA-DIFF-NOT-RUN' "$LOG"; then
  show "$LOG"
  echo "NOT SAVED: the host's v2-save-logs.sh is neither the repository copy nor the original its header names — nothing was run on the host"
  kept_host ' (as an earlier run left it, if there is one)'
  exit 3
fi
if [ "$SSH_RC" != 0 ] || grep -q 'NAME-REFUSED' "$LOG"; then show "$LOG"; echo "ssh to the host failed (exit $SSH_RC) — nothing was fetched"; kept_host ' (if this run made it: ssh failed)'; exit 4; fi
SCP_RC=0
{
  echo "=== fetch"
  scp -o BatchMode=yes -o ConnectTimeout=20 \
    "$PROD_HOST:/root/v2-logs-$NAME/worker.log" "$PROD_HOST:/root/v2-logs-$NAME/app.log" \
    "$PROD_HOST:/root/v2-logs-$NAME/worker.masked.log" "$PROD_HOST:/root/v2-logs-$NAME/app.masked.log" "$D/" 2>&1 || SCP_RC=$?
  echo "scp rc=$SCP_RC"
} >> "$LOG" 2>&1
if [ "$SCP_RC" != 0 ]; then show "$LOG"; echo "scp failed (exit $SCP_RC)"; kept_host; exit 5; fi
{
  echo "=== sha256: as the host printed it, and here"
  MISMATCH=0
  for f in worker.log app.log worker.masked.log app.masked.log; do
    a=$(grep -E "^[0-9a-f]{64} [ *]$f\$" "$LOG" | cut -c1-64)
    b=$(sha256sum < "$D/$f" | cut -c1-64)
    if [ -n "$a" ] && [ "$a" = "$b" ]; then echo "$f MATCH $a"
    else echo "$f MISMATCH host=$a here=$b"; MISMATCH=1; fi
  done
  wc -l "$D"/*.log | sed "s#$D/##"
} >> "$LOG" 2>&1
# A log with not one line of its own side's is no log: the host's script writes the error of a missing container into
# the file. The app colors its lines on the console: the colors come off before a line is looked at.
for side in worker app; do
  if ! sed -E 's/\x1b\[[0-9;]*m//g' "$D/$side.log" | grep -a -q -m 1 -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]'; then
    show "$LOG"
    echo "the $side's log has not one line of the $side's — was its container found on the host? Nothing to count."
    kept_host
    exit 6
  fi
done
# The raw pair goes to the counter and to the statistics of the window — through them only.
(cd "$D" && cat worker.log app.log | tr -d '\r' | node "$REPO/tools/egress-log-watch.js") > "$COUNTER" 2>&1
COUNTER_RC=$?
echo "counter exit=$COUNTER_RC" >> "$LOG"
node "$HERE/hour-stats.js" "$D" > "$STATS" 2>&1
# Since Qwen2API-056 (2026-11-30): everything of the directory is here — the directory on the host goes, unless
# KEEP_HOST=1 says otherwise, unless a sum differed: then it is wanted for the retry, and — since Qwen2API-zps
# (2026-12-01) — unless the counter fell of its own (its code 3): the pair on the host is wanted for the run that
# reads it. A verdict — OK, LOOK, NOTHING TO JUDGE — is a counter that passed, and removes as before. The checks
# are the host's, on the host, before anything is removed; what they say is kept with the rest and shown below.
HOST_RC=0
HOST_KEPT=no
if [ "$MISMATCH" = 0 ] && [ "$COUNTER_RC" != 3 ] && [ "${KEEP_HOST:-0}" != 1 ]; then
  {
    echo "=== remove on the host: v2-logs-$NAME"
    ssh -o BatchMode=yes -o ConnectTimeout=20 "$PROD_HOST" "NAME=$NAME bash -s" <<'REMOVE' 2>&1
case "$NAME" in .|..|.*|*[!A-Za-z0-9._-]*) echo "NAME-REFUSED"; exit 3 ;; esac
P=/root/v2-logs-$NAME
if [ ! -e "$P" ]; then echo "absent $P"; exit 0; fi
if [ -L "$P" ] || [ ! -d "$P" ]; then echo "STOP $P: not a plain directory"; exit 4; fi
owner=$(stat -c %U "$P"); mode=$(stat -c %a "$P")
if [ "$owner" != root ] || [ "$mode" != 700 ]; then echo "STOP $P: owner $owner, mode $mode"; exit 4; fi
for f in worker.log app.log worker.masked.log app.masked.log; do
  if [ ! -f "$P/$f" ] || [ -L "$P/$f" ]; then echo "STOP $P: $f is not a regular file"; exit 4; fi
done
if ! entries=$(find "$P" -mindepth 1 ! -name worker.log ! -name app.log ! -name worker.masked.log ! -name app.masked.log); then echo "STOP $P: could not list it"; exit 4; fi
other=$(printf '%s\n' "$entries" | grep -c .)
if [ "$other" != 0 ]; then echo "STOP $P: $other entries other than the four files"; exit 4; fi
rm -rf -- "$P" || { echo "NO $P: not removed"; exit 5; }
echo "removed $P"
REMOVE
    RC=$?
    echo "remove rc=$RC"
  } >> "$LOG" 2>&1
  HOST_RC=$RC
elif [ "${KEEP_HOST:-0}" = 1 ]; then
  HOST_KEPT=by-KEEP_HOST
elif [ "$COUNTER_RC" = 3 ]; then
  HOST_KEPT=by-the-counter
fi
show "$LOG"
echo "=== the counter over the whole life of the logs"
node "$HERE/print.js" "$COUNTER"
echo "=== kept: $D (masked copies), $COUNTER, $STATS"
if [ "$MISMATCH" != 0 ]; then kept_host ' — the sums did not match'; exit "$MISMATCH"; fi
if [ "$HOST_KEPT" = by-KEEP_HOST ]; then echo "left on the host by KEEP_HOST=1: /root/v2-logs-$NAME"; exit 0; fi
if [ "$HOST_KEPT" = by-the-counter ]; then echo "NOT REMOVED on the host: /root/v2-logs-$NAME — the counter fell (exit 3) and said nothing of the window; it goes by a fetch that ends well (this script again), or by hand after a look: rm -rf -- /root/v2-logs-$NAME"; exit 7; fi
if [ "$HOST_RC" != 0 ]; then
  echo "NOT REMOVED on the host: /root/v2-logs-$NAME — the reason is above. It goes by this script again once the cause is gone, or by hand after a look: rm -rf -- /root/v2-logs-$NAME"
  exit 7
fi
if grep -q '^absent ' "$LOG"; then echo "nothing to remove on the host: /root/v2-logs-$NAME — it was already gone"; exit 0; fi
echo "removed on the host: /root/v2-logs-$NAME"
exit 0
