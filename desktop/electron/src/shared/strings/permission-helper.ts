/** The permission helper's words (src/main/features/permission-helper.ts, src/renderer/permission-helper/). */
export const en = {
  permissionHelper: "Allow a permission",
  permissionHelperAccessibility: "Allow Accessibility",
  permissionHelperScreen: "Allow Screen Recording",
  permissionHelperDrag: "Drag this icon into the list in System Settings.",
  permissionHelperStale: "In the list but not working? Remove it with “−”, then drag it in again.",
  permissionHelperAllowed: "Allowed",
  permissionHelperRestart: "Allowed. It takes effect once {app} restarts.",
  permissionHelperRestartNow: "Restart {app}",
  permissionHelperClose: "Close",
};

export const zh: Record<keyof typeof en, string> = {
  permissionHelper: "授予权限",
  permissionHelperAccessibility: "允许辅助功能",
  permissionHelperScreen: "允许录屏",
  permissionHelperDrag: "把这个图标拖进系统设置的列表中。",
  permissionHelperStale: "列表中已有但不起作用？先用“−”移除，再拖进去。",
  permissionHelperAllowed: "已允许",
  permissionHelperRestart: "已允许，重启 {app} 后生效。",
  permissionHelperRestartNow: "重启 {app}",
  permissionHelperClose: "关闭",
};
