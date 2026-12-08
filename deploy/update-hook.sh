#!/usr/bin/env bash
# Keep a machine's git-push deploy hook current. The hook in <workspace>/repos/ai-space.git/hooks/
# is a copy of deploy/post-receive made once at setup (docs/install.md#git-push-deploys), so a
# change to deploy/post-receive reached no machine. deploy/install.sh runs this on every install
# from a checkout, with the workspace and the directory it was started in (a deploy hook starts it
# in the bare repository). Each of the two may hold the hook; a copy is replaced only when it is
# ai-space's own (its first comment line) and differs, by a rename, so the hook that is running
# right now keeps reading the file it started with.
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)/post-receive"
MARK="Bare-repo hook for git-push deploys"
for hook in "$1/repos/ai-space.git/hooks/post-receive" "${2:-}/hooks/post-receive"; do
  [ -f "$hook" ] || continue
  cmp -s "$SRC" "$hook" && continue
  if ! grep -q "$MARK" "$hook"; then
    echo "deploy hook: $hook is not ai-space's own; left as it is" >&2
    continue
  fi
  cp "$SRC" "$hook.new.$$"
  chmod 755 "$hook.new.$$"
  mv -f "$hook.new.$$" "$hook"
  echo "deploy hook: $hook updated from $SRC"
done
