/**
 * What a previewed page may do: its scripts run without an origin, and it may offer a file to save.
 * The preview sends it as a policy (`PREVIEW_CSP`, api.ts) and the viewer's frames carry it as their
 * `sandbox`. A browser applies both, so a flag missing from either is off.
 */
export const PREVIEW_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-downloads";
