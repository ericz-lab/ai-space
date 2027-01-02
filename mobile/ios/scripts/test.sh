#!/bin/sh
# Builds and runs AISpaceTests (swift-testing) with swiftc for this Mac, from the Command Line
# Tools or Xcode. The tests cover the Foundation-only code in AISpace/Core and AISpace/Shared and
# the catalogue, page, desktop and share editor's stores; none of it needs an iOS SDK or a simulator.
set -eu
cd "$(dirname "$0")/.."

[ "$(uname -s)" = Darwin ] || { echo "the iOS client's tests run on macOS only" >&2; exit 1; }

DEV=$(xcode-select -p)
first() { for d in "$@"; do [ -e "$d" ] && { echo "$d"; return; }; done; }
FW=$(first "$DEV/Library/Developer/Frameworks" "$DEV/Platforms/MacOSX.platform/Developer/Library/Frameworks")
LIB=$(first "$DEV/Library/Developer/usr/lib" "$DEV/Platforms/MacOSX.platform/Developer/usr/lib")
PLUGINS=$(first "$DEV/usr/lib/swift/host/plugins/testing" "$DEV/Toolchains/XcodeDefault.xctoolchain/usr/lib/swift/host/plugins/testing")
[ -n "$FW" ] && [ -e "$FW/Testing.framework" ] || { echo "swift-testing not found under $DEV" >&2; exit 1; }

OUT=build/tests
mkdir -p "$OUT"
# shellcheck disable=SC2046
xcrun --sdk macosx swiftc -parse-as-library -swift-version 5 -module-name AISpaceTests \
  -target "$(uname -m)-apple-macos14.0" \
  -F "$FW" -Xlinker -rpath -Xlinker "$FW" ${LIB:+-Xlinker -rpath -Xlinker "$LIB"} \
  ${PLUGINS:+-plugin-path "$PLUGINS"} \
  $(find AISpace/Shared AISpace/Core -name '*.swift' | sort) AISpace/Live/CatalogueLoader.swift AISpace/Live/HubStores.swift AISpace/Live/ChatStore.swift AISpace/Live/ChatCardStore.swift AISpace/Live/OmniboxStore.swift AISpace/Live/TerminalSession.swift AISpace/Live/DesktopSession.swift AISpace/Live/DesktopStore.swift AISpace/Live/AppStoreStore.swift AISpace/Live/ShortcutsStore.swift AISpace/Live/RunFollow.swift AISpace/Live/OrdersStore.swift AISpace/Live/GatewayStore.swift AISpace/Live/StatusStore.swift AISpace/Live/AccountStore.swift AISpace/Live/AgentRingStore.swift AISpace/Live/WidgetCardStore.swift AISpace/Live/DelegationStore.swift AISpace/Live/SpaceFronts.swift AISpace/Live/PairingSession.swift AISpace/Live/SharedCaptureModel.swift AISpace/Live/ShareAccess.swift AISpace/Live/CapturePicture.swift AISpace/Live/PhoneWidgetReader.swift \
  $(find AISpaceTests -name '*.swift' | sort) scripts/TestMain.swift \
  -o "$OUT/AISpaceTests"
exec "$OUT/AISpaceTests" "$@"
