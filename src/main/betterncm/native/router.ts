/**
 * Per-page scheduler between the page's blocking native calls and the plugin
 * hosts' requests for page values.
 *
 * The page talks to us through one sendSync loop: every reply is either the
 * final result (`done`/`error`) or a request the page must run first
 * (`nested`), after which it sends the result and waits again. Requests a
 * host makes while serving a page call are nested in that call. Requests a
 * host makes from a posted task go to the outbox: the page drains it when idle
 * (after a `wake`), and when the page is blocked on a top-level call to that
 * same host they are promoted into that call, since the host cannot get to the
 * call before its task is done.
 */
import { convertArgs, type NativeArg } from "./args";
import type { Frame } from "./protocol";
import type { CallResult } from "./host-process";

export interface RouterHost {
  readonly slug: string;
  readonly state: string;
  call(
    id: string,
    args: NativeArg[],
    parent: number | null
  ): { seq: number; done: Promise<CallResult> };
  reply(frame: Frame): void;
  kill(reason: string): void;
}

export interface RouterApi {
  host: RouterHost;
  argTypes: readonly number[];
}

/** What the page sends. */
export type PageOp =
  | { op: "call"; id: unknown; args: unknown; parent: number | null }
  | { op: "nested"; rid: number; res: Record<string, unknown> }
  | { op: "drain" };

/** A request the page runs: `invoke`, `op` or `release`. */
export type PageRequest = { rid: number; kind: string } & Record<string, unknown>;

export type PageReply =
  | { done: true; value?: string }
  | { error: string }
  | { nested: true; req: PageRequest };

type CallFrame = {
  kind: "call";
  host: RouterHost;
  seq: number;
  parent: number | null;
  result?: CallResult;
};
type RequestFrame = {
  kind: "req";
  host: RouterHost;
  rid: number;
  /** The host's request seq; absent for releases. */
  hostSeq?: number;
  type: "Invoke" | "Op" | "Release";
  promoted: boolean;
};
type DrainFrame = { kind: "drain" };
type StackFrame = CallFrame | RequestFrame | DrainFrame;

type Queued = {
  host: RouterHost;
  type: "Invoke" | "Op" | "Release";
  hostSeq?: number;
  req: Record<string, unknown>;
};

export interface PageSessionOptions {
  resolveApi(id: string): RouterApi | undefined;
  /** Ask an idle page to drain the outbox. */
  wake(): void;
  /** How long the page may wait on a host that is not asking for anything. */
  timeoutMs?: number;
  maxDepth?: number;
}

export class PageSession {
  generation = 0;
  private stack: StackFrame[] = [];
  private outbox: Queued[] = [];
  private pending?: (reply: PageReply) => void;
  private timer?: ReturnType<typeof setTimeout>;
  private nextRid = 1;
  private woken = false;

  constructor(private readonly options: PageSessionOptions) {}

  /** Handles one sendSync from the page; resolves with what to send back. */
  handle(op: PageOp): Promise<PageReply> {
    if (this.pending) {
      // The page can only send while it is not waiting; a stale waiter means
      // the previous loop was torn down.
      this.settle({ error: "page restarted the native call loop" });
    }
    switch (op.op) {
      case "call":
        return this.call(op);
      case "nested":
        return this.nested(op);
      case "drain":
        this.woken = false;
        this.unwind(null);
        if (!this.outbox.length) return Promise.resolve({ done: true });
        this.stack.push({ kind: "drain" });
        return this.wait();
      default:
        return Promise.resolve({ error: "unknown native call operation" });
    }
  }

  /** A host asks the page for something. */
  request(host: RouterHost, frame: Frame) {
    const type = frame.t as "Invoke" | "Op";
    const hostSeq = frame.seq as number;
    if (frame.gen !== this.generation) return host.reply(failure(type, hostSeq, "context invalid"));
    const { t: _t, seq: _seq, nested_of, gen: _gen, ...req } = frame;
    if (nested_of !== undefined && nested_of !== null) {
      const top = this.stack.at(-1);
      if (!this.pending || top?.kind !== "call" || top.host !== host || top.seq !== nested_of)
        return host.reply(failure(type, hostSeq, "invalid nesting"));
      this.deliver(host, type, hostSeq, req, false);
      return;
    }
    this.enqueue({ host, type, hostSeq, req });
  }

  release(host: RouterHost, handles: number[], generation: number) {
    if (generation !== this.generation || !handles.length) return;
    this.enqueue({ host, type: "Release", req: { handles } });
  }

  /** A host is gone: drop its queued requests and stop waiting for it. */
  hostGone(host: RouterHost, reason: string) {
    this.outbox = this.outbox.filter((item) => item.host !== host);
    for (const frame of this.stack)
      if (frame.kind === "call" && frame.host === host && !frame.result)
        frame.result = { error: reason };
    if (this.pending) this.pump();
  }

  /** The page is unloading: fail everything in flight. */
  reset(generation: number) {
    for (const frame of this.stack)
      if (frame.kind === "req" && frame.hostSeq !== undefined)
        frame.host.reply(failure(frame.type, frame.hostSeq, "context invalid"));
    for (const item of this.outbox)
      if (item.hostSeq !== undefined)
        item.host.reply(failure(item.type, item.hostSeq, "context invalid"));
    this.stack = [];
    this.outbox = [];
    this.woken = false;
    if (this.pending) this.settle({ error: "page unloaded" });
    this.generation = generation;
  }

  private call(op: Extract<PageOp, { op: "call" }>): Promise<PageReply> {
    this.unwind(op.parent);
    const api = this.options.resolveApi(String(op.id));
    if (!api) return Promise.resolve({ error: "Invalid api id" });
    if (!Array.isArray(op.args))
      return Promise.resolve({ error: "The second argument should be an array." });
    const { host } = api;
    if (host.state !== "ready")
      return Promise.resolve({ error: `Native plugin host exited: ${host.slug}` });
    if (this.stack.length >= (this.options.maxDepth ?? 32))
      return Promise.resolve({ error: "Native call stack too deep" });

    // Nest the call in the host's innermost request on the stack, if any.
    let parent: number | null = null;
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const frame = this.stack[i];
      if (frame.kind === "req" && frame.host === host && frame.hostSeq !== undefined) {
        if (this.stack.slice(i + 1).some((f) => f.kind === "req" && f.promoted))
          return Promise.resolve({
            error: `Native plugin ${host.slug} is busy in another callback`,
          });
        parent = frame.hostSeq;
        break;
      }
    }

    let args: NativeArg[];
    try {
      args = convertArgs(api.argTypes, op.args);
    } catch (error) {
      return Promise.resolve({ error: (error as Error).message });
    }
    const { seq, done } = host.call(String(op.id), args, parent);
    const frame: CallFrame = { kind: "call", host, seq, parent };
    this.stack.push(frame);
    void done.then((result) => {
      frame.result = result;
      if (this.pending) this.pump();
    });
    return this.wait();
  }

  private nested(op: Extract<PageOp, { op: "nested" }>): Promise<PageReply> {
    const top = this.stack.at(-1);
    if (top?.kind !== "req" || top.rid !== op.rid) {
      this.unwind(null);
      return Promise.resolve({ error: "native callback finished out of order" });
    }
    this.stack.pop();
    if (top.hostSeq !== undefined && top.type !== "Release" && top.host.state === "ready") {
      const t = top.type === "Invoke" ? "InvokeResult" : "OpResult";
      top.host.reply({ t, seq: top.hostSeq, ...op.res });
    }
    return this.wait();
  }

  private enqueue(item: Queued) {
    this.outbox.push(item);
    if (this.pending) this.pump();
    else if (!this.stack.length && !this.woken) {
      this.woken = true;
      this.options.wake();
    }
  }

  private wait(): Promise<PageReply> {
    return new Promise((resolve) => {
      this.pending = resolve;
      this.pump();
    });
  }

  /** Decides what the waiting page gets next, if anything. */
  private pump() {
    const top = this.stack.at(-1);
    if (!top) return this.settle({ done: true });
    if (top.kind === "call") {
      if (top.result) {
        this.stack.pop();
        return this.settle(
          "error" in top.result
            ? { error: top.result.error }
            : { done: true, value: top.result.value ?? undefined }
        );
      }
      // The host finishes its current task before this call, so hand the
      // page whatever that task is waiting for.
      if (top.parent === null) {
        const index = this.outbox.findIndex((item) => item.host === top.host);
        if (index >= 0) {
          const [item] = this.outbox.splice(index, 1);
          return this.deliver(item.host, item.type, item.hostSeq, item.req, true);
        }
      }
      return this.arm(top.host);
    }
    if (top.kind === "drain") {
      const item = this.outbox.shift();
      if (item) return this.deliver(item.host, item.type, item.hostSeq, item.req, false);
      this.stack.pop();
      return this.settle({ done: true });
    }
    // A request frame on top means the page is running it, not waiting.
  }

  private deliver(
    host: RouterHost,
    type: Queued["type"],
    hostSeq: number | undefined,
    req: Record<string, unknown>,
    promoted: boolean
  ) {
    const rid = this.nextRid++;
    this.stack.push({ kind: "req", host, rid, hostSeq, type, promoted });
    this.settle({
      nested: true,
      req: { ...req, rid, kind: type.toLowerCase() },
    });
  }

  /** Times out a page blocked on a host that is not asking for anything. */
  private arm(host: RouterHost) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const reason = `Native plugin ${host.slug} timed out`;
      host.kill(reason);
      this.hostGone(host, reason);
    }, this.options.timeoutMs ?? 10_000);
  }

  private settle(reply: PageReply) {
    clearTimeout(this.timer);
    const pending = this.pending;
    this.pending = undefined;
    pending?.(reply);
  }

  /** Drops frames above the page's current request `rid` (abandoned work). */
  private unwind(rid: number | null) {
    while (this.stack.length) {
      const top = this.stack.at(-1)!;
      if (rid !== null && top.kind === "req" && top.rid === rid) return;
      this.stack.pop();
      if (top.kind === "req" && top.hostSeq !== undefined)
        top.host.reply(failure(top.type, top.hostSeq, "abandoned"));
    }
  }
}

function failure(type: "Invoke" | "Op" | "Release", seq: number, message: string): Frame {
  return type === "Invoke"
    ? { t: "InvokeResult", seq, exception: message }
    : { t: "OpResult", seq, error: message };
}
