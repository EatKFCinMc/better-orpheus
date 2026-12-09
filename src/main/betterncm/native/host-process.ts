import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";

import { encodeFrame, FrameReader, PROTOCOL_VERSION, type Frame } from "./protocol";
import type { NativeArg } from "./args";

export interface NativeApi {
  id: string;
  arg_types: number[];
}

export interface NativeHostOptions {
  slug: string;
  wine: string;
  hostExe: string;
  /** Plugin DLL as a Windows path (`Z:\...`). */
  dll: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  betterncmVersion: string;
  ncmVersion: [number, number, number];
  generation: number;
  log(level: "error" | "warn" | "info" | "debug", message: string): void;
  handshakeTimeoutMs?: number;
}

export type CallResult = { value: string | null } | { error: string };

/**
 * One Wine process hosting one native plugin. The host dials a loopback port
 * with a one-time token; frames are length-prefixed JSON.
 */
export class NativePluginHost {
  apis: NativeApi[] = [];
  state: "starting" | "ready" | "failed" | "stopped" = "starting";
  failure?: string;
  readonly slug: string;
  /** The host gave up: crashed, failed, timed out or was stopped. */
  onExit?: () => void;
  /** `Invoke`/`Op` frames: requests for the page. */
  onRequest?: (frame: Frame) => void;
  onRelease?: (handles: number[], generation: number) => void;

  private server?: Server;
  private socket?: Socket;
  private child?: ChildProcess;
  private seq = 0;
  private calls = new Map<number, (result: CallResult) => void>();

  constructor(private readonly options: NativeHostOptions) {
    this.slug = options.slug;
  }

  start(): Promise<void> {
    const { options } = this;
    const token = randomBytes(32).toString("hex");
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          this.fail(error.message);
          reject(error);
        } else resolve();
      };
      const timer = setTimeout(
        () => settle(new Error("Native plugin host did not finish loading in time")),
        options.handshakeTimeoutMs ?? 60_000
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
            if (!authenticated) {
              const given = Buffer.from(typeof frame.token === "string" ? frame.token : "");
              const expected = Buffer.from(token);
              if (
                frame.t !== "Hello" ||
                frame.proto !== PROTOCOL_VERSION ||
                given.length !== expected.length ||
                !timingSafeEqual(given, expected)
              ) {
                socket.destroy();
                return settle(new Error("Native plugin host failed the handshake"));
              }
              authenticated = true;
              options.log(
                "info",
                `host up: ${JSON.stringify({ arch: frame.arch, pid: frame.pid, wine: frame.wine_version })}`
              );
              this.send({
                t: "Init",
                slug: options.slug,
                dll: options.dll,
                betterncm_version: options.betterncmVersion,
                ncm_version: options.ncmVersion,
                gen: options.generation,
              });
              continue;
            }
            this.handle(frame, settle);
          }
        });
        socket.on("close", () => this.closed());
        socket.on("error", () => {});
      });
      this.server.on("error", (error) => settle(error));
      this.server.listen(0, "127.0.0.1", () => {
        const address = this.server!.address();
        if (!address || typeof address === "string") return settle(new Error("No port"));
        const child = spawn(options.wine, [options.hostExe], {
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
          settle(new Error(`Native plugin host exited (${signal ?? code}) before loading`));
          this.closed();
        });
      });
    });
  }

  /**
   * Starts a call. `parent` is the host's request seq the call is nested in,
   * or null for a top-level call.
   */
  call(id: string, args: NativeArg[], parent: number | null) {
    const seq = ++this.seq;
    const done = new Promise<CallResult>((resolve) => {
      if (this.state !== "ready")
        return resolve({ error: `Native plugin host exited: ${this.slug}` });
      this.calls.set(seq, resolve);
      this.send({ t: "Call", seq, id, args, parent });
    });
    return { seq, done };
  }

  /** Answers an `Invoke`/`Op` request. */
  reply(frame: Frame) {
    if (this.state === "ready") this.send(frame);
  }

  setGeneration(generation: number) {
    if (this.state === "ready") this.send({ t: "Generation", gen: generation });
  }

  /** Gives up on a host that stopped answering. */
  kill(reason: string) {
    this.fail(reason);
    this.child?.kill("SIGKILL");
    this.closed();
  }

  async stop() {
    if (this.state === "stopped") return;
    const child = this.child;
    if (this.socket && !this.socket.destroyed) this.send({ t: "Shutdown" });
    this.state = "stopped";
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => (child.kill("SIGKILL"), resolve()), 3000);
        child.once("exit", () => (clearTimeout(timer), resolve()));
      });
    }
    this.closed();
  }

  private handle(frame: Frame, settle: (error?: Error) => void) {
    switch (frame.t) {
      case "Loaded":
        this.apis = (frame.apis as NativeApi[]) ?? [];
        this.state = "ready";
        return settle();
      case "LoadFailed":
        return settle(new Error(`${String(frame.stage)}: ${String(frame.message)}`));
      case "Return":
      case "CallError": {
        const resolve = this.calls.get(frame.seq as number);
        if (!resolve) return;
        this.calls.delete(frame.seq as number);
        resolve(
          frame.t === "Return"
            ? { value: (frame.value as string | null) ?? null }
            : { error: String(frame.message) }
        );
        return;
      }
      case "Invoke":
      case "Op":
        return this.onRequest?.(frame);
      case "Release":
        return this.onRelease?.((frame.handles as number[]) ?? [], frame.gen as number);
      case "Log": {
        const level = frame.level as "error" | "warn" | "info" | "debug";
        this.options.log(
          ["error", "warn", "info", "debug"].includes(level) ? level : "info",
          String(frame.msg)
        );
        return;
      }
      default:
        this.options.log("warn", `unexpected frame ${frame.t}`);
    }
  }

  private send(frame: Frame) {
    if (this.socket && !this.socket.destroyed) this.socket.write(encodeFrame(frame));
  }

  private fail(message: string) {
    if (this.state === "stopped") return;
    this.state = "failed";
    this.failure ??= message;
  }

  private closed() {
    this.server?.close();
    if (this.state === "ready" || this.state === "starting") this.fail("host exited");
    for (const resolve of this.calls.values())
      resolve({ error: `Native plugin host exited: ${this.slug}` });
    this.calls.clear();
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
    const onExit = this.onExit;
    this.onExit = undefined;
    onExit?.();
  }
}
