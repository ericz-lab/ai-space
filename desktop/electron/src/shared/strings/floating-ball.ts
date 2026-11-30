/**
 * The floating ball's words that core's table (src/core/i18n.ts: `floatingBall`,
 * `floatingBallShow`, `floatingBallHint`, `ballTop` … `ballLeft`, `ballDefault`, `ballNone`,
 * `ballAddInSettings`, `ballSendTo`, `ballSaveTo`, `ballHide`, `ballOnePicture`, `ballNotAPicture`,
 * `ballUnreadable`, `ballTooLarge`) does not have.
 */
export const en = {
  ballShow: "Show Floating Ball",
  ballSectionsFor: "Sections in {name}",
  ballNoSpace: "Connect to a Space to choose what the four sections open.",
  ballHubDrop: "A picture dropped on the middle of the dial goes to Space Assistant.",
  ballWayland: "AI Space runs natively on Wayland here (AI_SPACE_OZONE=wayland, or the desktop has no XWayland), where a window can neither stay above the others nor choose where it stands, so the ball cannot be shown. Without AI_SPACE_OZONE=wayland, AI Space runs through XWayland by itself.",
  ballXWayland: "This desktop runs Wayland: AI Space runs through XWayland so the ball can stay above other windows (under full-screen ones). Under fractional scaling its text is a little softer; AI_SPACE_OZONE=wayland runs it natively, without the ball.",
  ballModeMac: "Above every app, on every Space and beside full-screen apps, without taking the keyboard.",
  ballModeWin: "Above other windows (a tool window: not in the taskbar or Alt+Tab), without taking the keyboard; under an app in exclusive full screen.",
  ballModeX11: "Above other windows where the window manager allows it, without taking the keyboard.",
};

export const zh: typeof en = {
  ballShow: "显示悬浮球",
  ballSectionsFor: "{name} 的分区",
  ballNoSpace: "连接一个空间后，才能选择四个分区分别打开什么。",
  ballHubDrop: "把图片拖到转盘中间，会交给 Space 助手。",
  ballWayland: "AI Space 在这里以原生 Wayland 运行（设置了 AI_SPACE_OZONE=wayland，或桌面没有 XWayland），窗口既不能停在其他窗口之上，也不能自己决定位置，所以无法显示悬浮球。不设置 AI_SPACE_OZONE=wayland 时，AI Space 会自动通过 XWayland 运行。",
  ballXWayland: "这个桌面运行的是 Wayland：AI Space 通过 XWayland 运行，让悬浮球停在其他窗口之上（全屏窗口之下）。分数缩放下文字会略显模糊；设置 AI_SPACE_OZONE=wayland 可原生运行，但没有悬浮球。",
  ballModeMac: "停在所有应用之上，出现在每个桌面空间和全屏应用旁，不会抢走键盘。",
  ballModeWin: "停在其他窗口之上（工具窗口：不在任务栏和 Alt+Tab 中），不会抢走键盘；独占全屏的应用除外。",
  ballModeX11: "在窗口管理器允许时停在其他窗口之上，不会抢走键盘。",
};
