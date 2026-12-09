/**
 * Optional Wine support for BetterNCM native plugins.
 *
 * Disabled by default. When disabled, nothing here starts a process, creates
 * a prefix or opens a port, and the page loader reports that native plugins
 * need the Wine switch.
 */
import { app, type WebContents } from "electron";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";

import type { NativePluginsOverview } from "@shared/types/manage";

import versions from "../../../../versions.json";
import { kv as settings } from "../../settings";
import { registerShutdownTask } from "../../lifecycle";
import { root } from "../host";
import { PipeBroker } from "./broker";
import { NativePluginHost, type NativeApi } from "./host-process";
import { peArch } from "./pe";
import { PageSession, type PageOp, type PageReply } from "./router";
import { nativePluginStates, pluginSlug } from "./state";
import {
  defaultWineBinary,
  ensurePrefix,
  killWineserver,
  probeWine,
  startWineserver,
  toWindowsPath,
  wineEnv,
  type WineProbe,
} from "./wine";

/** Settings under this prefix are only changed through the management panel API. */
export const NATIVE_PLUGINS_SETTINGS_PREFIX = "betterncm.nativePlugins.";
export const NATIVE_PLUGINS_SETTING = "betterncm.nativePlugins.enabled";
const WINE_BINARY_SETTING = "betterncm.nativePlugins.wineBinary";
const DISABLED_SETTING = "betterncm.nativePlugins.disabled";
const PIPE_BRIDGE_SETTING = "betterncm.nativePlugins.pipeBridge";
const DISABLED_MESSAGE = "已在管理窗口中禁用该插件的原生部分";
const BETTERNCM_VERSION = "1.3.4";

interface Running {
  host: NativePluginHost;
  hash: string;
}

const states = nativePluginStates;
const running = new Map<string, Running>();
let apiTable = new Map<string, { host: NativePluginHost; api: NativeApi }>();
let enabled = false;
let generation = 0;
let wine = "wine";
let wineProbe: { binary: string; result: Promise<WineProbe> } | undefined;
let wineserverStarted = false;
let queue: Promise<void> = Promise.resolve();
let page: WebContents | undefined;
let broker: PipeBroker | undefined;

/** The BetterNCM page's view of the hosts (one main window). */
const session = new PageSession({
  resolveApi(id) {
    const entry = apiTable.get(id);
    return entry && { host: entry.host, argTypes: entry.api.arg_types };
  },
  wake() {
    if (page && !page.isDestroyed()) page.send("betterncm.nativePlugin.wake");
  },
});

const prefixDir = () => join(root, "wineprefix");
const LOG = () => LOGGER.child({ module: "betterncm-native" });

type Arch = "x64" | "x86";
const TRIPLES: Record<Arch, string> = { x64: "x86_64-pc-windows-gnu", x86: "i686-pc-windows-gnu" };

/**
 * Plugins that load but cannot do anything useful here. Their JS still loads;
 * no Wine host is started for them.
 */
const SKIPPED: Record<string, string> = {
  // Only acts in NCM's Main process, which never loads native plugins here.
  CrashFix: "只在网易云主进程中工作，对 better-orpheus 没有作用",
  // Its native part is SMTC only; Wine's SMTC is a stub and the plugin
  // dereferences the null player it returns.
  InfLink: "SMTC 在 Wine 中不可用，原生部分会崩溃；需要 Discord 状态请改用 InfLink-rs",
  // Draws into the Windows taskbar through DirectComposition, which Wine lacks.
  taskbar_lyrics_extension: "依赖 Windows 任务栏和 DirectComposition，在 Linux 上无法工作",
};

/** Directory with `bncm-host.exe` and `libcef.dll` for one architecture. */
function hostDir(arch: Arch) {
  if (process.env.BNCM_NATIVE_HOST_DIR) return join(process.env.BNCM_NATIVE_HOST_DIR, arch);
  // Same packaged check as `assets()` in ../host.ts.
  if (app.isPackaged && !process.defaultApp)
    return join(process.resourcesPath, "native-host", arch);
  // `app.getAppPath()` is the Vite output under `electron-forge start`; the
  // repository root is the working directory there.
  const dev = `modules/native-host/target/${TRIPLES[arch]}/release`;
  const candidates = [process.cwd(), app.getAppPath()].map((base) => join(base, dev));
  return candidates.find((dir) => existsSync(join(dir, "bncm-host.exe"))) ?? candidates[0];
}

const hasHost = (arch: Arch) =>
  existsSync(join(hostDir(arch), "bncm-host.exe")) && existsSync(join(hostDir(arch), "libcef.dll"));

function scanNativePlugins() {
  const found = new Map<string, { dir: string; dll: string; name: string }>();
  for (const folder of ["plugins_runtime", "plugins_dev"]) {
    const base = join(root, folder);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const dir = join(base, entry.name);
        const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
        if (typeof manifest.native_plugin === "string" && manifest.native_plugin)
          found.set(pluginSlug(manifest), {
            dir,
            dll: join(dir, manifest.native_plugin),
            name: String(manifest.name ?? entry.name),
          });
      } catch {
        // Broken manifests are reported by the loader.
      }
    }
  }
  return found;
}

/** DLL choice: `<dll>.x64.dll`, else the main DLL in its own architecture. */
function selectDll(dll: string): { path: string; arch: Arch } | { message: string } {
  if (existsSync(dll + ".x64.dll")) return { path: dll + ".x64.dll", arch: "x64" };
  const arch = peArch(dll);
  if (arch) return { path: dll, arch };
  return { message: "原生插件 DLL 缺失或不是有效的 Windows DLL" };
}

/** Read-only copy keyed by DLL content, so reloads cannot swap DLLs under a host. */
function cachedCopy(slug: string, dir: string, dll: string) {
  const hash = createHash("sha256").update(readFileSync(dll)).digest("hex").slice(0, 16);
  const cacheDir = join(root, "native-cache", slug, hash);
  if (!existsSync(cacheDir)) cpSync(dir, cacheDir, { recursive: true });
  return { hash, dll: join(cacheDir, relative(dir, dll)) };
}

function rebuildApiTable() {
  const table = new Map<string, { host: NativePluginHost; api: NativeApi }>();
  for (const slug of [...running.keys()].sort()) {
    const { host } = running.get(slug)!;
    if (host.state !== "ready") continue;
    for (const api of host.apis) {
      if (table.has(api.id))
        LOG().warn({ id: api.id, slug }, "Native API registered twice; last wins");
      table.set(api.id, { host, api });
    }
  }
  apiTable = table;
}

async function stopHost(slug: string) {
  const entry = running.get(slug);
  running.delete(slug);
  if (entry) await entry.host.stop();
}

async function stopAll() {
  await Promise.all([...running.keys()].map(stopHost));
  rebuildApiTable();
}

async function startHost(slug: string, dll: string, hash: string, arch: Arch) {
  const dataDir = join(root, "native-data", slug);
  mkdirSync(dataDir, { recursive: true });
  const log = LOG().child({ plugin: slug });
  const host = new NativePluginHost({
    slug,
    wine,
    hostExe: join(hostDir(arch), "bncm-host.exe"),
    dll: toWindowsPath(dll),
    cwd: dataDir,
    env: wineEnv(prefixDir()),
    betterncmVersion: BETTERNCM_VERSION,
    ncmVersion: versions.version.split(".").map(Number).slice(0, 3) as [number, number, number],
    generation,
    log: (level, message) => log[level](message),
  });
  running.set(slug, { host, hash });
  host.onRequest = (frame) => session.request(host, frame);
  host.onRelease = (handles, gen) => session.release(host, handles, gen);
  host.onExit = () => {
    session.hostGone(host, `Native plugin host exited: ${slug}`);
    if (running.get(slug)?.host !== host) return;
    states.set(slug, { status: "failed", message: host.failure ?? "host exited" });
    rebuildApiTable();
  };
  try {
    await host.start();
    states.set(slug, { status: "ready" });
    log.info({ apis: host.apis.map((api) => api.id) }, "Native plugin loaded");
  } catch (error) {
    states.set(slug, { status: "failed", message: String((error as Error).message) });
    log.error({ err: error }, "Native plugin failed to load");
    await host.stop();
  }
}

async function prepare(safeMode: boolean) {
  // A new document: nothing from the old one may reach the hosts any more.
  generation++;
  session.reset(generation);
  for (const { host } of running.values()) host.setGeneration(generation);
  const plugins = scanNativePlugins();
  const config = await readSettings();
  enabled = !safeMode && desiredActive(config);
  states.clear();
  LOG().info({ enabled, safeMode, plugins: [...plugins.keys()] }, "Preparing native plugins");
  if (!enabled || plugins.size === 0) return stopAll();

  const unavailable = async (message: string) => {
    LOG().warn({ reason: message }, "Native plugins unavailable");
    for (const slug of plugins.keys()) states.set(slug, { status: "unavailable", message });
    await stopAll();
  };
  if (wineserverStarted && config.wineBinary !== wine) await stopWine();
  wine = config.wineBinary;
  const probe = await probeCached(wine);
  if (!probe.ok) return unavailable(probe.message ?? "Wine 不可用");
  if (!hasHost("x64") && !hasHost("x86"))
    return unavailable(`缺少原生插件宿主程序（${hostDir("x64")}）`);
  try {
    await ensurePrefix(wine, prefixDir());
  } catch (error) {
    return unavailable(String((error as Error).message));
  }
  if (!wineserverStarted) {
    startWineserver(wine, prefixDir());
    wineserverStarted = true;
  }
  await syncBroker(config.pipeBridge);

  for (const slug of running.keys()) if (!plugins.has(slug)) await stopHost(slug);
  const starts: Promise<void>[] = [];
  for (const [slug, { dir, dll }] of plugins) {
    if (config.disabled.includes(slug)) {
      states.set(slug, { status: "unavailable", message: DISABLED_MESSAGE });
      await stopHost(slug);
      continue;
    }
    if (SKIPPED[slug]) {
      states.set(slug, { status: "skipped", message: SKIPPED[slug] });
      await stopHost(slug);
      continue;
    }
    const selected = selectDll(dll);
    const missing =
      "message" in selected
        ? selected.message
        : !hasHost(selected.arch)
          ? `缺少${selected.arch === "x86" ? " 32 位" : " 64 位"}原生插件宿主程序（${hostDir(selected.arch)}）`
          : undefined;
    if (missing || "message" in selected) {
      states.set(slug, { status: "unavailable", message: missing });
      await stopHost(slug);
      continue;
    }
    const copy = cachedCopy(slug, dir, selected.path);
    const current = running.get(slug);
    if (current && current.hash === copy.hash && current.host.state === "ready") {
      states.set(slug, { status: "ready" });
      continue;
    }
    await stopHost(slug);
    starts.push(startHost(slug, copy.dll, copy.hash, selected.arch));
  }
  await Promise.all(starts);
  rebuildApiTable();
}

/**
 * Brings hosts in line with the installed plugins and the setting. Called
 * before every BetterNCM bootstrap; calls are serialised.
 */
export function prepareNativePlugins(safeMode: boolean): Promise<void> {
  return serialized(() => prepare(safeMode));
}

/** Runs host management one step at a time. */
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task);
  queue = next.then(
    () => {},
    (error) => LOG().error({ err: error }, "Native plugin management failed")
  );
  return next;
}

async function readSettings() {
  const [enabledSetting, binary, disabled, pipeBridge] = await Promise.all([
    settings?.get(NATIVE_PLUGINS_SETTING),
    settings?.get(WINE_BINARY_SETTING),
    settings?.get(DISABLED_SETTING),
    settings?.get(PIPE_BRIDGE_SETTING),
  ]);
  return {
    pipeBridge: pipeBridge !== false,
    enabled: enabledSetting === true,
    wineBinary: typeof binary === "string" && binary.trim() ? binary.trim() : defaultWineBinary(),
    disabled: Array.isArray(disabled) ? disabled.filter((s) => typeof s === "string") : [],
  };
}

const envOverride = () => process.env.BETTER_ORPHEUS_NATIVE_PLUGINS === "1";
const desiredActive = (config: { enabled: boolean }) => config.enabled || envOverride();

function probeCached(binary: string) {
  if (wineProbe?.binary !== binary) wineProbe = { binary, result: probeWine(binary) };
  return wineProbe.result;
}

/**
 * Keeps the Discord pipe broker in line with the setting. Plugins reach Linux
 * Discord through it; it failing to start never blocks the plugins.
 */
async function syncBroker(wanted: boolean) {
  if (!wanted || !hasHost("x64")) {
    await broker?.stop();
    broker = undefined;
    return;
  }
  if (broker?.running) return;
  await broker?.stop();
  const log = LOG().child({ plugin: "pipe-broker" });
  const next = new PipeBroker({
    wine,
    hostExe: join(hostDir("x64"), "bncm-host.exe"),
    cwd: root,
    env: wineEnv(prefixDir()),
    log: (level, message) => log[level](message),
  });
  broker = next;
  try {
    await next.start();
    log.info({ pipes: next.names }, "Pipe broker started");
  } catch (error) {
    log.warn({ err: error }, "Pipe broker failed to start");
    if (broker === next) broker = undefined;
  }
}

async function stopWine() {
  await broker?.stop();
  broker = undefined;
  await stopAll();
  if (wineserverStarted) await killWineserver(wine, prefixDir());
  wineserverStarted = false;
}

async function reloadMainPage() {
  const { mainWindow } = await import("../../window");
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload();
}

async function directorySize(path: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
    const child = join(path, entry.name);
    // Never follow links: the prefix maps drive Z: to `/`.
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) total += await directorySize(child);
    else total += (await lstat(child).catch(() => undefined))?.size ?? 0;
  }
  return total;
}

function archOf(dll: string) {
  return existsSync(dll + ".x64.dll") ? "x64" : peArch(dll);
}

export async function getNativePluginsOverview(): Promise<NativePluginsOverview> {
  const config = await readSettings();
  const plugins = [...scanNativePlugins()].map(([slug, { dll, name }]) => {
    const state = states.get(slug);
    const disabled = config.disabled.includes(slug);
    return {
      slug,
      name,
      arch: archOf(dll),
      disabled,
      status: !enabled ? ("off" as const) : (state?.status ?? ("pending" as const)),
      message: state?.message,
    };
  });
  const needsReload =
    desiredActive(config) !== enabled ||
    (enabled &&
      plugins.some(
        (p) => !p.disabled && (p.status === "pending" || p.message === DISABLED_MESSAGE)
      ));
  return {
    enabled: config.enabled,
    active: enabled,
    envOverride: envOverride(),
    needsReload,
    wineBinary: config.wineBinary,
    defaultWineBinary: defaultWineBinary(),
    wine: await probeCached(config.wineBinary),
    hostBinaries: { x64: hasHost("x64"), x86: hasHost("x86") },
    prefix: { path: prefixDir(), ready: existsSync(join(prefixDir(), ".bncm-prefix-ready")) },
    pipeBridge: {
      enabled: config.pipeBridge,
      running: !!broker?.running,
      pipes: broker?.running ? broker.names : [],
    },
    plugins,
  };
}

/** Bytes used by the Wine prefix, or null when it does not exist. */
export async function getNativePrefixSize(): Promise<number | null> {
  return existsSync(prefixDir()) ? directorySize(prefixDir()) : null;
}

/**
 * Turning support on takes effect on the next page load (native plugins load
 * before the page's scripts); turning it off stops every Wine process now.
 */
export function setNativePluginsEnabled(value: boolean) {
  return serialized(async () => {
    await settings.set(NATIVE_PLUGINS_SETTING, value);
    if (value) {
      // Get the slow first-time prefix setup out of the way early.
      const config = await readSettings();
      if ((await probeCached(config.wineBinary)).ok)
        void ensurePrefix(config.wineBinary, prefixDir()).catch((error: unknown) =>
          LOG().warn({ err: error }, "Wine prefix setup failed")
        );
      return;
    }
    if (envOverride()) return;
    enabled = false;
    states.clear();
    await stopWine();
  });
}

export function setNativePipeBridge(value: boolean) {
  return serialized(async () => {
    await settings.set(PIPE_BRIDGE_SETTING, value);
    if (enabled && wineserverStarted) await syncBroker(value);
  });
}

export function setNativeWineBinary(binary: string) {
  return serialized(async () => {
    await settings.set(WINE_BINARY_SETTING, binary.trim());
  });
}

/** Disabling stops the plugin's host now; enabling waits for the next page load. */
export function setNativePluginDisabled(slug: string, disabled: boolean) {
  return serialized(async () => {
    const { disabled: list } = await readSettings();
    const next = disabled ? [...new Set([...list, slug])] : list.filter((s) => s !== slug);
    await settings.set(DISABLED_SETTING, next);
    if (!disabled) return;
    await stopHost(slug);
    if (enabled) states.set(slug, { status: "unavailable", message: DISABLED_MESSAGE });
    rebuildApiTable();
  });
}

/** Restarts one plugin's host by reloading the page that uses it. */
export async function restartNativePlugin(slug: string) {
  await serialized(async () => {
    await stopHost(slug);
    states.delete(slug);
    rebuildApiTable();
  });
  await reloadMainPage();
}

/** Deletes the Wine prefix; it is created again when next needed. */
export function rebuildNativePrefix() {
  return serialized(async () => {
    const prefix = prefixDir();
    if (basename(prefix) !== "wineprefix" || basename(dirname(prefix)) !== "betterncm")
      throw new Error(`Refusing to delete unexpected prefix path ${prefix}`);
    await stopWine();
    states.clear();
    // `rmSync` removes symbolic links without following them.
    rmSync(prefix, { recursive: true, force: true });
  });
}

export { reloadMainPage as reloadNativePluginPage };

export function getRegisteredNativeApis() {
  return [...apiTable.keys()];
}

/** One step of the page's native call loop (see `router.ts`). */
export function handlePageOp(contents: WebContents, op: PageOp): Promise<PageReply> {
  if (!enabled)
    return Promise.resolve({ error: "BetterNCM API unsupported on Linux: native_plugin.call" });
  page = contents;
  return session.handle(op);
}

registerShutdownTask({
  name: "betterncm-native-hosts",
  timeoutMs: 5000,
  run: async () => {
    if (!running.size && !wineserverStarted) return;
    await stopWine();
  },
});
