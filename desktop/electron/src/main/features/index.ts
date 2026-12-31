/**
 * Every feature of the client, in the order they register (desktop/electron/README.md#adding-a-feature).
 * A new feature is one file here exporting a `Feature` and one line in this list.
 */
import type { Feature } from "../ctx.ts";
import { browserFeature } from "./browser.ts";
import { connectionsFeature } from "./connections.ts";
import { deepLinksFeature } from "./deep-links.ts";
import { deskPetFeature } from "./desk-pet.ts";
import { desktopSelftestFeature } from "./desktop-selftest.ts";
import { deviceUsageFeature } from "./device-usage.ts";
import { downloadsFeature } from "./downloads.ts";
import { firstLaunchFeature } from "./first-launch.ts";
import { floatingBallFeature } from "./floating-ball.ts";
import { liveFeature } from "./live.ts";
import { liveDeskFeature } from "./livedesk.ts";
import { localSpaceFeature } from "./local-space.ts";
import { notificationsFeature } from "./notifications.ts";
import { pairingFeature } from "./pairing.ts";
import { permissionHelperFeature } from "./permission-helper.ts";
import { preferencesFeature } from "./preferences.ts";
import { previewFeature } from "./preview.ts";
import { quickChatFeature } from "./quick-chat.ts";
import { quickOrderFeature } from "./quick-order.ts";
import { trayFeature } from "./tray.ts";
import { updateFeature } from "./update.ts";
import { voiceFeature } from "./voice.ts";

export const FEATURES: Feature[] = [preferencesFeature, connectionsFeature, pairingFeature, firstLaunchFeature, localSpaceFeature, liveFeature, quickChatFeature, quickOrderFeature, notificationsFeature, downloadsFeature, deviceUsageFeature, trayFeature, deepLinksFeature, permissionHelperFeature, voiceFeature, liveDeskFeature, floatingBallFeature, deskPetFeature, desktopSelftestFeature, previewFeature, browserFeature, updateFeature];
