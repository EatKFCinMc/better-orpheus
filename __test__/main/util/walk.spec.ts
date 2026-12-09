import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listFiles } from "../../../src/main/util/walk";

let base: string;
const file = (path: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
};

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "walk-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("listFiles", () => {
  it("lists nested files relative to the root, filtered", async () => {
    const root = join(base, "lib");
    file(join(root, "a.mp3"));
    file(join(root, "album", "b.flac"));
    file(join(root, "album", "cover.jpg"));
    const all = await listFiles(root);
    expect(all.sort()).toEqual(["a.mp3", join("album", "b.flac"), join("album", "cover.jpg")]);
    expect((await listFiles(root, (p) => !p.endsWith(".jpg"))).sort()).toEqual([
      "a.mp3",
      join("album", "b.flac"),
    ]);
  });

  it("does not loop through a Wine prefix's link to the filesystem root", async () => {
    const root = join(base, "home");
    file(join(root, "song.mp3"));
    mkdirSync(join(root, "prefix", "dosdevices"), { recursive: true });
    symlinkSync("/", join(root, "prefix", "dosdevices", "z:"));
    symlinkSync(root, join(root, "prefix", "dosdevices", "back"));
    symlinkSync(base, join(root, "prefix", "dosdevices", "up"));
    expect(await listFiles(root)).toEqual(["song.mp3"]);
  });

  it("follows links to other folders once and skips dangling ones", async () => {
    const root = join(base, "lib");
    const outside = join(base, "nas");
    file(join(outside, "x.mp3"));
    mkdirSync(root);
    symlinkSync(outside, join(root, "nas"));
    symlinkSync(outside, join(root, "nas-again"));
    symlinkSync(join(base, "missing"), join(root, "gone"));
    const files = await listFiles(root);
    expect(files).toHaveLength(1);
    expect([join("nas", "x.mp3"), join("nas-again", "x.mp3")]).toContain(files[0]);
  });

  it("rejects when the root cannot be read", async () => {
    await expect(listFiles(join(base, "nope"))).rejects.toThrow();
  });
});
