/** The client's browser's words (src/main/browser/). */
export const en = {
  browserMenu: "Browser",
  browserNewTab: "New tab",
  browserCloseTab: "Close tab",
  browserBack: "Back",
  browserForward: "Forward",
  browserReload: "Reload",
  browserAddress: "Search or enter an address",
  browserAgentHas: "An agent is working in this page",
  browserPersonHas: "You have this page",
  browserTake: "Take Over",
  browserGive: "Give Back",
};

export const zh: Record<keyof typeof en, string> = {
  browserMenu: "浏览器",
  browserNewTab: "新标签页",
  browserCloseTab: "关闭标签页",
  browserBack: "后退",
  browserForward: "前进",
  browserReload: "重新加载",
  browserAddress: "搜索或输入网址",
  browserAgentHas: "AI 正在操作这个页面",
  browserPersonHas: "页面现在由你操作",
  browserTake: "接管",
  browserGive: "交还给 AI",
};
