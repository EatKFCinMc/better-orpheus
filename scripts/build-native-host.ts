/**
 * Builds the optional Wine native plugin host (`modules/native-host`):
 * `bncm-host.exe` and the fake `libcef.dll`, cross-compiled for 64-bit and
 * 32-bit Windows with mingw-w64.
 *
 *   node scripts/build-native-host.ts [--strict] [--debug]
 *
 * Without `--strict` (the `build:modules` and packaging path) a missing
 * toolchain or a host that fails to build is skipped with a warning, since
 * Windows native plugin support is optional and many build environments (the
 * Flatpak SDK, say) have no mingw-w64. With `--strict` (`pnpm build:native-host`)
 * the 64-bit host is required; the 32-bit host stays optional in both modes.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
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

const profile = debug ? "debug" : "release";

/** Builds one target; resolves to whether cargo succeeded. */
function buildTarget(target: Target) {
  console.log(`native-host: building the ${target.label} host (${profile})`);
  const cargoArgs = ["build", ...(debug ? [] : ["--release"]), "--target", target.triple];
  return new Promise<boolean>((resolveBuild) => {
    const child = spawn("cargo", cargoArgs, { cwd: crateDir, stdio: "inherit" });
    child.on("error", (error) => {
      console.error(`native-host: ${error.message}`);
      resolveBuild(false);
    });
    child.on("exit", (code) => resolveBuild(code === 0));
  });
}

// One target at a time, so a toolchain that cannot build one host (an older
// 32-bit mingw-w64, say) only loses that host. Outside `--strict` no failure
// fails the caller: the app builds and packages without the optional host.
for (const target of buildable) {
  if (await buildTarget(target)) continue;
  // Packaging copies whatever is in the output directory; a host from an
  // earlier successful build must not ship as if it were this one.
  for (const file of ["bncm-host.exe", "libcef.dll"])
    rmSync(join(crateDir, "target", target.triple, profile, file), { force: true });
  if (target.required && strict) {
    console.error(`native-host: the ${target.label} host failed to build`);
    process.exit(1);
  }
  console.warn(
    `native-host: the ${target.label} host failed to build; packaging without it (${
      target.required ? "Windows native plugins" : "32-bit plugins"
    } will be unavailable)`
  );
}
