/** The inbox notifications' words (src/main/features/notifications.ts and its Preferences section). */
export const en = {
  notificationsSection: "Notifications",
  notificationsBody: "New unread inbox threads of every saved Space. A click opens the thread's link, else the Inbox; Mark as Read and Done are on the notification where the system shows buttons (macOS). The first look at a Space only notes what is there, so connecting never brings back old messages.",
  notificationsBadge: "The unread count of every Space together is on the {where}, and in the {tray}'s menu.",
  notificationsDock: "Dock icon",
  notificationsTaskbar: "taskbar button",
  notificationsLauncher: "launcher icon (where the desktop shows one)",
  notificationsMenuBar: "menu bar",
  notificationsTray: "tray",
  notificationsUnreadTip: "{n} unread",
};

export const zh: Record<keyof typeof en, string> = {
  notificationsSection: "通知",
  notificationsBody: "每个已保存空间收件箱中新的未读消息。点击通知会打开消息的链接，没有链接则打开收件箱；系统显示按钮时（macOS），通知上有“标为已读”和“完成”。第一次查看一个空间时只记下已有的消息，所以连接时不会把旧消息再推一遍。",
  notificationsBadge: "所有空间的未读总数显示在{where}上，也显示在{tray}菜单中。",
  notificationsDock: "程序坞图标",
  notificationsTaskbar: "任务栏按钮",
  notificationsLauncher: "启动器图标（桌面支持时）",
  notificationsMenuBar: "菜单栏",
  notificationsTray: "托盘",
  notificationsUnreadTip: "{n} 条未读",
};
