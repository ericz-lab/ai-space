/** The question before a page with unsaved changes is left (src/main/leave.ts). */
export const en = {
  leaveOne: "Leave “{name}”?",
  leaveOneBody: "Changes you made there may not be saved.",
  leaveMany: "Leave {n} pages?",
  leaveManyBody: "Changes you made in them may not be saved.",
  leaveMore: "and {n} more",
  leaveLeave: "Leave",
  leaveStay: "Stay",
};

export const zh: Record<keyof typeof en, string> = {
  leaveOne: "离开“{name}”？",
  leaveOneBody: "你在里面做的更改可能不会保存。",
  leaveMany: "离开 {n} 个页面？",
  leaveManyBody: "你在这些页面里做的更改可能不会保存。",
  leaveMore: "还有 {n} 个",
  leaveLeave: "离开",
  leaveStay: "留下",
};
