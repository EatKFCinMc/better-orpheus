import { expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packagedProfileLocation, relocatedProfilePath } from "../../src/main/profile-location";

it("leaves the upstream Open Orpheus profile in place", () => {
  const root = mkdtempSync(join(tmpdir(), "profile-migration-"));
  try {
    const upstream = join(root, "open-orpheus"),
      current = join(root, "better-orpheus");
    mkdirSync(upstream);
    writeFileSync(join(upstream, "config.json"), "upstream");
    expect(packagedProfileLocation(root)).toBe(current);
    expect(existsSync(current)).toBe(false);
    expect(readFileSync(join(upstream, "config.json"), "utf8")).toBe("upstream");

    mkdirSync(current);
    writeFileSync(join(current, "config.json"), "ours");
    expect(packagedProfileLocation(root)).toBe(current);
    expect(readFileSync(join(current, "config.json"), "utf8")).toBe("ours");
    expect(readFileSync(join(upstream, "config.json"), "utf8")).toBe("upstream");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("keeps paths inside the upstream profile and external directories unchanged", () => {
  expect(relocatedProfilePath("/config/open-orpheus/cache", "/config/better-orpheus")).toBe(
    "/config/open-orpheus/cache"
  );
  expect(relocatedProfilePath("/config/better-orpheus/cache", "/config/better-orpheus")).toBe(
    "/config/better-orpheus/cache"
  );
  expect(relocatedProfilePath("/music", "/config/better-orpheus")).toBe("/music");
  expect(relocatedProfilePath("/config/open-orpheus/cache", "/tmp/custom")).toBe(
    "/config/open-orpheus/cache"
  );
});
