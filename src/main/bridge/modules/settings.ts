import { registerIpcHandlers } from "../register";
import { SettingsContract } from "@shared/contracts/settings-api";
import { kv, events } from "../../settings";
import { sendIfAlive } from "../../util/send";

// The Wine native plugin switches run plugin code as the user; they are only
// changed through the management panel's dedicated API.
const PROTECTED_PREFIX = "betterncm.nativePlugins.";
const isProtected = (key: string) => key.startsWith(PROTECTED_PREFIX);

export function registerSettingsHandlers(wnd: Electron.BrowserWindow) {
  registerIpcHandlers<SettingsContract>(wnd.webContents, "settings", {
    async get(event, key) {
      return await kv.get(key);
    },
    async set(event, key, value) {
      if (isProtected(key)) return false;
      return await kv.set(key, value);
    },
    async setMany(event, entries) {
      if (entries.some((entry) => isProtected(entry.key))) return entries.map(() => false);
      return await kv.setMany(entries);
    },
    async delete(event, key) {
      if (isProtected(key)) return false;
      return await kv.delete(key);
    },
    async deleteMany(event, key) {
      if (key.some(isProtected)) return key.map(() => false);
      return await kv.deleteMany(key);
    },
  });

  const unlistenChange = events.on("change", (e) => {
    LOGGER.debug({ key: e.data.key }, "Forwarded settings change");
    sendIfAlive(wnd, "settings.change", e.data.key, e.data.value);
  });
  const unlistenDelete = events.on("delete", (e) => {
    LOGGER.debug({ key: e.data.key }, "Forwarded settings deletion");
    sendIfAlive(wnd, "settings.delete", e.data.key);
  });

  wnd.on("closed", () => {
    unlistenChange();
    unlistenDelete();
  });
}
