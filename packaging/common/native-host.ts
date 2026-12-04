import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

/** Packaged layout read by `hostDir()` in src/main/betterncm/native/manager.ts. */
const HOSTS = [
  { arch: "x64", triple: "x86_64-pc-windows-gnu" },
  { arch: "x86", triple: "i686-pc-windows-gnu" },
] as const;
const FILES = ["bncm-host.exe", "libcef.dll"];

function buildNativeHost() {
  return new Promise<void>((resolveBuild, reject) => {
    // Lenient mode: a missing toolchain skips the build with a notice.
    const proc = fork("scripts/build-native-host.ts");
    proc.on("error", reject);
    proc.on("exit", (code) =>
      code === 0 ? resolveBuild() : reject(new Error(`build-native-host exited with ${code}`))
    );
  });
}

/**
 * Builds the Wine native plugin host and copies it into
 * `<resources>/native-host/{x64,x86}`. Only Linux x64 packages carry it, since
 * Windows native plugin support runs on Wine on x86-64 Linux. A host that could
 * not be built is left out; the app then reports it missing in the management
 * window instead of failing to package.
 */
export async function stageNativeHost(resourcesDir: string, platform: string, arch: string) {
  if (platform !== "linux" || arch !== "x64") return;
  await buildNativeHost();
  for (const host of HOSTS) {
    const source = resolve("modules/native-host/target", host.triple, "release");
    if (!FILES.every((file) => existsSync(join(source, file)))) {
      console.warn(`native-host: no ${host.arch} host to package in ${source}`);
      continue;
    }
    const target = join(resourcesDir, "native-host", host.arch);
    await mkdir(target, { recursive: true });
    await Promise.all(FILES.map((file) => copyFile(join(source, file), join(target, file))));
  }
}
