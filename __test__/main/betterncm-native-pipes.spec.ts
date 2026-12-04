/**
 * Opt-in: InfLink-rs talks to Discord through the named pipe broker. A fake
 * Discord IPC server in a temporary XDG_RUNTIME_DIR stands in for Discord.
 *   BNCM_WINE_TEST_DLL=/path/to/InfLinkrs/backend.dll.x64.dll pnpm vitest run betterncm-native-pipes
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { PipeBroker } from "../../src/main/betterncm/native/broker";
import { NativePluginHost } from "../../src/main/betterncm/native/host-process";
import { PageSession, type PageOp } from "../../src/main/betterncm/native/router";
import {
  ensurePrefix,
  killWineserver,
  toWindowsPath,
  wineEnv,
} from "../../src/main/betterncm/native/wine";
import { createNativeRequestHandler, NativeHandles } from "../../src/betterncm/native-shim";

const dll = process.env.BNCM_WINE_TEST_DLL;
const hostExe = resolve("modules/native-host/target/x86_64-pc-windows-gnu/release/bncm-host.exe");
const log = (level: string, message: string) =>
  process.env.BNCM_WINE_TEST_VERBOSE && console.log(level, message);

/** Discord IPC frames: u32 LE opcode, u32 LE length, JSON. */
function fakeDiscord(path: string) {
  const received: { op: number; body: any }[] = [];
  let splitFrames = 0;
  const server = createServer((socket: Socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      // Like arRPC (Vesktop): a frame whose body is not in the same read as
      // its header breaks the stream, and the connection is dropped.
      if (buffer.length < 8 || buffer.length < 8 + buffer.readUInt32LE(4)) {
        splitFrames++;
        socket.destroy();
        return;
      }
      while (buffer.length >= 8 && buffer.length >= 8 + buffer.readUInt32LE(4)) {
        const op = buffer.readUInt32LE(0);
        const len = buffer.readUInt32LE(4);
        const body = JSON.parse(buffer.subarray(8, 8 + len).toString("utf8"));
        buffer = buffer.subarray(8 + len);
        received.push({ op, body });
        const reply = (op: number, data: unknown) => {
          const json = Buffer.from(JSON.stringify(data));
          const head = Buffer.alloc(8);
          head.writeUInt32LE(op, 0);
          head.writeUInt32LE(json.length, 4);
          socket.write(Buffer.concat([head, json]));
        };
        if (op === 0)
          reply(1, {
            cmd: "DISPATCH",
            evt: "READY",
            data: { v: 1, user: { id: "1", username: "test", discriminator: "0" } },
          });
        else if (op === 1) reply(1, { cmd: body.cmd, nonce: body.nonce, evt: null, data: {} });
      }
    });
    socket.on("error", () => {});
  });
  return {
    received,
    splitFrames: () => splitFrames,
    ready: new Promise<void>((r) => server.listen(path, r)),
    close: () => server.close(),
  };
}

describe.skipIf(!dll)("named pipe broker", () => {
  const runtime = mkdtempSync(join(tmpdir(), "bncm-xdg-"));
  afterAll(() => rmSync(runtime, { recursive: true, force: true }));

  it("relays InfLink-rs Discord RPC to the Linux socket", async () => {
    const prefix = process.env.BNCM_WINE_TEST_PREFIX ?? mkdtempSync(join(tmpdir(), "bncm-wine-"));
    await ensurePrefix("wine", prefix);
    // Only the fake socket may be found: point every lookup directory at it.
    const savedEnv = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, TMPDIR: process.env.TMPDIR };
    process.env.XDG_RUNTIME_DIR = runtime;
    process.env.TMPDIR = runtime;
    const discord = fakeDiscord(join(runtime, "discord-ipc-0"));
    await discord.ready;

    const env = wineEnv(prefix);
    const broker = new PipeBroker({ wine: "wine", hostExe, cwd: tmpdir(), env, log });
    const host = new NativePluginHost({
      slug: "InfLinkrs",
      wine: "wine",
      hostExe,
      dll: toWindowsPath(dll!),
      cwd: tmpdir(),
      env,
      betterncmVersion: "1.3.4",
      ncmVersion: [2, 10, 13],
      generation: 1,
      log,
    });
    const handles = new NativeHandles();
    const handler = createNativeRequestHandler(handles);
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
          const res = handler(reply.req) as Record<string, unknown>;
          reply = await session.handle({ op: "nested", rid: reply.req.rid, res });
          continue;
        }
        if ("error" in reply) throw new Error(reply.error);
        return reply.value;
      }
    }
    const dispatch = (type: string, payload?: unknown) =>
      loop({
        op: "call",
        id: "inflink.dispatch",
        args: [JSON.stringify({ type, payload })],
        parent: null,
      });
    host.onRequest = (frame) => session.request(host, frame);
    host.onRelease = (ids, gen) => session.release(host, ids, gen);

    try {
      await broker.start();
      expect(broker.names).toEqual(["discord-ipc-0"]);
      await host.start();
      await loop({ op: "call", id: "inflink.initialize", args: [], parent: null });
      await dispatch("UpdateMetadata", {
        songName: "Pipe Song",
        albumName: "Album",
        authorName: "Artist",
        cover: null,
        ncmId: 1,
        duration: 200000,
      });
      await dispatch("UpdatePlayState", { status: "Playing" });
      await dispatch("EnableDiscord");

      // Handshake through the pipe, then an activity carrying the song.
      await vi.waitFor(() => expect(discord.received.some((m) => m.op === 0)).toBe(true), {
        timeout: 20_000,
      });
      await vi.waitFor(
        () =>
          expect(JSON.stringify(discord.received.filter((m) => m.op === 1))).toContain("Pipe Song"),
        { timeout: 20_000 }
      );
      expect(discord.received.find((m) => m.op === 0)?.body.client_id).toBeTruthy();
      expect(discord.splitFrames()).toBe(0);
      await dispatch("DisableDiscord");
      await loop({ op: "call", id: "inflink.terminate", args: [], parent: null });
    } finally {
      await host.stop();
      await broker.stop();
      discord.close();
      Object.assign(process.env, savedEnv);
      await killWineserver("wine", prefix);
    }
  }, 120_000);
});
