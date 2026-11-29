/**
 * The desk pet's words that core's table (desktop/linux/src/core/i18n.ts: `deskPet`,
 * `deskPetHint`, `deskPetWhere`, `deskPetInWindow`, `deskPetOnDesktop`, `deskPetSize`,
 * `petSmall` … `petLarge`, `petToDesktop`, `petToWindow`, `petHide`) does not have.
 */
export const en = {
  deskPetOff: "Off",
  deskPetWindowNote: "In the window it is the panel's own pet, with the panel's own settings. On the desktop, or off, the panel does not draw it.",
  deskPetSizeNote: "The size is the desktop pet's.",
  petWayland: "This desktop runs Wayland, where a window can neither stay above the others nor choose where it stands, so the pet stays in the window. Start AI Space with --ozone-platform=x11 to put it on the desktop through XWayland.",
  petXWayland: "Through XWayland the pet stays above other windows, but under full-screen ones.",
};

export const zh: typeof en = {
  deskPetOff: "不显示",
  deskPetWindowNote: "在窗口里时，它就是面板自己的宠物，用面板自己的设置。放到桌面上或不显示时，面板不再画它。",
  deskPetSizeNote: "大小只对桌面上的宠物生效。",
  petWayland: "这个桌面运行的是 Wayland，窗口既不能停在其他窗口之上，也不能自己决定位置，所以宠物只能留在窗口里。用 --ozone-platform=x11 启动 AI Space，可以通过 XWayland 把它放到桌面上。",
  petXWayland: "通过 XWayland 运行时，宠物会停在其他窗口之上，但在全屏窗口之下。",
};
