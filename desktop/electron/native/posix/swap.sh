#!/bin/sh
# Puts a new AI Space Desktop in the place of the one that is quitting (docs/electron-desktop.md#updates),
# on macOS and Linux. The client starts a copy of this script, detached, as the last thing it does.
#
#   swap.sh <pid> <installed> <new> <previous> <up> <said> <patience> <launch> [arguments...]
#
#   pid        the client that is quitting: waited for, a minute at most
#   installed  the app bundle or AppImage in its place
#   new        its successor, on the same volume, so each move is one rename
#   previous   where the one before is kept, until the new one says it came up and removes it
#   up         the file the new one writes once it came up
#   said       where this script says how it went: swapped, kept or rolled-back
#   patience   seconds the new one has to come up before the one before is put back; 0: not waited for
#   launch     none: only swap. open: start it through macOS; background: the same, behind the
#              other windows. exec: run the file
set -u
pid=$1 installed=$2 new=$3 previous=$4 up=$5 said=$6 patience=$7 launch=$8
shift 8
# The end of a session signals every process: the two renames are finished all the same.
trap '' HUP INT TERM
cd /

child=
start() {
  case $launch in
    open) /usr/bin/open -n "$installed" --args "$@" ;;
    background) /usr/bin/open -n -g -j "$installed" --args "$@" ;;
    # It must not inherit the signals this script ignores.
    exec) (trap - HUP INT TERM; exec "$installed" "$@") >/dev/null 2>&1 & child=$! ;;
  esac
}
# The processes of the installed app, by the path of their program, never by a name.
running() {
  if [ "$launch" = exec ]; then
    [ -n "$child" ] && kill -0 "$child" 2>/dev/null && echo "$child"
  else
    /bin/ps -axo pid=,comm= | AT="$installed/Contents/MacOS/" awk '{ p = $1; sub(/^ *[0-9]+ +/, ""); if (index($0, ENVIRON["AT"]) == 1) print p }'
  fi
}

n=0
while kill -0 "$pid" 2>/dev/null; do
  n=$((n + 1))
  if [ $n -gt 300 ]; then echo kept >"$said"; exit 1; fi
  sleep 0.2
done

rm -rf "$previous"
if ! mv "$installed" "$previous"; then
  echo kept >"$said"
  start "$@"
  exit 1
fi
if ! mv "$new" "$installed"; then
  mv "$previous" "$installed"
  echo kept >"$said"
  start "$@"
  exit 1
fi
echo swapped >"$said"
[ "$launch" = none ] && exit 0

start "$@"
[ "$patience" -gt 0 ] || exit 0
n=0 gone=0
while [ $n -lt "$patience" ]; do
  [ -e "$up" ] && exit 0
  sleep 1
  n=$((n + 1))
  if [ -n "$(running)" ]; then gone=0; else gone=$((gone + 1)); fi
  # Started and ended without a word, or never there: no use waiting for the rest.
  [ $gone -ge 15 ] && break
done
[ -e "$up" ] && exit 0

for p in $(running); do kill "$p" 2>/dev/null; done
n=0
while [ -n "$(running)" ] && [ $n -lt 5 ]; do n=$((n + 1)); sleep 1; done
for p in $(running); do kill -9 "$p" 2>/dev/null; done
rm -rf "$new"
if mv "$installed" "$new" && mv "$previous" "$installed"; then
  echo rolled-back >"$said"
fi
start "$@"
