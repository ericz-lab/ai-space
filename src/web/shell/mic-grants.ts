/** Which apps the person let have the microphone inside the Space (docs/permissions.md#the-microphone), as the Server keeps them. */
import type { MicGrantsView } from "../../space/permissions/microphone.ts";
import type { SwitchValue } from "../../space/permissions/types.ts";
import { getJson, sendJson } from "../api.ts";

const PATH = "/api/permissions/microphone";
export const micGrants = () => getJson<MicGrantsView>(PATH);
export const micGrant = async (app: string): Promise<SwitchValue> => (await micGrants()).apps.find((a) => a.app === app)?.value ?? "ask";

type Changed = (app: string, value: SwitchValue) => void;
const listeners = new Set<Changed>();
/** Hears each change made on this page: an app that lost it stops listening at once. */
export function onMicGrant(fn: Changed): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
export function setMicGrant(app: string, value: SwitchValue): Promise<MicGrantsView> {
  for (const l of listeners) l(app, value);
  return sendJson<MicGrantsView>("PUT", PATH, { app, value });
}
