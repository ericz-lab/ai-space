/**
 * The web panel as the client shows it: the panel's own page (src/web/main.tsx, its styles.css),
 * unchanged. It runs on aispace-ui://space-<id>/ and its requests to its own origin are answered by
 * the Space (src/main/proxy.ts), so it needs no change to run here. panel.html is its page.
 */
import "../../../../../src/web/styles.css";
import "../../../../../src/web/main.tsx";
