import type { InstalledPlugin } from "@shared/types/manage";
import type { UpdateInfo } from "@shared/types/update";
import type { CacheGroupStats, AllCacheStats, NativePluginsOverview } from "@shared/types/manage";

export type { CacheGroupStats, AllCacheStats };

export interface ManageContract {
  platform: NodeJS.Platform;
  versions: NodeJS.ProcessVersions;

  events: {
    setFont(callback: (font: string | null) => void): void;
  };

  getFont(): Promise<string | null>;
  checkUpdate(ignoreCache?: boolean): Promise<UpdateInfo | null>;
  openLogFolder(): Promise<void>;

  pack: {
    getWebPackInfo(): Promise<{ commit: string; isRecommended: boolean }>;
    redownloadPackage(): Promise<void>;
  };
  plugins: {
    list(): Promise<InstalledPlugin[]>;
    remove(ids: string[]): Promise<void>;
  };
  /** Wine support for Windows native plugins. */
  nativePlugins: {
    overview(): Promise<NativePluginsOverview>;
    prefixSize(): Promise<number | null>;
    setEnabled(enabled: boolean): Promise<void>;
    setWineBinary(path: string): Promise<void>;
    setPipeBridge(enabled: boolean): Promise<void>;
    setPluginDisabled(slug: string, disabled: boolean): Promise<void>;
    restart(slug: string): Promise<void>;
    rebuildPrefix(): Promise<void>;
    reloadPage(): Promise<void>;
  };
  cache: {
    getStats(): Promise<AllCacheStats>;
    clearResources(category: "http" | "http:vacuum" | "lyrics" | "wasm"): Promise<void>;
  };
  protocol: {
    isClient(): Promise<boolean>;
    getClientName(): Promise<string>;
    setAsClient(isClient: boolean): Promise<void>;
  };
  gpu: {
    openInfo(): Promise<void>;
  };
  menu: {
    enableDefaultMenu(): Promise<void>;
  };
}
