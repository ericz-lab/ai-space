import { describe, expect, test } from "bun:test";
import { type AssistantImpl, createQueue } from "./queue.ts";

const recorder = () => {
  const calls: string[] = [];
  const impl: AssistantImpl = {
    open: () => calls.push("open"),
    close: () => calls.push("close"),
    mount: () => calls.push("mount"),
    pageChanged: () => calls.push("page"),
    offerSelection: (t) => calls.push(`selection:${t}`),
    configured: () => calls.push("configured"),
  };
  return { calls, impl };
};
const el = { appendChild() {} } as unknown as Element;

describe("window.SpaceAssistant before the drawer is there", () => {
  test("calls made early are replayed in order once it attaches; page changes once", () => {
    let loads = 0;
    const q = createQueue({ load: () => loads++ });
    q.api.setScope("note:1");
    q.api.refreshContext();
    q.api.offerSelection("three lines");
    q.api.open();
    expect(loads).toBe(0); // the Space has not answered yet
    q.ready(true);
    expect(loads).toBe(1);
    expect(q.state.isOpen()).toBe(true);
    const { calls, impl } = recorder();
    q.attach(impl);
    expect(calls).toEqual(["page", "selection:three lines", "open"]);
    q.api.close();
    expect(calls.at(-1)).toBe("close");
    expect(q.state.scope()).toBe("note:1");
  });
  test("main.js is fetched once, on the first open or mount, never before", () => {
    let loads = 0;
    const q = createQueue({ load: () => loads++ });
    q.ready(true);
    q.api.setScope("x");
    expect(loads).toBe(0);
    q.api.open();
    q.api.open();
    expect(loads).toBe(1);
  });
  test("a close before the drawer is there cancels the open", () => {
    const q = createQueue({ load() {} });
    q.ready(true);
    q.api.open();
    q.api.close();
    expect(q.state.isOpen()).toBe(false);
    const { calls, impl } = recorder();
    q.attach(impl);
    expect(calls).toEqual([]);
  });
  test("mount takes the dock action away and loads", () => {
    let mounted = null as Element | null;
    let loads = 0;
    const q = createQueue({ load: () => loads++, inlineMounted: (e) => { mounted = e; } });
    q.ready(true);
    q.api.mount(el);
    expect(mounted).toBe(el);
    expect(q.state.inline()).toBe(el);
    expect(loads).toBe(1);
    const { calls, impl } = recorder();
    q.attach(impl);
    expect(calls).toEqual(["mount"]);
  });
  test("configure is state: merged, read when needed; bad actions dropped", () => {
    const q = createQueue({ load() {} });
    const context = () => ({ summary: "S" });
    q.api.configure({ context });
    q.api.configure({ actions: [{ label: "Insert", run() {} }, { label: 3 } as never] });
    expect(q.state.setup().context).toBe(context);
    expect(q.state.setup().actions).toHaveLength(1);
    const { calls, impl } = recorder();
    q.ready(true);
    q.attach(impl);
    q.api.configure({});
    expect(calls).toEqual(["configured"]);
  });
  test("off: every call does nothing", () => {
    let loads = 0;
    const q = createQueue({ load: () => loads++ });
    q.api.open();
    q.ready(false);
    q.api.open();
    q.api.mount(el);
    expect(loads).toBe(0);
    expect(q.state.isOpen()).toBe(false);
  });
  test("the same scope again is no change", () => {
    const q = createQueue({ load() {} });
    q.ready(true);
    const { calls, impl } = recorder();
    q.attach(impl);
    q.api.setScope("a");
    q.api.setScope("a");
    q.api.setScope(null);
    expect(calls).toEqual(["page", "page"]);
  });
});
