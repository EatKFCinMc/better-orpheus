import type { Icons } from "../common/icons.ts";

/**
 * Shared packaging metadata: the single source of truth for the values the
 * makers and builders need that `package.json` does not already provide.
 *
 * npm identity — `name`, `version`, `description`, `license`, `author` — stays
 * in `package.json`, which every builder already receives and falls back to.
 * Only overrides and gaps live here, so no format restates another's value.
 *
 * The desktop entry is deliberately *not* covered: its text is written as-is by
 * `packaging/resources/open-orpheus.desktop.ejs`.
 */

/** Flatpak build controls (the maker's config and the Flathub manifest). */
export interface FlatpakMetadata {
  /** Freedesktop runtime version (e.g. `26.08`). */
  runtimeVersion: string;
  /** Electron base-app version (e.g. `26.08`). */
  baseVersion: string;
  /** Permissions granted to the sandbox. */
  finishArgs: string[];
  /** Extra manifest modules appended before the app module (currently none). */
  modules?: unknown[];
  /** The Flatpak variant that bundles Wine for Windows native plugins. */
  wine: FlatpakWineMetadata;
}

/** A pinned portable (new WoW64, 64-bit libraries only) Wine build. */
export interface FlatpakWineMetadata {
  version: string;
  url: string;
  sha256: string;
  /** Extra permissions on top of `finishArgs`, for what native plugins reach. */
  finishArgs: string[];
}

/** Windows installer naming: `package.json`'s `name` is not a shortcut name. */
export interface SquirrelMetadata {
  /** Shortcut/executable name (no dashes). */
  name: string;
  /** Displayed title. */
  title: string;
  /** Installer icon. */
  setupIcon: string;
}

export interface Metadata {
  /** Reverse-DNS application ID: the Flatpak ID, the AppStream `<id>` and the installed desktop ID. */
  appId: string;
  /** Project homepage: the Debian `Homepage:` field and the RPM `URL:` field. */
  homepage: string;
  /** One-line summary: the RPM `Summary:` field and the Windows installer description. */
  summary: string;
  /** Multi-line description for the Debian control `Description:` field. */
  description: string;
  /** Icons installed by every format, as a `size -> path relative to the project root` map. */
  icons: Icons;
  squirrel: SquirrelMetadata;
  flatpak: FlatpakMetadata;
}

export const metadata: Metadata = {
  appId: "io.github.eatkfcinmc.better-orpheus",
  homepage: "https://github.com/EatKFCinMc/better-orpheus",
  summary: "An open-source Netease Cloud Music client",
  description:
    "An open-source Netease Cloud Music client\n" +
    "An open-source implementation of Netease Cloud Music's Orpheus browser host.",
  icons: {
    "256x256": "assets/icon_256.png",
    "512x512": "assets/icon_512.png",
    scalable: "assets/icon.svg",
  },
  squirrel: {
    // Keep the installer identity aligned with the Windows AppUserModelID in src/main.ts.
    name: "BetterOrpheus",
    title: "Better Orpheus",
    setupIcon: "assets/icon_256.ico",
  },
  flatpak: {
    runtimeVersion: "26.08",
    baseVersion: "26.08",
    finishArgs: [
      "--socket=wayland",
      "--socket=fallback-x11",
      "--share=ipc",
      "--device=dri",
      "--socket=pulseaudio",
      "--share=network",
      "--talk-name=org.kde.StatusNotifierWatcher",
      "--own-name=io.github.EatKFCinMc.BetterOrpheus",
    ],
    wine: {
      version: "11.23",
      url: "https://github.com/Kron4ek/Wine-Builds/releases/download/11.23/wine-11.23-amd64-wow64.tar.xz",
      sha256: "9f5cda8a0f5f8ca0e08337fd133952ae49f0eddf9f63a6879ccec47cdfcc294d",
      // The named pipe bridge connects plugins to Discord's IPC sockets, at the
      // top of XDG_RUNTIME_DIR for native clients or under their own sandbox
      // directory for Flatpak ones (see discordSocketDirs in
      // src/main/betterncm/native/broker.ts).
      finishArgs: [
        // Wine's 32-bit (WoW64) processes make i386 syscalls, which the
        // sandbox's seccomp filter kills with SIGSYS unless multiarch is on.
        "--allow=multiarch",
        ...Array.from({ length: 10 }, (_, n) => `--filesystem=xdg-run/discord-ipc-${n}`),
        "--filesystem=xdg-run/app/com.discordapp.Discord:ro",
        "--filesystem=xdg-run/app/com.discordapp.DiscordCanary:ro",
        "--filesystem=xdg-run/app/dev.vencord.Vesktop:ro",
        "--filesystem=xdg-run/.flatpak/dev.vencord.Vesktop/xdg-run:ro",
      ],
    },
  },
};
