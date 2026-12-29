/**
 * Components an agent makes (docs/unified-shell.md#components), shared with the shell: one HTML document
 * with versions and one JSON state, drawn in a sandboxed frame wherever it is shown.
 */
export type ComponentView = {
  id: string;
  title: string;
  version: number;
  /** The agent that made it, and the conversation it was made in when known. */
  agent: string | null;
  conversationId: string | null;
  createdAt: number;
  updatedAt: number;
};

/**
 * A line a tool prints to show something in the conversation; the shell draws it there. The marker is
 * the whole line: inside a sentence or a quoted string it is only mentioned (a page of docs, source).
 */
export const SHOW_RE = /^\s*\[\[show (widget|component|dashboard|app):([A-Za-z0-9._/@:-]+)\]\]\s*$/;
export const showLine = (kind: "widget" | "component" | "dashboard" | "app", id: string) => `[[show ${kind}:${id}]]`;
