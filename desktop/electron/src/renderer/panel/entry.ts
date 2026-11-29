/**
 * The web panel as the client shows it: the panel's own page (src/web/main.tsx, its styles.css),
 * unchanged. It runs on aispace-ui://space-<id>/ and its requests to its own origin are answered by
 * the Space (src/main/proxy.ts), so it needs no change to run here. panel.html is its page.
 *
 * One thing is put in place before the panel runs: `WebSocket` for its own origin (ws-shim.ts),
 * which the scheme has none of. Imports run in order, so it is there when the panel's modules load.
 */
import "./ws-install.ts";
import "../../../../../src/web/styles.css";
import "../../../../../src/web/main.tsx";
