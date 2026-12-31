#!/bin/sh
# Tells this machine's ai-space Server of a Claude Code session (docs/work.md, "Work started outside ai-space").
#
# A permission request waits here for the person's answer from the Progress page, while the prompt at the computer stays
# open and can be answered too. Whatever goes wrong, this prints nothing and ends with 0: Claude Code goes on as if the
# hook were not there, and nothing is ever allowed by a failure.

# ai-space's own turns are in its list already, and a script's have nobody at a prompt: a hook that waits would hold them up.
[ -n "${SPACE_RUN_TOKEN:-}" ] && exit 0
case "${CLAUDE_CODE_ENTRYPOINT:-}" in sdk-*) exit 0 ;; esac
[ "${CLAUDE_CODE_SESSION_ATTENDED:-1}" = 0 ] && exit 0

# The Server's address and this plugin's token, a curl config the Server writes. No file: no ai-space here.
server="${SPACE_HOME:-$HOME/.ai-space}/run/claude-hook"
[ -r "$server" ] || exit 0

pid="${CLAUDE_PID:-$PPID}"
asks="${CLAUDE_PLUGIN_DATA:-${TMPDIR:-/tmp}/space-link}/asks"
mine="$asks/${CLAUDE_CODE_SESSION_ID:-$pid}"

# send <seconds> [curl options]: the hook's input, from stdin. It takes over its shell, so that ending that ends curl.
send() {
  most="$1"
  shift
  exec curl -q -sf --noproxy '*' --connect-timeout 2 -m "$most" -K "$server" -H 'Content-Type: application/json' -H "X-Claude-Pid: $pid" "$@" --data-binary @-
}

case "$1" in
  ask) ;;
  # Every tool call ends here, so it costs nothing unless a request of this session waits.
  tool)
    set -- "$mine".*
    [ -e "$1" ] || exit 0
    (send 5) >/dev/null 2>&1
    exit 0
    ;;
  # Claude Code gives all hooks of a session's end 1.5 seconds.
  end)
    rm -f "$mine".*
    (send 1) >/dev/null 2>&1
    exit 0
    ;;
  *)
    (send 5) >/dev/null 2>&1
    exit 0
    ;;
esac

input="$(cat)"
mark="$mine.$$"
name="$$-$(date +%s)"
waiting=
trap 'rm -f "$mark"; [ -n "$waiting" ] && kill "$waiting" 2>/dev/null' EXIT
trap 'exit 0' HUP INT TERM
mkdir -p "$asks" 2>/dev/null
: >"$mark" 2>/dev/null

# A Server that restarts while this waits is asked again, five minutes in all; one that is not there is not waited for.
tries=0
while :; do
  printf '%s' "$input" | send 86000 -H "X-Ask: $name" -H "X-Ask-Tries: $tries" 2>/dev/null >"$mark" &
  waiting=$!
  wait "$waiting"
  code=$?
  waiting=
  case "$code" in
    0)
      cat "$mark" 2>/dev/null
      exit 0
      ;;
    18 | 52 | 56) ;;
    7 | 28) [ "$tries" -gt 0 ] || exit 0 ;;
    *) exit 0 ;;
  esac
  tries=$((tries + 1))
  [ "$tries" -lt 150 ] || exit 0
  sleep 2 &
  waiting=$!
  wait "$waiting"
  waiting=
done
