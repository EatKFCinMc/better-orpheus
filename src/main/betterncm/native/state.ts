/**
 * Electron-free view of native plugin states, shared by the manager and the
 * code that builds startup scripts and hijack lists.
 */
/** `skipped`: known not to work or to do nothing here; its JS still loads. */
export type NativePluginStatus = "ready" | "failed" | "skipped" | "unavailable";
export interface NativePluginState {
  status: NativePluginStatus;
  message?: string;
}

export const nativePluginStates = new Map<string, NativePluginState>();

/** Same slug rule as the page loader. */
export function pluginSlug(manifest: { slug?: string; name: string }) {
  return manifest.slug || manifest.name.replace(/[^a-zA-Z0-9 ]/g, "").replace(/ /g, "-");
}

export function getNativePluginStates(): Record<string, NativePluginState> {
  return Object.fromEntries(nativePluginStates);
}

/** Whether the page should treat this plugin's native part as present. */
export function isNativePluginActive(slug: string) {
  const status = nativePluginStates.get(slug)?.status;
  return status === "ready" || status === "failed" || status === "skipped";
}
