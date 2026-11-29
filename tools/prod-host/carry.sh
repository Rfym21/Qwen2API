#!/bin/bash
# Repository tool since 29.11.2026 (Qwen2API-z76): the carrying of the host scripts to the prod
# host — the copies of tools/prod-host/ that run there as /root/<name> (docs/prod-hybrid-deploy.md,
# «Скрипты хоста в репозитории»). Written by hand twice before (28.11: the small wave and
# Qwen2API-ux4). It runs on the development machine; PROD_HOST names the host. The host's stack is
# not touched: no deploy, no restart, no request.
#   bash tools/prod-host/carry.sh <repo> <check|carry|verify> <base commit> <backup dir name> [file …]
#   <base commit> — the commit whose repository copies the host has now, the one the last carry
#   was made from; <backup dir name> — v2-backup-<YYYYMMDD>-<word>, where the previous files are
#   kept; files — names in tools/prod-host/, by default every v2-*.sh: the scripts the host runs.
#   check  — here: every file parses, is LF and is the committed one; a file that is what <base
#            commit> has is left out with a line of its own — nothing to carry for it. On the
#            host, read-only: each file left is the copy of <base commit> there, or the new one
#            already, or is not there while <base commit> has it not — a new file. Anything else
#            stops the script before anything is sent.
#   carry  — the same, then: the previous files are kept in /root/<backup dir name> (mode 700,
#            files 600); every file goes to the host under a temporary name of its own, is checked
#            there by its sum, and is moved over the old one in one step — a script running at
#            that moment does not read half of it.
#   verify — on the host, read-only: sha256 of each file is the repository copy's, mode 700, bash -n.
set -u
REPO=${1:?repo dir}
STEP=${2:?check|carry|verify}
BASE=${3:?base commit}
BKNAME=${4:?backup dir name}
shift 4
[ -n "${PROD_HOST:-}" ] || { echo "PROD_HOST is not set"; exit 2; }
[[ "$BKNAME" =~ ^v2-backup-[0-9]{8}-[a-z0-9-]+$ ]] || { echo "NO   backup dir name: $BKNAME (v2-backup-<YYYYMMDD>-<word>)"; exit 2; }
git -C "$REPO" rev-parse --verify --quiet "$BASE^{commit}" > /dev/null || { echo "NO   $BASE is not a commit of $REPO"; exit 2; }
DIR=$REPO/tools/prod-host
[ "$#" -gt 0 ] || set -- $(cd "$DIR" && ls v2-*.sh | sort)
[ "$#" -gt 0 ] || { echo "NO   no file to carry"; exit 2; }
declare -A EXP NEW
LIST=""
CARRIED=0
for f in "$@"; do
  [ -f "$DIR/$f" ] || { echo "NO   there is no tools/prod-host/$f"; exit 1; }
  bash -n "$DIR/$f" || { echo "NO   $f does not parse here"; exit 1; }
  grep -q $'\r' "$DIR/$f" && { echo "NO   $f has a CR"; exit 1; }
  git -C "$REPO" ls-files --error-unmatch "tools/prod-host/$f" > /dev/null 2>&1 || { echo "NO   $f is not in the repository — commit it first"; exit 1; }
  git -C "$REPO" diff --quiet HEAD -- "tools/prod-host/$f" || { echo "NO   $f differs from HEAD — commit it first"; exit 1; }
  n=$(sha256sum < "$DIR/$f" | cut -c1-64)
  # What the host has: the copy of the base commit — or nothing, for a file it never had.
  if git -C "$REPO" cat-file -e "$BASE:tools/prod-host/$f" 2> /dev/null; then
    e=$(git -C "$REPO" show "$BASE:tools/prod-host/$f" | sha256sum | cut -c1-64)
  else
    e=none
  fi
  [ "${#n}" = 64 ] || { echo "NO   $f: its sum is ${#n} characters long"; exit 1; }
  [ "$e" != "$n" ] || { echo "     $f: what $BASE has — nothing to carry for it"; continue; }
  EXP[$f]=$e; NEW[$f]=$n
  LIST="${LIST}${f} ${e} ${n}"$'\n'
  CARRIED=$((CARRIED + 1))
done
[ "$CARRIED" -gt 0 ] || { echo "NO   nothing to carry: every file is what $BASE has"; exit 1; }
echo "here: $CARRIED of $# files to carry parse, are LF and are the committed ones; expected on the host: the copy of $BASE — or nothing, for a file it never had"
# The remote scripts: `bash -s` reads the script from stdin a byte at a time, and the loop then reads the list after it,
# up to a line END — so nothing of the script may follow the loop.
read -r -d '' REMOTE_CHECK <<'REMOTE' || true
set -u
echo "host: $(date -u +%FT%TZ)"
while read -r name exp new; do
  [ "$name" = END ] && break
  if [ ! -f "/root/$name" ]; then
    if [ "$exp" = none ]; then echo "ok   $name: not on the host — new"; continue; fi
    echo "STOP $name: not on the host, where $BASE has it"; exit 3
  fi
  s=$(sha256sum < "/root/$name" | cut -c1-64)
  if [ "$s" = "$new" ]; then echo "ok   $name: already the new one"; continue; fi
  if [ "$exp" = none ]; then echo "STOP $name: on the host it is, while $BASE has it not (${s:0:12}…)"; exit 3; fi
  if [ "$s" != "$exp" ]; then echo "STOP $name: on the host it is neither the copy of $BASE nor the new one (${s:0:12}…)"; exit 3; fi
  if [ -f "$BK/$name" ]; then
    if [ "$(sha256sum < "$BK/$name" | cut -c1-64)" = "$exp" ]; then echo "ok   $name: the copy of $BASE (${s:0:12}…); already kept in $BK"
    else echo "STOP $name: $BK/$name holds another file"; exit 3; fi
  else
    echo "ok   $name: the copy of $BASE (${s:0:12}…); to be kept in $BK on carry"
  fi
done
REMOTE
read -r -d '' REMOTE_CARRY <<'REMOTE' || true
set -u
echo "host: $(date -u +%FT%TZ)"
# Nothing of the transfer stays behind: what was not moved goes when the script ends.
trap 'rm -f /root/.*.incoming' EXIT
mkdir -p "$BK" && chmod 700 "$BK" || { echo "NO   cannot make $BK"; exit 3; }
while read -r name exp new; do
  [ "$name" = END ] && break
  if [ ! -f "/root/.$name.incoming" ]; then echo "NO   $name: nothing came"; exit 4; fi
  s=$(sha256sum < "/root/.$name.incoming" | cut -c1-64)
  if [ "$s" != "$new" ]; then echo "NO   $name: what came is not what was sent (${s:0:12}…)"; exit 4; fi
  if [ ! -f "/root/$name" ]; then
    [ "$exp" = none ] || { echo "STOP $name: not on the host, where $BASE has it"; exit 3; }
    echo "ok   $name: new on the host"
  else
    s=$(sha256sum < "/root/$name" | cut -c1-64)
    if [ "$s" = "$new" ]; then echo "ok   $name: already the new one"; rm -f "/root/.$name.incoming"; continue; fi
    if [ "$exp" = none ] || [ "$s" != "$exp" ]; then echo "STOP $name: on the host it is neither the copy of $BASE nor the new one (${s:0:12}…)"; exit 3; fi
    if [ -f "$BK/$name" ]; then
      [ "$(sha256sum < "$BK/$name" | cut -c1-64)" = "$exp" ] || { echo "STOP $name: $BK/$name holds another file"; exit 3; }
    else
      cp -p "/root/$name" "$BK/$name" && chmod 600 "$BK/$name" || { echo "STOP $name: not backed up"; exit 3; }
      echo "ok   $name: the previous copy (${s:0:12}…) kept in $BK"
    fi
  fi
  chmod 700 "/root/.$name.incoming" && mv -f "/root/.$name.incoming" "/root/$name" || { echo "NO   $name: not moved"; exit 4; }
  echo "ok   $name: carried  ${new:0:12}…"
done
REMOTE
read -r -d '' REMOTE_VERIFY <<'REMOTE' || true
set -u
echo "host: $(date -u +%FT%TZ)"
echo "backup: $BK — $(ls -1 "$BK" 2> /dev/null | wc -l) files, mode $(stat -c %a "$BK" 2> /dev/null || echo none) | left of a transfer: $(ls -a /root/ | grep -c '\.incoming$')"
while read -r name exp new; do
  [ "$name" = END ] && break
  if [ ! -f "/root/$name" ]; then echo "NO   $name: not on the host"; exit 5; fi
  s=$(sha256sum < "/root/$name" | cut -c1-64); m=$(stat -c %a "/root/$name")
  if bash -n "/root/$name" && [ "$s" = "$new" ] && [ "$m" = 700 ]; then echo "ok   $name  ${s:0:12}…  mode $m"
  else echo "NO   $name: sum ${s:0:12}… mode $m"; exit 5; fi
done
REMOTE
LIST="${LIST}END"$'\n'
HEAD="BK=/root/$BKNAME"$'\n'"BASE=$BASE"$'\n'
SSH="ssh -o BatchMode=yes -o ConnectTimeout=20 $PROD_HOST"
# shellcheck disable=SC2086
case "$STEP" in
  check)  # shellcheck disable=SC2086
          printf '%s%s\n%s' "$HEAD" "$REMOTE_CHECK" "$LIST" | $SSH 'bash -s' ;;
  carry)  # shellcheck disable=SC2086
          printf '%s%s\n%s' "$HEAD" "$REMOTE_CHECK" "$LIST" | $SSH 'bash -s' || { echo "NO   the host is not as expected — nothing sent"; exit 3; }
          for f in "$@"; do
            # shellcheck disable=SC2086
            scp -o BatchMode=yes -o ConnectTimeout=20 "$DIR/$f" "$PROD_HOST:/root/.$f.incoming" || { echo "NO   scp of $f failed"; $SSH 'rm -f /root/.*.incoming'; exit 4; }
          done
          # shellcheck disable=SC2086
          printf '%s%s\n%s' "$HEAD" "$REMOTE_CARRY" "$LIST" | $SSH 'bash -s' ;;
  verify) # shellcheck disable=SC2086
          printf '%s%s\n%s' "$HEAD" "$REMOTE_VERIFY" "$LIST" | $SSH 'bash -s' ;;
  *) echo "unknown step $STEP"; exit 2 ;;
esac
