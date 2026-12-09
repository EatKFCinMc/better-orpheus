/**
 * Opt-in: runs a real Wine host with the page side simulated in-process.
 * Requires `pnpm build:native-host`, Wine ≥ 10.1 and the InfLink-rs x64 DLL:
 *   BNCM_WINE_TEST_DLL=/path/to/backend.dll.x64.dll pnpm vitest run betterncm-native-wine
 * (or the 32-bit `backend.dll`, which runs in the i386 host).
 */
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { NativePluginHost } from "../../src/main/betterncm/native/host-process";
import { peArch } from "../../src/main/betterncm/native/pe";
import { PageSession, type PageOp } from "../../src/main/betterncm/native/router";
import {
  ensurePrefix,
  killWineserver,
  toWindowsPath,
  wineEnv,
} from "../../src/main/betterncm/native/wine";
import { createNativeRequestHandler, NativeHandles } from "../../src/betterncm/native-shim";

const dll = process.env.BNCM_WINE_TEST_DLL;
// The 32-bit DLL (`backend.dll`) runs in the i386 host.
const hostDir = () =>
  resolve(
    `modules/native-host/target/${peArch(dll!) === "x86" ? "i686" : "x86_64"}-pc-windows-gnu/release`
  );

describe.skipIf(!dll)("native plugin host under Wine", () => {
  it("serves InfLink-rs with page callbacks, async logging and array buffers", async () => {
    const prefix = process.env.BNCM_WINE_TEST_PREFIX ?? mkdtempSync(join(tmpdir(), "bncm-wine-"));
    await ensurePrefix("wine", prefix);
    const host = new NativePluginHost({
      slug: "InfLinkrs",
      wine: "wine",
      hostExe: join(hostDir(), "bncm-host.exe"),
      dll: toWindowsPath(dll!),
      cwd: tmpdir(),
      env: wineEnv(prefix),
      betterncmVersion: "1.3.4",
      ncmVersion: [2, 10, 13],
      generation: 1,
      log: (level, message) => {
        if (process.env.BNCM_WINE_TEST_VERBOSE) console.log(level, message);
      },
    });

    // The page: handle table plus the blocking loop the preload runs.
    const handles = new NativeHandles();
    const handler = createNativeRequestHandler(handles);
    const active: number[] = [];
    const session: PageSession = new PageSession({
      resolveApi: (id) => {
        const api = host.apis.find((a) => a.id === id);
        return api && { host, argTypes: api.arg_types };
      },
      wake: () => setTimeout(() => void loop({ op: "drain" })),
    });
    session.reset(1);
    async function loop(first: PageOp): Promise<string | undefined> {
      let reply = await session.handle(first);
      for (;;) {
        if ("nested" in reply) {
          active.push(reply.req.rid);
          const res = handler(reply.req) as Record<string, unknown>;
          active.pop();
          reply = await session.handle({ op: "nested", rid: reply.req.rid, res });
          continue;
        }
        if ("error" in reply) throw new Error(reply.error);
        return reply.value;
      }
    }
    const call = (id: string, args: unknown[]) =>
      loop({
        op: "call",
        id,
        args: args.map((a) => handles.describe(a)),
        parent: active.at(-1) ?? null,
      });

    host.onRequest = (frame) => session.request(host, frame);
    host.onRelease = (ids, gen) => session.release(host, ids, gen);

    const logs: string[] = [];
    try {
      await host.start();
      expect(host.apis.map((a) => a.id)).toContain("inflink.dispatch");
      await expect(call("no.such.api", [])).rejects.toThrow("Invalid api id");

      await call("inflink.initialize", []);
      await call("inflink.registerLogger", [(json: string) => logs.push(json)]);
      await call("inflink.setLogLevel", ["debug"]);
      await call("inflink.registerEventCallback", [() => {}]);
      const reply = await call("inflink.dispatch", [
        JSON.stringify({ type: "UpdatePlayState", payload: { status: "Playing" } }),
      ]);
      expect(JSON.parse(reply!)).toEqual({ status: "Success" });

      // Logger callbacks arrive from the plugin's own tasks.
      await vi.waitFor(() => expect(logs.length).toBeGreaterThan(0), { timeout: 10_000 });
      expect(() => JSON.parse(logs[0])).not.toThrow();

      // The plugin creates an ArrayBuffer over its memory and calls us to fill it.
      const cover = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const command = JSON.stringify({
        type: "UpdateMetadata",
        payload: {
          songName: "s",
          albumName: "a",
          authorName: "b",
          cover: { url: "https://example.invalid/c.png" },
          ncmId: 1,
          duration: 1000,
        },
      });
      const transfer = await call("inflink.dispatchWithArrayBuffer", [
        command,
        cover.byteLength,
        (target: ArrayBuffer) => new Uint8Array(target).set(cover),
      ]);
      expect(JSON.parse(transfer!)).toMatchObject({ status: "Success" });
      // InfLink-rs logs a preview of the bytes it read back from its buffer.
      await vi.waitFor(() => expect(logs.join("\n")).toContain("137, 80, 78, 71, 1, 2, 3, 4"), {
        timeout: 10_000,
      });

      await call("inflink.terminate", []);
    } finally {
      await host.stop();
      await killWineserver("wine", prefix);
    }
    expect(host.state).toBe("stopped");
  }, 120_000);
});
