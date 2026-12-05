export interface CacheGroupStats {
  entryCount: number;
  sizeBytes: number;
  /** If this is provided, it means that `sizeBytes` is only the actual data size,
   * that is not the actual data size on disk (might still be occupied by leftover data).
   */
  sizeBytesOnDisk?: number;
}

export interface AllCacheStats {
  play: CacheGroupStats;
  http: CacheGroupStats;
  lyrics: CacheGroupStats;
  wasm: CacheGroupStats;
}

export interface InstalledPlugin {
  id: string;
  name: string;
  version: string;
  development: boolean;
  protected: boolean;
}

/** Wine support for Windows native BetterNCM plugins, as the panel shows it. */
export interface NativePluginsOverview {
  /** The switch in settings. */
  enabled: boolean;
  /** Whether the running page uses it (it changes on the next page load). */
  active: boolean;
  /** Forced on by `BETTER_ORPHEUS_NATIVE_PLUGINS=1`. */
  envOverride: boolean;
  needsReload: boolean;
  wineBinary: string;
  /** What an empty Wine path falls back to: the Flatpak's bundled Wine, or `wine`. */
  defaultWineBinary: string;
  wine: { ok: boolean; version?: string; message?: string };
  /** Host programs present, per architecture. */
  hostBinaries: { x64: boolean; x86: boolean };
  prefix: { path: string; ready: boolean };
  /** Named pipe relay to Linux Discord (`discord-ipc-N`). */
  pipeBridge: { enabled: boolean; running: boolean; pipes: string[] };
  plugins: {
    slug: string;
    name: string;
    arch?: "x64" | "x86";
    disabled: boolean;
    /** `off`: support is not active; `pending`: starts on the next page load. */
    status: "off" | "pending" | "ready" | "failed" | "skipped" | "unavailable";
    message?: string;
  }[];
}
