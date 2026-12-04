/**
 * Opt-in smoke test of the plugin market's native plugins under Wine, with the
 * page simulated in-process. Requires `pnpm build:native-host`, Wine ≥ 10.1 and
 * a checkout of BetterNCM-Plugins' `plugins-data`:
 *   BNCM_WINE_MARKET_DIR=/path/to/plugins-data pnpm vitest run betterncm-native-market
 */
import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { NativePluginHost } from "../../src/main/betterncm/native/host-process";
import { PageSession, type PageOp } from "../../src/main/betterncm/native/router";
import { peArch } from "../../src/main/betterncm/native/pe";
import {
  ensurePrefix,
  killWineserver,
  toWindowsPath,
  wineEnv,
} from "../../src/main/betterncm/native/wine";
import { createNativeRequestHandler, NativeHandles } from "../../src/betterncm/native-shim";

const market = process.env.BNCM_WINE_MARKET_DIR;
const verbose = !!process.env.BNCM_WINE_TEST_VERBOSE;
const triple = { x64: "x86_64-pc-windows-gnu", x86: "i686-pc-windows-gnu" } as const;

async function withPlugin(
  prefix: string,
  folder: string,
  dllName: string,
  body: (
    call: (id: string, args: unknown[]) => Promise<string | undefined>,
    host: NativePluginHost
  ) => Promise<void>
) {
  const base = join(market!, folder, dllName);
  const dll = existsSync(base + ".x64.dll") ? base + ".x64.dll" : base;
  const arch = existsSync(base + ".x64.dll") ? "x64" : peArch(base)!;
  const host = new NativePluginHost({
    slug: folder,
    wine: "wine",
    hostExe: resolve(`modules/native-host/target/${triple[arch]}/release/bncm-host.exe`),
    dll: toWindowsPath(dll),
    cwd: tmpdir(),
    env: wineEnv(prefix),
    betterncmVersion: "1.3.4",
    ncmVersion: [2, 10, 13],
    generation: 1,
    log: (level, message) => verbose && console.log(`[${folder}] ${level}`, message),
  });
  const handles = new NativeHandles();
  const handler = createNativeRequestHandler(handles);
  const active: number[] = [];
  const session: PageSession = new PageSession({
    resolveApi: (id) => {
      const api = host.apis.find((a) => a.id === id);
      return api && { host, argTypes: api.arg_types };
    },
    wake: () => setTimeout(() => void loop({ op: "drain" }).catch(() => {})),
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
  host.onRequest = (frame) => session.request(host, frame);
  host.onRelease = (ids, gen) => session.release(host, ids, gen);
  host.onExit = () => session.hostGone(host, "host exited");
  const call = (id: string, args: unknown[]) =>
    loop({
      op: "call",
      id,
      args: args.map((a) => handles.describe(a)),
      parent: active.at(-1) ?? null,
    });
  try {
    await host.start();
    console.log(
      `[${folder}] ${arch} loaded: ${host.apis.map((a) => a.id).join(", ") || "(no APIs)"}`
    );
    await body(call, host);
  } finally {
    await host.stop();
  }
}

describe.skipIf(!market)("market native plugins under Wine", () => {
  const prefix = process.env.BNCM_WINE_TEST_PREFIX ?? mkdtempSync(join(tmpdir(), "bncm-wine-"));

  it("6K Labs serves its OBS widget on 127.0.0.1:9863", async () => {
    await ensurePrefix("wine", prefix);
    await withPlugin(prefix, "6K-Labs", "6k-labs-native.dll", async (call) => {
      console.log("[6K-Labs] initialize →", await call("initialize", []));
      await call("registerServerStatusCallback", [() => {}]);
      await vi.waitFor(
        async () => expect((await fetch("http://127.0.0.1:9863/")).status).toBeLessThan(500),
        {
          timeout: 15_000,
        }
      );
      console.log("[6K-Labs] status →", await call("getServerStatus", []));
      await call("terminate", []);
    });
  }, 120_000);

  it("InfLink (C++) loads; its SMTC crashes under Wine, so the manager skips it", async () => {
    await withPlugin(prefix, "InfLink", "InfLink.dll", async (call) => {
      expect(await call("inflink.test", [])).toBe("true");
      // `inflink.enableSMTC` dereferences Wine's null MediaPlayer and kills the host.
      await expect(call("inflink.enableSMTC", [])).rejects.toThrow();
    });
  }, 120_000);

  it("RuLyrics (32-bit) loads in the i386 host", async () => {
    await withPlugin(prefix, "RuLyric", "RuLyrics.dll", async (_call, host) => {
      expect(host.apis.map((a) => a.id)).toContain("rulyrics.update_lyrics");
    });
  }, 120_000);

  it("CppLyrics (32-bit) loads in the i386 host", async () => {
    await withPlugin(prefix, "CppLyrics", "bncm-plugin.dll", async (_call, host) => {
      expect(host.apis.length).toBeGreaterThan(0);
    });
  }, 120_000);

  it("yySync starts its .NET backend", async () => {
    await withPlugin(prefix, "yySyncNCM", "backend.dll", async (call) => {
      const reply = await call("yysync.dispatch", [JSON.stringify({ type: "initialize" })]);
      console.log("[yySyncNCM] initialize →", reply?.slice(0, 300));
      expect(reply).toBeTruthy();
      await call("yysync.dispatch", [JSON.stringify({ type: "shutdown" })]);
    });
  }, 180_000);

  it("cleans up", async () => {
    await killWineserver("wine", prefix);
  });
});
