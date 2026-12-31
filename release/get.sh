#!/usr/bin/env bash
# Install the AI Space Server with one command (docs/release.md#one-command-install), for a server
# or a headless machine; a computer you sit at gets AI Space Desktop, which carries the same Server:
#
#   curl -fsSL https://ai-space.me/install.sh | bash
#
# That address sends curl to this file as the latest GitHub Release carries it (`install.sh`). It
# picks the Server archive for this machine from the same release, checks it against the release's
# SHA256SUMS, unpacks it and runs the archive's own install.sh: the program under
# ~/.local/share/ai-space, the workspace ~/.ai-space, a background service of this user on
# 127.0.0.1:8700 (a systemd user unit on Linux, a LaunchAgent on a Mac). It asks nothing, needs
# no sudo, Bun, git or account; then the panel opens in a browser. One agent CLI
# signed in on this machine (Claude Code, Codex or DeepSeek Harness) is what ai-space needs to work,
# and it never installs one for you.
#
# Settings, all optional:
#   AI_SPACE_VERSION=0.2.0     that release instead of the latest
#   AI_SPACE_PREFIX=<dir>      where the program goes (default ~/.local/share/ai-space)
#   SPACE_HOME=<dir>           where the workspace goes (default ~/.ai-space)
#   AI_SPACE_DOWNLOAD=<url>    where the release's files are (a mirror, or file:// for tests); by
#                              default bucket.ai-space.me/releases (R2), then GitHub
#
# The archive's name comes from the release's SHA256SUMS (ai-space-<version>-<os>-<arch>.tar.gz) and
# is fetched from that version's own folder, the mirror's v<version>/ or the GitHub tag: a release
# publishes each file once, under its versioned name, and the names without the version exist only
# on the mirror's latest/ (docs/release.md#the-r2-mirror).
#   AI_SPACE_NO_OPEN=1         do not open a browser at the end
set -euo pipefail

REPO="ericz-lab/ai-space"
MIRROR="https://bucket.ai-space.me/releases"
TMP_DIR=""

say() { printf '%s\n' "$*"; }
fail() { printf 'ai-space install: %s\n' "$*" >&2; exit 1; }

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else fail "neither sha256sum nor shasum is installed, so the download cannot be checked"
  fi
}

fetch() { curl -fsSL --retry 2 -o "$2" "$1"; }

# The agent CLIs ai-space runs, where their installers usually put them.
find_cli() {
  local name="$1" d
  if command -v "$name" >/dev/null 2>&1; then return 0; fi
  for d in "$HOME/.local/bin" "$HOME/.claude/local" "$HOME/.bun/bin" "$HOME/.npm-global/bin" /opt/homebrew/bin /usr/local/bin; do
    [ -x "$d/$name" ] && return 0
  done
  return 1
}

main() {
  local os plat arch version base bases why tmp line name want got dir port url ws files rel
  os="$(uname -s)"
  case "$os" in
    Linux) plat=linux ;;
    Darwin) plat=macos ;;
    *) fail "$os is not supported; this installer is for Linux with systemd and for a Mac (on Windows: irm https://ai-space.me/install.ps1 | iex)" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "$(uname -m) is not supported; there are archives for x64 and arm64" ;;
  esac
  if [ "$(id -u)" = 0 ] && [ -z "${AI_SPACE_ALLOW_ROOT:-}" ]; then
    fail "run this as the user who will own ai-space, not as root (it installs for that user, no sudo needed)"
  fi
  for tool in curl tar; do command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed"; done
  if [ "$plat" = linux ]; then
    command -v systemctl >/dev/null 2>&1 || fail "systemd is needed: ai-space runs as a systemd user service"
    systemctl --user show-environment >/dev/null 2>&1 || fail "no systemd user manager answers (systemctl --user); log in as this user directly, or on WSL turn systemd on"
  else
    launchctl print "gui/$(id -u)" >/dev/null 2>&1 || fail "this user has no login session on the Mac (launchctl print gui/$(id -u)): ai-space runs as a LaunchAgent, which needs the user logged in at the Mac"
  fi
  # A workspace the AI Space app installed runs the app's own service: two would fight over it.
  ws="${SPACE_HOME:-$HOME/.ai-space}"
  if grep -q '"managedBy": *"ai-space-local"' "$ws/installation.json" 2>/dev/null; then
    fail "$ws belongs to the AI Space app (the Local edition), which already runs ai-space here; nothing was changed. Use the app to run, update or remove it."
  fi
  # A Server run from a source checkout (deploy/install.sh, a git-push deploy) is updated with git;
  # a release written over its unit would take it away from that checkout. The installed `space`
  # says what its unit runs (an older one without `service info` says nothing, and is no checkout's).
  # Its answer is read whole before it is matched: piped to `grep -q`, which leaves at the match, a
  # `space` still writing dies of SIGPIPE and pipefail makes the match a miss.
  local space_cmd="$HOME/.local/bin/space" info="" checkout='"source": *"checkout"'
  if [ -x "$space_cmd" ]; then info="$("$space_cmd" service info --json 2>/dev/null </dev/null || true)"; fi
  if [[ "$info" =~ $checkout ]]; then
    fail "this machine's Server runs from a source checkout ($(printf '%s\n' "$info" | sed -n 's/.*"root": *"\([^"]*\)".*/\1/p')); update it there with git pull and deploy/install.sh. Nothing was changed."
  fi

  version="${AI_SPACE_VERSION:-latest}"
  version="${version#v}"
  # The R2 mirror first (fast where GitHub is slow), then GitHub itself; AI_SPACE_DOWNLOAD replaces both.
  if [ -n "${AI_SPACE_DOWNLOAD:-}" ]; then bases="${AI_SPACE_DOWNLOAD%/}"
  elif [ "$version" = latest ]; then bases="$MIRROR/latest https://github.com/$REPO/releases/latest/download"
  else bases="$MIRROR/v$version https://github.com/$REPO/releases/download/v$version"
  fi

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ai-space-install.XXXXXX")"
  trap 'rm -rf "$TMP_DIR"' EXIT
  tmp="$TMP_DIR"

  say "ai-space: looking for the $( [ "$version" = latest ] && echo "latest release" || echo "release $version" ) for $plat-$arch"
  # From the first source that has the release whole: SHA256SUMS, the archive, and a matching hash
  # (a mirror caught between two releases falls through to the next source).
  name="" why=""
  for base in $bases; do
    rm -f "$tmp/SHA256SUMS"
    if ! fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS"; then why="could not download $base/SHA256SUMS"; continue; fi
    # ai-space-<version>-<os>-<arch>.tar.gz; releases up to 0.2.1 named it ai-space-server-<version>-...
    if [ "$version" = latest ]; then
      line="$(grep -E "  ai-space-(server-)?[0-9][^ ]*-$plat-$arch\.tar\.gz\$" "$tmp/SHA256SUMS" | head -n1 || true)"
    else
      line="$(grep -E "  ai-space-(server-)?${version//./\\.}-$plat-$arch\.tar\.gz\$" "$tmp/SHA256SUMS" | head -n1 || true)"
    fi
    if [ -z "$line" ]; then why="the release has no Server archive for $plat-$arch"; continue; fi
    want="${line%% *}"
    name="${line##* }"
    # The latest release's SHA256SUMS names its version; its files are in that version's folder.
    files="$base"
    if [ -z "${AI_SPACE_DOWNLOAD:-}" ] && [ "$version" = latest ]; then
      rel="${name#ai-space-}"
      rel="${rel%-$plat-$arch.tar.gz}"
      case "$base" in
        "$MIRROR"/*) files="$MIRROR/v$rel" ;;
        *) files="https://github.com/$REPO/releases/download/v$rel" ;;
      esac
    fi
    say "ai-space: downloading $name from ${base%%/releases*}"
    if ! fetch "$files/$name" "$tmp/$name"; then why="could not download $files/$name"; name=""; continue; fi
    got="$(sha256_of "$tmp/$name")"
    if [ "$got" != "$want" ]; then why="$name does not match the release's SHA256SUMS (expected $want, got $got); nothing was installed"; rm -f "$tmp/$name"; name=""; continue; fi
    break
  done
  [ -n "$name" ] || fail "$why"

  tar -xzf "$tmp/$name" -C "$tmp"
  dir="$tmp/${name%.tar.gz}"
  [ -f "$dir/install.sh" ] && [ -f "$dir/RELEASE.json" ] || fail "$name is not an ai-space Server archive"
  # Marks the program directory as installed by this script, so `space upgrade` upgrades it
  # (one AI Space Desktop installed is upgraded by the client instead; release/install.sh).
  AI_SPACE_INSTALLED_BY=script bash "$dir/install.sh"

  port="${SPACE_PORT:-}"
  local env_file="${SPACE_HOME:-$HOME/.ai-space}/.env" host="${SPACE_HOST:-}"
  if [ -z "$port" ]; then
    [ -f "$env_file" ] && port="$(sed -n 's/[[:space:]]#.*//; s/^SPACE_PORT=//p' "$env_file" | head -n1 | tr -d "\"' \r")"
  fi
  # Bound to every address it answers on loopback, to one alone only there (as deploy/install.sh).
  if [ -z "$host" ]; then
    [ -f "$env_file" ] && host="$(sed -n 's/[[:space:]]#.*//; s/^SPACE_HOST=//p' "$env_file" | head -n1 | tr -d "\"' \r")"
  fi
  case "$host" in
    "" | 0.0.0.0 | :: | "[::]") host=127.0.0.1 ;;
    "["*) ;;
    *:*) host="[$host]" ;;
  esac
  url="http://$host:${port:-8700}/"

  say ""
  say "ai-space is running. Open the panel: $url"
  if ! find_cli claude && ! find_cli codex && ! find_cli dsh && ! find_cli agy; then
    say ""
    say "No agent CLI found yet. ai-space works through one you sign in to on this machine, for example:"
    say "  Claude Code:  curl -fsSL https://claude.ai/install.sh | bash   then run: claude"
    say "  Codex:        install the Codex CLI, then run: codex login"
    say "The panel finds it once it is installed (Settings, Models)."
  fi
  if [ -n "${SSH_CONNECTION:-}" ] && [ "$host" = 127.0.0.1 ]; then
    say ""
    say "You are on SSH, and the panel listens on this machine only. To open it on your phone or your"
    say "own computer, from anywhere, with no account and no domain:"
    say "  space remote pair"
    say "Or forward the port. From your own computer:"
    say "  ssh -L ${port:-8700}:127.0.0.1:${port:-8700} ${USER:-$(id -un)}@<this machine>   then open $url"
  elif [ -z "${SSH_CONNECTION:-}${AI_SPACE_NO_OPEN:-}" ] && [ "$plat" = macos ]; then
    open "$url" >/dev/null 2>&1 || true
  elif [ -z "${SSH_CONNECTION:-}${AI_SPACE_NO_OPEN:-}" ] && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; } && command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$url" >/dev/null 2>&1 || true
  fi
  if [ "$plat" = macos ]; then
    say ""
    say "On a Mac ai-space runs while you are logged in and the Mac is awake: for a Mac that serves"
    say "all day, turn on automatic login and turn sleep off (System Settings, or: sudo pmset -a sleep 0)."
  fi
  say "Later: space upgrade (the next release), space open (the panel), space uninstall."
}

# All of it in one function, so a download cut short runs nothing.
main "$@"
