import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encodeFrame, FrameReader, PROTOCOL_VERSION, type Frame } from "./protocol";

/** Where Linux Discord clients put `discord-ipc-N`, in lookup order. */
export function discordSocketDirs(env: NodeJS.ProcessEnv = process.env) {
  const runtime = env.XDG_RUNTIME_DIR;
  const dirs = runtime
    ? [
        runtime,
        join(runtime, "app/com.discordapp.Discord"),
        join(runtime, "app/com.discordapp.DiscordCanary"),
        join(runtime, "app/dev.vencord.Vesktop"),
        join(runtime, ".flatpak/dev.vencord.Vesktop/xdg-run"),
        join(runtime, "snap.discord"),
      ]
    : [];
  return [...dirs, env.TMPDIR, env.TMP, env.TEMP, tmpdir(), "/tmp"].filter(
    (dir, i, all): dir is string => !!dir && all.indexOf(dir) === i
  );
}

function isSocket(path: string) {
  try {
    return statSync(path).isSocket();
  } catch {
    return false;
  }
}

/** `discord-ipc-N` names that have a live Unix socket, with its path. */
export function findDiscordSockets(dirs = discordSocketDirs()) {
  const found = new Map<string, string>();
  for (let n = 0; n < 10; n++) {
    const name = `discord-ipc-${n}`;
    const path = dirs.map((dir) => join(dir, name)).find((p) => existsSync(p) && isSocket(p));
    if (path) found.set(name, path);
  }
  return found;
}

/**
 * Regroups a byte stream into whole Discord IPC frames (u32 LE opcode, u32 LE
 * length, body). Windows clients often write a frame's header and body
 * separately, and arRPC (Vesktop's RPC server) drops the connection when they
 * arrive in separate reads. Returns the complete frames ready to write.
 */
export function discordFrameJoiner(maxFrame = 16 * 1024 * 1024) {
  let pending: Buffer = Buffer.alloc(0);
  return (chunk: Buffer): Buffer | undefined => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let end = 0;
    while (pending.length - end >= 8) {
      const length = pending.readUInt32LE(end + 4);
      // Not Discord framing after all: pass everything through untouched.
      if (length > maxFrame) end = pending.length;
      else if (pending.length - end >= 8 + length) end += 8 + length;
      else break;
    }
    if (!end) return undefined;
    const ready = pending.subarray(0, end);
    pending = pending.subarray(end);
    return ready;
  };
}

export interface PipeBrokerOptions {
  wine: string;
  hostExe: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  log(level: "error" | "warn" | "info" | "debug", message: string): void;
  /** How often to look for Discord sockets appearing or going away. */
  pollMs?: number;
}

/**
 * Runs `bncm-host.exe --broker` in the prefix and relays each named pipe
 * connection to the Linux Unix socket of the same name.
 */
export class PipeBroker {
  private server?: Server;
  private socket?: Socket;
  private child?: ChildProcess;
  private poll?: ReturnType<typeof setInterval>;
  private sockets = new Map<string, string>();
  private links = new Map<
    number,
    { socket: Socket; join: (chunk: Buffer) => Buffer | undefined }
  >();
  private stopped = false;

  constructor(private readonly options: PipeBrokerOptions) {}

  get running() {
    return !this.stopped && !!this.socket && !this.socket.destroyed;
  }

  get names() {
    return [...this.sockets.keys()];
  }

  start(): Promise<void> {
    const { options } = this;
    const token = randomBytes(32).toString("hex");
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          void this.stop();
          reject(error);
        } else resolve();
      };
      const timer = setTimeout(
        () => settle(new Error("Pipe broker did not start in time")),
        60_000
      );

      this.server = createServer((socket) => {
        this.server?.close();
        if (this.socket) return socket.destroy();
        this.socket = socket;
        socket.setNoDelay(true);
        const reader = new FrameReader();
        let authenticated = false;
        socket.on("data", (chunk) => {
          let frames: Frame[];
          try {
            frames = reader.push(Buffer.from(chunk));
          } catch (error) {
            socket.destroy();
            return settle(error as Error);
          }
          for (const frame of frames) {
            if (authenticated) {
              this.handle(frame);
              continue;
            }
            const given = Buffer.from(typeof frame.token === "string" ? frame.token : "");
            const expected = Buffer.from(token);
            if (
              frame.t !== "Hello" ||
              frame.proto !== PROTOCOL_VERSION ||
              given.length !== expected.length ||
              !timingSafeEqual(given, expected)
            ) {
              socket.destroy();
              return settle(new Error("Pipe broker failed the handshake"));
            }
            authenticated = true;
            this.sockets = findDiscordSockets();
            this.send({ t: "Init", role: "broker", gen: 0, names: this.names });
            this.poll = setInterval(() => this.refresh(), options.pollMs ?? 3000);
            settle();
          }
        });
        socket.on("close", () => this.closeAll());
        socket.on("error", () => {});
      });
      this.server.on("error", (error) => settle(error));
      this.server.listen(0, "127.0.0.1", () => {
        const address = this.server!.address();
        if (!address || typeof address === "string") return settle(new Error("No port"));
        const child = spawn(options.wine, [options.hostExe, "--broker"], {
          cwd: options.cwd,
          env: {
            ...options.env,
            BNCM_HOST_ADDR: `127.0.0.1:${address.port}`,
            BNCM_HOST_TOKEN: token,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        this.child = child;
        const forward = (level: "info" | "warn") => (data: Buffer) => {
          for (const line of data.toString("utf8").split(/\r?\n/))
            if (line.trim()) options.log(level, line);
        };
        child.stdout?.on("data", forward("info"));
        child.stderr?.on("data", forward("warn"));
        child.on("error", (error) => settle(error));
        child.on("exit", (code, signal) => {
          settle(new Error(`Pipe broker exited (${signal ?? code})`));
          this.closeAll();
        });
      });
    });
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    const child = this.child;
    if (this.socket && !this.socket.destroyed) this.send({ t: "Shutdown" });
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => (child.kill("SIGKILL"), resolve()), 3000);
        child.once("exit", () => (clearTimeout(timer), resolve()));
      });
    }
    this.closeAll();
  }

  /** Serve exactly the names whose Unix socket exists now. */
  private refresh() {
    const next = findDiscordSockets();
    const same =
      next.size === this.sockets.size && [...next].every(([k, v]) => this.sockets.get(k) === v);
    this.sockets = next;
    if (!same) {
      this.options.log("info", `serving pipes: ${this.names.join(", ") || "(none)"}`);
      this.send({ t: "PipeSet", names: this.names });
    }
  }

  private handle(frame: Frame) {
    const id = frame.pipe as number;
    switch (frame.t) {
      case "PipeOpen": {
        const path = this.sockets.get(String(frame.name));
        if (!path) return this.send({ t: "PipeClose", pipe: id });
        const link = connect(path);
        this.links.set(id, { socket: link, join: discordFrameJoiner() });
        this.options.log("debug", `pipe ${id} (${String(frame.name)}) opened → ${path}`);
        link.on("data", (data) =>
          this.send({ t: "PipeData", pipe: id, b64: data.toString("base64") })
        );
        link.on("error", (error) => this.options.log("debug", `pipe ${id}: ${error.message}`));
        link.on("close", () => {
          if (!this.links.delete(id)) return;
          this.options.log("debug", `pipe ${id} closed by Discord`);
          this.send({ t: "PipeClose", pipe: id });
        });
        return;
      }
      case "PipeData": {
        const bytes = Buffer.from(typeof frame.b64 === "string" ? frame.b64 : "", "base64");
        const link = this.links.get(id);
        const ready = link?.join(bytes);
        if (ready) link!.socket.write(ready);
        return;
      }
      case "PipeClose": {
        const link = this.links.get(id);
        this.links.delete(id);
        if (link) this.options.log("debug", `pipe ${id} closed by the plugin`);
        link?.socket.end();
        return;
      }
      case "Log":
        return this.options.log("info", String(frame.msg));
      default:
    }
  }

  private send(frame: Frame) {
    if (this.socket && !this.socket.destroyed) this.socket.write(encodeFrame(frame));
  }

  private closeAll() {
    clearInterval(this.poll);
    this.server?.close();
    for (const link of this.links.values()) link.socket.destroy();
    this.links.clear();
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
  }
}
