import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { FlatpakWineMetadata } from "../resources/metadata.ts";

const CACHE_DIR = resolve(
  import.meta.dirname,
  "../../node_modules/.cache/better-orpheus/flatpak-wine"
);

function sha256Of(path: string) {
  return new Promise<string>((resolveHash, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolveHash(hash.digest("hex")));
  });
}

/**
 * Returns the pinned Wine archive, downloading it into the build cache on first
 * use. Both a cached and a fresh download are checked against the pinned
 * SHA-256.
 */
export async function ensureFlatpakWine(wine: FlatpakWineMetadata): Promise<string> {
  const archive = join(CACHE_DIR, basename(new URL(wine.url).pathname));
  if (existsSync(archive)) {
    if ((await sha256Of(archive)) === wine.sha256) return archive;
    console.warn(
      `flatpak-wine: cached ${archive} does not match the pinned hash, downloading again`
    );
  }

  await mkdir(CACHE_DIR, { recursive: true });
  const partial = `${archive}.part`;
  console.log(`flatpak-wine: downloading Wine ${wine.version} from ${wine.url}`);
  const response = await fetch(wine.url);
  if (!response.ok || !response.body)
    throw new Error(`Failed to download ${wine.url}: HTTP ${response.status}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));

  const actual = await sha256Of(partial);
  if (actual !== wine.sha256) {
    await rm(partial, { force: true });
    throw new Error(`${wine.url} has SHA-256 ${actual}, expected ${wine.sha256}`);
  }
  await rename(partial, archive);
  return archive;
}

/**
 * Manifest module that unpacks the Wine archive into `/app/wine`, where the
 * app looks for it inside Flatpak (`/app/wine/bin/wine`). `archive` is a path
 * relative to the manifest.
 */
export function wineModule(wine: FlatpakWineMetadata, archive: string) {
  return {
    name: "wine",
    buildsystem: "simple",
    "build-commands": ["mkdir -p /app/wine", "cp -a . /app/wine/"],
    sources: [{ type: "archive", path: archive, sha256: wine.sha256 }],
  };
}
