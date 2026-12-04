/**
 * Builds the optional Wine native plugin host (`modules/native-host`):
 * `bncm-host.exe` and the fake `libcef.dll`, cross-compiled for 64-bit and
 * 32-bit Windows with mingw-w64.
 *
 *   node scripts/build-native-host.ts [--strict] [--debug]
 *
 * Without `--strict` (the `build:modules` path) a missing toolchain only skips
 * the build with a warning, since Windows native plugin support is optional and
 * most build environments (CI, the Flatpak SDK) have no mingw-w64. With
 * `--strict` (`pnpm build:native-host`) the 64-bit host is required; the
 * 32-bit host stays optional in both modes and is skipped with a warning.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

interface Target {
  triple: string;
  linker: string;
  label: string;
  required: boolean;
}

// Keep in sync with modules/native-host/.cargo/config.toml.
const TARGETS: Target[] = [
  {
    triple: "x86_64-pc-windows-gnu",
    linker: "x86_64-w64-mingw32-gcc",
    label: "64-bit",
    required: true,
  },
  {
    triple: "i686-pc-windows-gnu",
    linker: "i686-w64-mingw32-gcc",
    label: "32-bit",
    required: false,
  },
];

const args = new Set(process.argv.slice(2));
const strict = args.has("--strict");
const debug = args.has("--debug");
const crateDir = resolve(import.meta.dirname, "../modules/native-host");

function runs(command: string, commandArgs: string[]) {
  const result = spawnSync(command, commandArgs, { stdio: "ignore" });
  return !result.error && result.status === 0;
}

function rustSysroot() {
  const result = spawnSync("rustc", ["--print", "sysroot"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

/** Why this target cannot be built here, or undefined if it can. */
function missingFor(target: Target, sysroot: string) {
  const missing: string[] = [];
  if (!existsSync(join(sysroot, "lib", "rustlib", target.triple, "lib")))
    missing.push(`Rust target ${target.triple} (rustup target add ${target.triple})`);
  if (!runs(target.linker, ["--version"])) missing.push(`linker ${target.linker} (mingw-w64)`);
  return missing.length ? missing.join(", ") : undefined;
}

function skip(message: string): never {
  if (strict) {
    console.error(`native-host: ${message}`);
    process.exit(1);
  }
  console.warn(
    `native-host: ${message}; skipping the build (Windows native plugins will be unavailable)`
  );
  process.exit(0);
}

if (process.platform !== "linux") skip("only built on Linux");
if (!runs("cargo", ["--version"])) skip("cargo not found");
const sysroot = rustSysroot();
if (!sysroot) skip("rustc not found");

const buildable: Target[] = [];
for (const target of TARGETS) {
  const missing = missingFor(target, sysroot);
  if (!missing) {
    buildable.push(target);
    continue;
  }
  if (target.required) skip(`missing ${missing}`);
  console.warn(
    `native-host: missing ${missing}; skipping the ${target.label} host (32-bit plugins will be unavailable)`
  );
}

const cargoArgs = ["build", ...(debug ? [] : ["--release"])];
for (const target of buildable) cargoArgs.push("--target", target.triple);
console.log(
  `native-host: building the ${buildable.map((target) => target.label).join(" and ")} host${buildable.length > 1 ? "s" : ""} (${debug ? "debug" : "release"})`
);

const child = spawn("cargo", cargoArgs, { cwd: crateDir, stdio: "inherit" });
child.on("error", (error) => {
  console.error(`native-host: ${error.message}`);
  process.exit(1);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
