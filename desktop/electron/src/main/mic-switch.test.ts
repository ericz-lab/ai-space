import { expect, test } from "bun:test";
import { MicSwitch } from "./mic-switch.ts";

function make() {
  const log: string[] = [];
  const at = { granted: false };
  const mic = new MicSwitch({ granted: () => at.granted, openPane: () => log.push("pane"), restart: () => log.push("restart"), changed: () => log.push(mic.state) });
  return { at, log, mic };
}

test("refused, sent to the system's page, back with it on: said at once", () => {
  const { at, log, mic } = make();
  expect(mic.state).toBe("ok");
  mic.returned();
  mic.refused();
  mic.open();
  at.granted = true;
  mic.returned();
  expect(log).toEqual(["denied", "pane", "ok"]);
});

test("still refused after the page was opened: a restart is offered, and the page again at the next try", () => {
  const { log, mic } = make();
  mic.restart();
  mic.refused();
  mic.open();
  mic.returned();
  mic.restart();
  mic.refused();
  expect(log).toEqual(["denied", "pane", "restart", "restart", "denied"]);
  // Voice in any app: the client's window never came to the front.
  mic.open();
  mic.refused();
  expect(mic.state).toBe("restart");
});
