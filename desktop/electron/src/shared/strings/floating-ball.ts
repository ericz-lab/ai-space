/**
 * The floating ball's words that core's table (desktop/linux/src/core/i18n.ts: `floatingBall`,
 * `floatingBallShow`, `floatingBallHint`, `ballTop` … `ballLeft`, `ballDefault`, `ballNone`,
 * `ballAddInSettings`, `ballSendTo`, `ballSaveTo`, `ballHide`, `ballOnePicture`, `ballNotAPicture`,
 * `ballUnreadable`, `ballTooLarge`) does not have.
 */
export const en = {
  ballShow: "Show Floating Ball",
  ballSectionsFor: "Sections in {name}",
  ballNoSpace: "Connect to a Space to choose what the four sections open.",
  ballHubDrop: "A picture dropped on the middle of the dial goes to Space Assistant.",
  ballWayland: "This desktop runs Wayland, where a window can neither stay above the others nor choose where it stands, so the ball cannot be shown. Start AI Space with --ozone-platform=x11 to run it through XWayland.",
  ballXWayland: "Through XWayland the ball stays above other windows, but under full-screen ones.",
};

export const zh: typeof en = {
  ballShow: "显示悬浮球",
  ballSectionsFor: "{name} 的分区",
  ballNoSpace: "连接一个空间后，才能选择四个分区分别打开什么。",
  ballHubDrop: "把图片拖到转盘中间，会交给 Space 助手。",
  ballWayland: "这个桌面运行的是 Wayland，窗口既不能停在其他窗口之上，也不能自己决定位置，所以无法显示悬浮球。用 --ozone-platform=x11 启动 AI Space，可以通过 XWayland 运行它。",
  ballXWayland: "通过 XWayland 运行时，悬浮球会停在其他窗口之上，但在全屏窗口之下。",
};
