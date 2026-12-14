import { expect, test } from "bun:test";
import { PREVIEW_STATES, desktopPreviewPage, previewState } from "./desktop-preview.tsx";

test("the desktop preview's page takes its state, theme and language and nothing else from the address", () => {
  const html = desktopPreviewPage(new URL("http://localhost/?state=session-display&theme=light&lang=zh"));
  expect(html).toContain('data-theme="light"');
  expect(html).toContain('lang="zh"');
  expect(html).toContain('{"lang":"zh","state":"session-display"}');
  expect(html).toContain('class="dp-bar"');
  const odd = desktopPreviewPage(new URL("http://localhost/?state=%3Cscript%3E&theme=%3Cb%3E&chrome=0"));
  expect(odd).toContain('{"lang":"en","state":"home"}');
  expect(odd).toContain('data-theme="dark"');
  expect(odd).not.toContain('class="dp-bar"');
  expect(odd).not.toContain("<script>alert");
  expect(PREVIEW_STATES.every((s) => previewState(s) === s)).toBe(true);
});
