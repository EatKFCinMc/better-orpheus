import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Oldest supported Wine; older builtin msvcp140 breaks `_Mtx_*` users. */
export const MIN_WINE: [number, number] = [10, 1];

export interface WineProbe {
  ok: boolean;
  version?: string;
  message?: string;
}

export function parseWineVersion(output: string): [number, number] | undefined {
  const match = /wine-(\d+)\.(\d+)/.exec(output);
  return match ? [Number(match[1]), Number(match[2])] : undefined;
}

/** Wine bundled into the Flatpak variant that ships it (`*_wine.flatpak`). */
const FLATPAK_WINE = "/app/wine/bin/wine";

/** The Wine used when the user has not set one: the bundled one in Flatpak, else `wine` on PATH. */
export function defaultWineBinary() {
  return process.env.FLATPAK_ID && existsSync(FLATPAK_WINE) ? FLATPAK_WINE : "wine";
}

export function probeWine(wine: string): Promise<WineProbe> {
  return new Promise((resolve) => {
    execFile(wine, ["--version"], { timeout: 15_000 }, (error, stdout) => {
      if (error)
        return resolve({
          ok: false,
          message:
            process.env.FLATPAK_ID && wine === "wine"
              ? "这个 Flatpak 版本不含 Wine，需要改用带 Wine 的 Flatpak 版本"
              : `未找到 Wine（${wine}）`,
        });
      const version = stdout.trim();
      const parsed = parseWineVersion(version);
      if (!parsed)
        return resolve({ ok: false, version, message: `无法识别 Wine 版本：${version}` });
      const [major, minor] = parsed;
      const ok = major > MIN_WINE[0] || (major === MIN_WINE[0] && minor >= MIN_WINE[1]);
      resolve({
        ok,
        version,
        message: ok ? undefined : `需要 Wine ${MIN_WINE.join(".")} 或更新版本（当前为 ${version}）`,
      });
    });
  });
}

/**
 * Environment for every Wine process of the feature: quiet, no desktop menu
 * entries, no crash debugger. `boot` is for `wineboot`, which would otherwise
 * offer to install Mono and Gecko; plugin hosts keep `mscoree`, which Wine
 * needs to load IL-only .NET assemblies (yySync bundles its own .NET runtime).
 */
export function wineEnv(prefix: string, boot = false): NodeJS.ProcessEnv {
  return {
    ...process.env,
    WINEPREFIX: prefix,
    // `BNCM_WINEDEBUG` turns Wine debug channels back on when investigating a plugin.
    WINEDEBUG: process.env.BNCM_WINEDEBUG ?? "-all",
    WINEDLLOVERRIDES: `${boot ? "mscoree,mshtml=" : "mshtml="};winemenubuilder.exe=d;winedbg.exe=d`,
  };
}

const READY_MARKER = ".bncm-prefix-ready";

/** Creates the prefix on first use (`wineboot -u`). */
export function ensurePrefix(wine: string, prefix: string): Promise<void> {
  if (existsSync(join(prefix, READY_MARKER))) return Promise.resolve();
  mkdirSync(prefix, { recursive: true });
  return new Promise((resolve, reject) => {
    // stdio must not be piped: Wine's helper services inherit the handles and
    // outlive wineboot, so waiting for the pipes to close would hang.
    const child = spawn(wine, ["wineboot", "-u"], { env: wineEnv(prefix, true), stdio: "ignore" });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("wineboot timed out"));
    }, 180_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`wineboot failed: ${error.message}`));
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`wineboot exited with ${code}`));
      writeFileSync(join(prefix, READY_MARKER), new Date().toISOString());
      resolve();
    });
  });
}

/** `wineserver` that sits next to the `wine` launcher (or on PATH). */
export function wineserverFor(wine: string) {
  return wine.includes("/") ? join(wine, "..", "wineserver") : "wineserver";
}

/**
 * Starts a persistent wineserver with no inherited stdio, so hosts do not
 * leave our pipes open through it.
 */
export function startWineserver(wine: string, prefix: string) {
  const child = spawn(wineserverFor(wine), ["-p"], {
    env: wineEnv(prefix),
    stdio: "ignore",
    detached: true,
  });
  child.on("error", () => {});
  child.unref();
}

export function killWineserver(wine: string, prefix: string): Promise<void> {
  return new Promise((resolve) => {
    execFile(wineserverFor(wine), ["-k"], { env: wineEnv(prefix), timeout: 5000 }, () => resolve());
  });
}

/** `/abs/path` → `Z:\abs\path` */
export function toWindowsPath(path: string) {
  return "Z:" + path.replaceAll("/", "\\");
}
