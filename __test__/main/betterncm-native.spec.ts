import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { convertArgs } from "../../src/main/betterncm/native/args";
import { discordFrameJoiner } from "../../src/main/betterncm/native/broker";
import { encodeFrame, FrameReader, MAX_FRAME } from "../../src/main/betterncm/native/protocol";
import { peArch } from "../../src/main/betterncm/native/pe";
import { parseWineVersion, toWindowsPath } from "../../src/main/betterncm/native/wine";
import {
  isNativePluginActive,
  nativePluginStates,
  pluginSlug,
} from "../../src/main/betterncm/native/state";

describe("native plugin channel framing", () => {
  it("round-trips frames split across arbitrary chunks", () => {
    const bytes = Buffer.concat([
      encodeFrame({ t: "Hello", n: 1 }),
      encodeFrame({ t: "Call", s: "汉字" }),
    ]);
    const reader = new FrameReader();
    const frames = [...bytes].flatMap((byte) => reader.push(Buffer.from([byte])));
    expect(frames).toEqual([
      { t: "Hello", n: 1 },
      { t: "Call", s: "汉字" },
    ]);
  });

  it("rejects oversized and malformed frames", () => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(MAX_FRAME + 1);
    expect(() => new FrameReader().push(header)).toThrow("too large");
    const body = Buffer.from("{}");
    const frame = Buffer.concat([Buffer.from([body.length, 0, 0, 0]), body]);
    expect(() => new FrameReader().push(frame)).toThrow("Malformed");
  });
});

describe("native plugin argument conversion", () => {
  it("follows CEF 91 value semantics for each registered type", () => {
    expect(
      convertArgs([0, 0, 0, 1, 1, 2, 2, 3, 3], [7, 2.5, 2 ** 31, true, 1, 1.5, "x", "s", 3])
    ).toEqual([
      { i: 7 },
      { i: 0 },
      { i: 0 },
      { b: true },
      { b: false },
      { d: 1.5 },
      { d: 0 },
      { s: "s" },
      { s: "" },
    ]);
  });

  it("passes V8Value descriptors through and checks the argument count", () => {
    expect(convertArgs([4, 4], [{ h: 3, k: "fn" }, undefined])).toEqual([
      { v: { h: 3, k: "fn" } },
      { v: { u: 0 } },
    ]);
    expect(() => convertArgs([3], [])).toThrow("Wrong args count.");
  });
});

describe("native plugin helpers", () => {
  it("reads the PE machine type", () => {
    const dir = mkdtempSync(join(tmpdir(), "bncm-pe-"));
    const image = (machine: number) => {
      const buf = Buffer.alloc(0x90);
      buf.write("MZ", 0, "latin1");
      buf.writeUInt32LE(0x80, 0x3c);
      buf.write("PE\0\0", 0x80, "latin1");
      buf.writeUInt16LE(machine, 0x84);
      return buf;
    };
    writeFileSync(join(dir, "a.dll"), image(0x8664));
    writeFileSync(join(dir, "b.dll"), image(0x14c));
    writeFileSync(join(dir, "c.dll"), "not a pe");
    expect([
      peArch(join(dir, "a.dll")),
      peArch(join(dir, "b.dll")),
      peArch(join(dir, "c.dll")),
    ]).toEqual(["x64", "x86", undefined]);
    expect(peArch(join(dir, "missing.dll"))).toBeUndefined();
  });

  it("parses Wine versions and maps paths onto drive Z:", () => {
    expect(parseWineVersion("wine-11.23")).toEqual([11, 23]);
    expect(parseWineVersion("wine-10.1 (Staging)")).toEqual([10, 1]);
    expect(parseWineVersion("nope")).toBeUndefined();
    expect(toWindowsPath("/home/u/a.dll")).toBe("Z:\\home\\u\\a.dll");
  });

  it("uses the loader's slug rule and treats only attempted loads as active", () => {
    expect(pluginSlug({ name: "InfLink-rs" })).toBe("InfLinkrs");
    expect(pluginSlug({ name: "x", slug: "Y" })).toBe("Y");
    nativePluginStates.set("A", { status: "failed" });
    nativePluginStates.set("B", { status: "unavailable" });
    expect([
      isNativePluginActive("A"),
      isNativePluginActive("B"),
      isNativePluginActive("C"),
    ]).toEqual([true, false, false]);
    nativePluginStates.clear();
  });
});

describe("Discord IPC frame joiner", () => {
  const frame = (op: number, body: string) => {
    const json = Buffer.from(body);
    const head = Buffer.alloc(8);
    head.writeUInt32LE(op, 0);
    head.writeUInt32LE(json.length, 4);
    return Buffer.concat([head, json]);
  };

  it("holds a header until its body arrives and passes whole frames through", () => {
    const join = discordFrameJoiner();
    const a = frame(1, '{"cmd":"SET_ACTIVITY"}');
    const b = frame(1, '{"cmd":"X"}');
    expect(join(a.subarray(0, 8))).toBeUndefined();
    expect(join(a.subarray(8, 12))).toBeUndefined();
    expect(join(Buffer.concat([a.subarray(12), b.subarray(0, 3)]))).toEqual(a);
    expect(join(b.subarray(3))).toEqual(b);
  });

  it("does not stall on data that is not Discord framing", () => {
    const join = discordFrameJoiner(1024);
    const junk = Buffer.alloc(16, 0xff);
    expect(join(junk)).toEqual(junk);
  });
});
