/** Safari can report the IME confirmation key as keyCode 229 after compositionend. */
export const submitsChat = (key: string, shift: boolean, composing: boolean, keyCode: number) => key === "Enter" && !shift && !composing && keyCode !== 229;
