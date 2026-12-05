# Contributing to Better Orpheus

[中文版](./CONTRIBUTING.md)

First off, thank you for taking the time to contribute to Better Orpheus! Whether it's filing a bug report, improving documentation, or submitting code, every contribution matters.

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Project Overview](#project-overview)
- [Submitting Issues](#submitting-issues)
- [Submitting Pull Requests](#submitting-pull-requests)
- [Development Setup](#development-setup)

## Code of Conduct

Please be kind and respectful in all interactions. We want Better Orpheus to be a welcoming community for everyone. See [CODE_OF_CONDUCT_en.md](./CODE_OF_CONDUCT_en.md) for the full text.

## Project Overview

Better Orpheus is an Electron-based host for Netease Cloud Music's Orpheus browser runtime. It does not modify or reimplement the client logic — instead it provides a cross-platform runtime environment for the original Orpheus web application, with a focus on **interoperability**.

### Tech Stack

| Layer           | Technology                                                                |
| --------------- | ------------------------------------------------------------------------- |
| App Shell       | Electron + Node                                                           |
| Native Modules  | Rust (napi-rs / WebAssembly), managed via Cargo workspace                 |
| Renderer UI     | Svelte 5 + Tailwind CSS (`gui/`, including settings, context menus, etc.) |
| Build Tools     | Electron Forge + Vite                                                     |
| Package Manager | pnpm workspace                                                            |
| Native Plugins  | Optional: Wine ≥ 10.1 + Rust (Windows host cross-compiled with mingw-w64) |

### Directory Structure

```
better-orpheus/
├── src/                    # Electron main process & preload
│   ├── main.ts             # App entry point, single-instance lock, protocol registration
│   ├── preload.ts          # Renderer bridge entry
│   ├── main/               # Main process logic (window, IPC, networking, cache...)
│   │   ├── bridge/         # Bridge main-process side (IPC registration & window modules)
│   │   ├── calls/          # IPC command handlers (winhelper, app, etc.)
│   │   ├── packs/          # WebPack / SkinPack loaders
│   │   ├── betterncm/      # BetterNCM main-process host (plugin installation, betterncm:// protocol, injection, IPC)
│   │   │   └── native/     # Optional Wine native plugin support: host processes, call routing, named pipe bridge
│   │   ├── menu.ts         # Context menu management (Electron BrowserWindow)
│   │   ├── orpheus.ts      # orpheus:// custom protocol
│   │   ├── window.ts       # BrowserWindow management
│   │   └── ...             # Networking, crypto, download, cache, tray, etc.
│   ├── betterncm/          # BetterNCM page runtime, plugin loader, browser API adapters, native plugin shim
│   ├── preload/            # Preload-exposed APIs (channel bridge)
│   │   ├── bridge.ts       # Typed bridge exposure (exposeApi)
│   │   └── ...             # Playback control, music recognition, IM bridge, etc.
│   ├── shared/             # Code shared across processes (contracts, types, utilities)
│   │   ├── contracts/      # Bridge contracts (*-api.ts)
│   │   ├── types/          # Cross-process shared types
│   │   └── ...             # CallDispatcher, common utilities
│   └── worklets/           # AudioWorklet processors
├── gui/                    # Svelte frontend (settings, desktop lyrics, context menus, etc.)
│   └── src/
│       ├── routes/         # Page routes
│       │   ├── (transparent)/ # Transparent window routes (menu, desktop-lyrics, mini-player)
│       │   └── ...         # Debug, package management, protocol config, desktop lyrics settings, etc.
│       └── lib/            # Shared components & utilities
│           └── ...         # Bridge Proxy, UI components, Svelte hooks, etc.
├── modules/                # Native modules (Rust + napi-rs, some compiled to WebAssembly)
│   ├── ui/                 # System font enumeration
│   ├── database/           # SQLite database bindings (with pinyin collation)
│   ├── window/             # Cross-platform window utilities (deep Linux integration: Wayland/X11 protocol interception, input regions, cursor capture)
│   ├── audio-effect/       # Audio effect processing (WebAssembly, used by AudioWorklet)
│   ├── av3a/               # AV3A (Audio Vivid) decoder
│   ├── dbus/               # Linux D-Bus integration (generic client, MPRIS media session, lyrics service)
│   ├── nowplaying/         # macOS media session (MPNowPlayingInfoCenter)
│   ├── sys-win32/          # Windows media session (SMTC) and scheduled power-off
│   └── native-host/        # Optional: native plugin host run under Wine, bncm-host.exe and a fake libcef.dll (separate Cargo workspace)
├── chromatic/              # Upstream BetterNCM (Git submodule, pinned)
├── plugins/                # Electron Forge plugins & Makers (deb / rpm / flatpak, logging, etc.)
├── scripts/                # Build scripts (module compilation, Flatpak, etc.)
├── packaging/              # Per-platform packaging configuration
├── data/                   # Development runtime data (resources, cache, logs)
└── patches/                # Dependency patches
```

### Architecture Overview

```mermaid
flowchart TB
    subgraph Electron
        main[Main Process main.ts]
        preload[preload.ts<br/>→ window.channel]
        renderer[NCM Orpheus Web App<br/>orpheus://orpheus/...]
        bridge_ct[Bridge Contracts<br/>contracts/*-api.ts]
        bridge_pl[Preload Side<br/>exposeApi → _call / _on]
        bridge_rr[Renderer Side<br/>getBridge → typed Proxy]
        gui_windows["GUI Windows<br/>gui://frontend/...<br/>(menu / settings / desktop lyrics / mini player)"]
    end

    subgraph Native["Rust Native Modules (napi-rs)"]
        db[Database<br/>SQLite + pinyin collation]
        win[Cross-platform Window Utils<br/>Linux: Wayland/X11 interception<br/>input regions / cursor capture]
        fonts[System Font Enumeration]
    end

    subgraph Wine["Wine (optional)"]
        host["bncm-host.exe<br/>native plugin DLL + fake libcef.dll"]
        broker["bncm-host.exe --broker<br/>named pipe bridge"]
    end

    renderer -->|window.channel| preload
    preload -->|ipcRenderer| main
    bridge_ct -.->|type constraint| bridge_pl
    bridge_ct -.->|type constraint| bridge_rr
    bridge_pl -->|contextBridge| gui_windows
    gui_windows -->|"api.pull() / api.events.*"| bridge_rr
    bridge_rr -->|ipcRenderer.invoke| main
    bridge_rr -->|ipcRenderer.on| main
    main -->|napi binding| db
    main -->|napi binding| win
    main -->|napi binding| fonts
    renderer -->|"BetterNCM plugins<br/>betterncm_native"| preload
    main -->|TCP loopback| host
    main -->|TCP loopback| broker
    broker -->|Unix socket| discord[Linux Discord RPC]
```

- **Main Process** (`src/main/`) is the control center: manages BrowserWindow lifecycle, registers the `orpheus://` protocol, handles network requests, and dispatches IPC calls.
- **Main Window Preload** (`src/preload.ts`) exposes `window.channel`, exclusively for the NCM Orpheus web app, using a CallDispatcher-based command dispatch pattern.
- **Bridge Framework** (contracts in `src/shared/contracts/`, main side in `src/main/bridge/`, preload exposure in `src/preload/bridge.ts`) is the typed RPC layer between the main process and GUI windows, with four cooperating layers:
  1. **Contract Layer** (`src/shared/contracts/*-api.ts`) — TypeScript interfaces defining each window's full API surface (method signatures, event signatures, sync values), shared between main and renderer for type safety.
  2. **Preload Side** (`src/preload/bridge.ts` → `exposeApi(prefix, syncValues)`) — exposes raw `_call(channel, ...args)` and `_on(event, callback)` primitives via `contextBridge`; each window's preload (`src/windows/*.ts`) calls it as needed.
  3. **Renderer Side** (`gui/src/lib/bridge.ts` → `getBridge<T>(name)`) — uses a Proxy to map property access to channel paths: `api.cache.getStats()` → `_call("cache.getStats")`, `api.events.lyricsUpdate(cb)` → `_on("lyricsUpdate", cb)`, providing full type inference and IDE autocompletion.
  4. **Main Side** (`src/main/bridge/register.ts` → `registerIpcHandlers(wc, prefix, handlers)`) — walks the handler object tree, automatically registering `ipc.handle()` for each leaf function; the `events` subtree is excluded (push-from-main only).
- **GUI** (`gui/`) is a Svelte SPA responsible for settings, desktop lyrics, context menus, mini player, and all auxiliary UI, loaded via the `gui://` protocol. Menus are rendered as transparent frameless BrowserWindows (using a fullscreen overlay approach on Wayland due to protocol limitations).
- **BetterNCM Compatibility Layer** (`src/betterncm/`, `src/main/betterncm/`) injects the BetterNCM runtime into the main window, loads BetterNCM plugins from the plugin market, and serves plugin files and host APIs over the `betterncm://` protocol. The upstream framework is pinned as a Git submodule in `chromatic/` and transformed into `assets/betterncm/` by `pnpm build:betterncm`.
- **Windows Native Plugins** (optional, off by default, enabled from the "Plugins" menu of the management window): some BetterNCM plugins ship Windows DLLs. Better Orpheus runs them unmodified: `bncm-host.exe` loads the DLL in a dedicated Wine prefix (`<data dir>/betterncm/wineprefix`) next to a fake `libcef.dll` that implements a subset of the CEF C API. The page's calls into native APIs go through a synchronous preload IPC to the main process and then over TCP loopback to the host process; the plugin's callbacks into the page travel back the same way. The main-process side lives in `src/main/betterncm/native/`, the Windows side in `modules/native-host/`. `bncm-host.exe --broker` is the named pipe bridge, connecting the plugin's `\\.\pipe\discord-ipc-N` to Discord's Unix socket on Linux. The Flatpak sandbox has no system Wine, so the Flatpak comes in two variants: the regular one has no Wine, while `*_wine.flatpak` bundles a pinned portable Wine in `/app/wine` and runs native plugins directly.
- **Native Modules** (`modules/`) provide low-level capabilities to the Electron main process via napi-rs: SQLite database (with Chinese pinyin collation), cross-platform window utilities (deep Linux integration for Wayland/X11 protocol interception, input region control, window dragging, cursor capture), system font enumeration, AV3A audio decoding, and per-platform system integrations (`dbus/` generic D-Bus client + MPRIS + lyrics service, `nowplaying/`, `sys-win32/` Windows media session and scheduled power-off); `audio-effect/` is compiled to WebAssembly and consumed by the AudioWorklet in `src/worklets/`.

### Key Concepts

- **Pack Files**: Netease's `.ntpk` / `.pack` resource format, containing HTML, JS, CSS, images, and other Orpheus runtime assets. Better Orpheus automatically downloads them from Netease's CDN on first launch and stores them in `{userData}/package/`.
- **Custom Protocols**: The project registers four privileged schemes — `orpheus://` (the web app itself), `gui://` (Svelte auxiliary UI), `audio://` (audio streaming), and `betterncm://` (BetterNCM plugin files and host APIs) — all supporting Fetch API and CORS.
- **BetterNCM Plugins**: installed in `<data dir>/betterncm/plugins/`. Pure JS plugins run directly in the main window. For native plugins that ship Windows DLLs, the native part loads only when Windows native plugin support is enabled; otherwise the plugin's UI part still loads and the loader reports that the support needs to be enabled.
- **Menu Rendering**: Context menus use Electron BrowserWindows (frameless, transparent, always-on-top) loading the `gui://frontend/menu` route. On non-Wayland environments, a positioned popup window is used; on Wayland, a fullscreen transparent overlay with cursor capture is used due to protocol constraints.

## Submitting Issues

Issues are the main channel for reporting bugs, suggesting features, and discussing the project's direction. Before opening a new issue, please search existing ones to avoid duplicates.

### Reporting Bugs

Please include as much of the following as possible:

- **OS and version** (e.g. Fedora 42, Windows 11)
- **Desktop environment** (if on Linux)
- **Better Orpheus version**
- **Steps to reproduce** — the minimal steps that reliably trigger the issue
- **Expected behavior** vs **actual behavior**
- **Relevant logs or screenshots** (if applicable)

> Do not include account credentials or any private information in issues.

### Feature Requests

Ideas for new features are welcome! Please describe:

- What you'd like to see
- Who would benefit from it
- Whether you'd be willing to help implement it

Note that the core goal of this project is **interoperability**. Features intended to bypass ads, paid content, or DRM will not be accepted.

## Submitting Pull Requests

1. Fork the repository and create your branch from `main` (e.g. `feat/my-feature` or `fix/some-bug`).
2. Make your changes and verify the project builds and runs correctly.
3. Write a clear PR description explaining what you changed and why.
4. If your PR addresses an issue, reference it with `Closes #issue-number` in the description.
5. Submit and wait for review. Both maintainers and the review AI may request changes — please be patient. If you believe a suggestion is wrong or unnecessary, feel free to push back and explain your reasoning.

### Codecov

Automated tests currently cover part of the project (`pnpm test`, with a coverage report via `pnpm coverage`). At this stage Codecov feedback is for reference only and is not enforced — but adding test cases for your changes is always appreciated!

End-to-end tests drive the real application through Playwright (`pnpm e2e`) and run on Linux under Xvfb in CI. Build the native modules first (`pnpm build:modules`); since they launch the real app, the first run also downloads the web pack from NetEase's CDN.

### Code Style

- TypeScript / JavaScript: The main codebase is linted with [Oxlint](https://oxc.rs) and formatted with [Oxfmt](https://oxc.rs) (config: `.oxlintrc.json`, `.oxfmtrc.json`), while the SvelteKit code under `gui/` is linted with ESLint (config: `gui/eslint.config.js`). Make sure there are no lint errors before submitting (`pnpm lint`), and that your code is formatted (`pnpm format`).
- Rust: Follow standard `rustfmt` style (`cargo fmt`).
- Commit messages should be in English. The [Conventional Commits](https://www.conventionalcommits.org/) format is recommended.

## Development Setup

You will need Node and Rust to work with this project (Node v24 and Rust 1.99 are recommended). Also, make sure to add the WebAssembly compilation target and install `wasm-bindgen-cli`:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli
```

For the root project, everything works just like any other Electron Forge project, but Better Orpheus has some native modules of its own, which require a few extra setup steps.

In the following steps, `pnpm` will be used as Node's package manager. Other package managers are not recommended.

### Install Dependencies

Run this once at the root — pnpm workspaces will install dependencies for all packages including native modules:

```sh
pnpm install
```

### Build Modules

Inside `modules` folder, there are a few native modules that Better Orpheus requires to run.

Run from the root directory:

```sh
pnpm build:modules # Build all modules (will build both Rust and Node code)
```

### Build the Windows Native Plugin Host (Optional)

Only needed when working on or testing Windows native plugin support. The host is cross-compiled for 64-bit and 32-bit Windows and needs mingw-w64 (providing `x86_64-w64-mingw32-gcc` and `i686-w64-mingw32-gcc`) plus the matching Rust targets:

```sh
rustup target add x86_64-pc-windows-gnu i686-pc-windows-gnu
pnpm build:native-host # fails without the 64-bit toolchain; without the 32-bit one it only skips the 32-bit host
```

`pnpm build:modules` builds it as well, but only skips it with a notice when the toolchain is incomplete. Running native plugins also requires Wine ≥ 10.1.

### Start Development Mode

```sh
pnpm start
```

This launches the Electron app in development mode with hot reload for the renderer.
