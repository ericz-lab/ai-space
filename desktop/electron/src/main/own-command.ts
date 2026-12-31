import { app } from "electron";

/** The command that starts this client again: the AppImage's file, the installed program, or Electron with the app in development. */
export const ownCommand = () => `${process.env.APPIMAGE || process.execPath}${app.isPackaged ? "" : ` ${app.getAppPath()}`}`;
