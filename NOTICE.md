# Notice

ai-space
Copyright (c) 2026 Nexia Global Limited

ai-space is licensed under the [Sustainable Use License 1.0](LICENSE). The licensor is Nexia Global
Limited. What that allows, and what needs a separate commercial license, is summarized in
[COMMERCIAL.md](COMMERCIAL.md).

## Files under the MIT License

These files are meant to be copied into apps that other people write, so they are under the
[MIT License](LICENSE-MIT) instead, and an app made from them is its author's own:

- `skills/space-app/templates/` and `skills/space-app/package-template/`, the app templates
  (`space app create` starts from the second one);
- `src/web/ui-kit/kit.css`, the Space Tiles stylesheet apps carry a copy of.

## Third-party software

Code that others wrote stays under its own license; the Sustainable Use License 1.0 does not apply to it.

In this repository:

| What | Where | License |
| --- | --- | --- |
| Termux terminal emulator and view | `mobile/android/app/src/main/java/dev/aispace/android/terminal/` | Apache-2.0 (`LICENSE-APACHE-2.0.txt` there) |
| The vendors' marks, path data from Lobe Icons (https://github.com/lobehub/lobe-icons). The marks are trademarks of their owners, shown only to name each vendor | `src/web/VendorMark.tsx` | MIT (its text is in that file) |
| Gradle wrapper | `mobile/android/gradlew`, `gradlew.bat`, `gradle/wrapper/` | Apache-2.0 |

Fetched at build time and shipped inside the downloads:

| What | Shipped in | License |
| --- | --- | --- |
| Bun | the Server archives (`runtime/`) | MIT, with the components its own license file lists |
| react, react-dom | the web panel, the Electron client | MIT |
| katex, with its fonts | the web panel, the Electron client | MIT |
| commander, which katex depends on for its command line | the Server archives | MIT |
| @xterm/xterm, @xterm/addon-fit | the web terminal, the Electron client | MIT |
| @earendil-works/pi-tui, with marked, marked-cjk-friendly and get-east-asian-width | the Server archives (`space` in a terminal) | MIT |
| croner | the scheduler, the Electron client (in the panel it bundles) | MIT |
| werift, with code ported from libwebrtc in it | the Server archives (the Remote Desktop's UDP path) | MIT, named in its `package.json` only (its source: https://github.com/shinyoshiaki/werift-webrtc); libwebrtc BSD-3-Clause (`THIRD_PARTY_LICENSES_LIBWEBRTC.txt` in the package) |
| mediabunny, which werift depends on | the Server archives | MPL-2.0 (its source: https://github.com/Vanilagy/mediabunny) |
| uqr | the Server archives (the pairing QR codes) | MIT |
| ieee754, which werift depends on through buffer | the Server archives | BSD-3-Clause |
| buffer, base64-js, multicast-dns, dns-packet, thunky, @leichtgewicht/ip-codec and two `@types` packages, werift's other dependencies | the Server archives | MIT |
| Electron, with Chromium and Node.js inside it | the Electron client (`desktop/electron`) | MIT; Chromium's and Node.js's own licenses are `LICENSE` and `LICENSES.chromium.html` in every package of it |
| uiohook-napi, with libuiohook compiled into its prebuilt `.node` files | the Electron client's key hook, unpacked beside `app.asar` so the library can be replaced | MIT; libuiohook LGPL-3.0-or-later (its source: https://github.com/kwhat/libuiohook) |
| SwiftTerm | the iPhone client | MIT |
| AndroidX, Jetpack Compose, kotlinx.coroutines, OkHttp | the Android client | Apache-2.0 |

Each package's full license text is in its own distribution (`node_modules/<package>/` in a Server
archive). The phone clients' dependencies are declared in their build files (`mobile/android/app/build.gradle.kts`,
`mobile/ios/project.yml`, `mobile/ios/scripts/swiftterm.sh`); the Electron client's in
`desktop/electron/package.json` (Bun bundles them into the app, apart from Electron and the key hook).
