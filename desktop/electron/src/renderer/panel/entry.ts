/**
 * The web panel as the client shows it: the panel's own page (src/web/main.tsx, its styles.css),
 * unchanged. It runs on aispace-ui://space-<id>/ and its requests to its own origin are answered by
 * the Space (src/main/proxy.ts), so it needs no change to run here. panel.html is its page.
 *
 * Two things are put in place before the panel runs: `WebSocket` for its own origin (ws-shim.ts),
 * which the scheme has none of, and the panel's side of the window (host.ts: the bar's library and
 * screens, its look, the built-in pages open in it, a trackpad swipe). The client's own sections
 * join the panel's Settings page (settings-host.tsx, over frame-bridge.ts). Imports run in order, so
 * they are there when the panel's modules load.
 */
import "./ws-install.ts";
import "./host.ts";
// The client's own settings in the panel's Settings page, over a bridge through the window's page.
import "./frame-bridge.ts";
import "./settings-host.tsx";
import "../../../../../src/web/styles.css";
import "../../../../../src/web/main.tsx";
