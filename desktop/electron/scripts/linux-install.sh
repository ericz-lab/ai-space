#!/bin/sh
# Installs AI Space Desktop for Linux for this user, from the unpacked tarball this script is in
# (package.ts puts it there as install.sh). The AppImage needs none of this.
#   ~/.local/share/ai-space/app                       the app (replaced on every install)
#   ~/.local/bin/ai-space                             the launcher
#   ~/.local/share/applications/ai-space.desktop      the menu entry and the aispace:// handler
#   its icon is the app's own ai-space.png (1024 px, named by its path in the entry)
# It also removes what the retired GJS client installed under the id dev.ai_space.Desktop, so the
# menu has one AI Space. `install.sh --uninstall` removes the files above. Neither touches a Space,
# the settings (~/.config/ai-space) or this computer's Server.
set -eu

NAME=ai-space
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
DEST="$DATA/ai-space/app"
BIN="$HOME/.local/bin"
ENTRY="$DATA/applications/$NAME.desktop"
here=$(cd "$(dirname "$0")" && pwd)

refresh() {
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q "$DATA/applications" || true
}

# The GJS client's files (its own install.sh), which this client replaces.
retired() {
  old=dev.ai_space.Desktop
  rm -f "$DATA/applications/$old.desktop" "$DATA/icons/hicolor/scalable/apps/$old.svg" "$DATA/metainfo/$old.metainfo.xml"
}

if [ "${1:-}" = "--uninstall" ]; then
  rm -rf "$DEST"
  rm -f "$BIN/$NAME" "$ENTRY"
  refresh
  echo "AI Space Desktop removed. Your Spaces and settings stay in ~/.config/ai-space."
  exit 0
fi

[ -x "$here/$NAME" ] && [ -f "$here/$NAME.png" ] || { echo "install.sh: run it from the unpacked ai-space-desktop tarball" >&2; exit 1; }

if [ "$here" != "$DEST" ]; then
  rm -rf "$DEST.new"
  mkdir -p "$(dirname "$DEST")"
  cp -a "$here" "$DEST.new"
  rm -rf "$DEST"
  mv "$DEST.new" "$DEST"
fi

mkdir -p "$BIN" "$(dirname "$ENTRY")"
cat >"$BIN/$NAME" <<LAUNCHER
#!/bin/sh
exec "$DEST/$NAME" "\$@"
LAUNCHER
chmod 0755 "$BIN/$NAME"
# StartupWMClass is the window's WM_CLASS (the executable's name), so the dock groups the window under this entry.
cat >"$ENTRY" <<DESKTOP
[Desktop Entry]
Type=Application
Name=AI Space
Comment=Your Space's apps, agents, chat and inbox
Comment[zh_CN]=你的空间里的应用、智能体、对话和收件箱
Exec="$DEST/$NAME" %U
Icon=$DEST/$NAME.png
Terminal=false
Categories=Utility;
MimeType=x-scheme-handler/aispace;
StartupWMClass=$NAME
DESKTOP
retired
refresh
echo "AI Space Desktop installed in $DEST: open it from the menu, or run $NAME."
