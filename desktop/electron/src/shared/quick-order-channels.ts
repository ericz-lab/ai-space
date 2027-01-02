/**
 * Quick Order's channels between its page's preload (src/preload/quick-order.ts) and the main process
 * (src/main/features/quick-order.ts). Apart from the rules (src/shared/quick-order.ts): a preload runs before the page
 * has a document, so it must bring nothing of the panel, which looks at it as it loads.
 */
export const QO = {
  view: "quick-order:view",
  resize: "quick-order:resize",
  send: "quick-order:send",
  pick: "quick-order:pick",
  remove: "quick-order:remove",
  edit: "quick-order:edit",
  close: "quick-order:close",
  open: "quick-order:open",
  screen: "quick-order:screen",
  showMain: "quick-order:show-main",
} as const;
