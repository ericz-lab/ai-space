/** Quick Chat's words (src/main/features/quick-chat.ts, its page and its Preferences section). */
export const en = {
  quickChatSection: "Quick Chat",
  quickChatShortcut: "Shortcut",
  quickChatShortcutOff: "Off",
  quickChatShortcutBody: "Opens Quick Chat over any app: a small window with an agent's chat, the same conversations as the panel's. Esc or a click elsewhere hides it; a reply being written goes on.",
  quickChatTaken: "Another app already uses {shortcut}, so it does not open Quick Chat. Pick another shortcut.",
  quickChatUnsupported: "This desktop does not let apps take a shortcut of their own (Wayland). Open Quick Chat from the tray, or bind a system shortcut to “{command} --quick-chat”.",
  quickChatChooseAgent: "Choose an Agent",
  quickChatSpaces: "Spaces",
  quickChatSignIn: "Sign in to this Space in the main window first.",
  quickChatUnreachable: "This Space cannot be reached right now.",
  quickChatNoAgents: "No agents yet. Sign in on the panel or check the connection.",
  quickChatOpenWindow: "Open the Main Window",
  quickChatServices: "Text from other apps: an aispace://chat?text=… link puts it into Quick Chat without sending it.",
};

export const zh: Record<keyof typeof en, string> = {
  quickChatSection: "快速对话",
  quickChatShortcut: "快捷键",
  quickChatShortcutOff: "关闭",
  quickChatShortcutBody: "在任何应用上方打开快速对话：一个小窗口，里面是智能体的对话，与面板中的对话相同。按 Esc 或点别处即隐藏，正在写的回复会继续。",
  quickChatTaken: "{shortcut} 已被另一个应用占用，因此无法打开快速对话。请换一个快捷键。",
  quickChatUnsupported: "此桌面（Wayland）不允许应用注册自己的快捷键。请从托盘打开快速对话，或为 “{command} --quick-chat” 绑定一个系统快捷键。",
  quickChatChooseAgent: "选择智能体",
  quickChatSpaces: "空间",
  quickChatSignIn: "请先在主窗口中登录此空间。",
  quickChatUnreachable: "暂时无法连接此空间。",
  quickChatNoAgents: "还没有智能体。请在面板中登录或检查连接。",
  quickChatOpenWindow: "打开主窗口",
  quickChatServices: "来自其他应用的文字：aispace://chat?text=… 链接会把它放进快速对话，但不会发送。",
};
