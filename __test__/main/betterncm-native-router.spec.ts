import { describe, expect, it, vi } from "vitest";

import { PageSession, type RouterHost } from "../../src/main/betterncm/native/router";
import type { CallResult } from "../../src/main/betterncm/native/host-process";
import { createNativeRequestHandler, NativeHandles } from "../../src/betterncm/native-shim";

function fakeHost(slug = "X") {
  const calls: { id: string; parent: number | null; seq: number; finish(r: CallResult): void }[] =
    [];
  let seq = 0;
  const reply = vi.fn<RouterHost["reply"]>();
  const host: RouterHost & { calls: typeof calls; reply: typeof reply; state: string } = {
    slug,
    state: "ready",
    calls,
    reply,
    kill: vi.fn(),
    call(id, _args, parent) {
      const s = ++seq;
      let finish!: (r: CallResult) => void;
      const done = new Promise<CallResult>((resolve) => (finish = resolve));
      calls.push({ id, parent, seq: s, finish });
      return { seq: s, done };
    },
  };
  return host;
}

function session(hosts: Record<string, ReturnType<typeof fakeHost>>, wake = vi.fn()) {
  const s = new PageSession({
    resolveApi: (id) => {
      const host = hosts[id.split(".")[0]];
      return host && { host, argTypes: [4] };
    },
    wake,
  });
  s.reset(1);
  return s;
}

const tick = () => new Promise((resolve) => setTimeout(resolve));

describe("native plugin page session", () => {
  it("returns a plain call result", async () => {
    const x = fakeHost();
    const s = session({ X: x });
    const reply = s.handle({ op: "call", id: "X.f", args: [1], parent: null });
    await tick();
    expect(x.calls[0]).toMatchObject({ id: "X.f", parent: null });
    x.calls[0].finish({ value: "ok" });
    expect(await reply).toEqual({ done: true, value: "ok" });
  });

  it("runs a nested callback inside the call and resumes it", async () => {
    const x = fakeHost();
    const s = session({ X: x });
    const first = s.handle({ op: "call", id: "X.f", args: [1], parent: null });
    await tick();
    s.request(x, { t: "Invoke", seq: 7, nested_of: 1, gen: 1, fn: 3, args: [] });
    const nested = await first;
    expect(nested).toMatchObject({ nested: true, req: { kind: "invoke", fn: 3 } });
    const rid = (nested as { req: { rid: number } }).req.rid;

    // The callback calls back into the same host: nested in request 7.
    const inner = s.handle({ op: "call", id: "X.g", args: [2], parent: rid });
    await tick();
    expect(x.calls[1]).toMatchObject({ id: "X.g", parent: 7 });
    x.calls[1].finish({ value: null });
    expect(await inner).toEqual({ done: true, value: undefined });

    const resumed = s.handle({ op: "nested", rid, res: { ok: 5 } });
    await tick();
    expect(x.reply).toHaveBeenCalledWith({ t: "InvokeResult", seq: 7, ok: 5 });
    x.calls[0].finish({ value: "done" });
    expect(await resumed).toEqual({ done: true, value: "done" });
  });

  it("wakes an idle page for task requests and drains them in order", async () => {
    const x = fakeHost();
    const wake = vi.fn();
    const s = session({ X: x }, wake);
    s.request(x, { t: "Invoke", seq: 1, gen: 1, fn: 1, args: [] });
    s.release(x, [4, 5], 1);
    expect(wake).toHaveBeenCalledTimes(1);
    const a = await s.handle({ op: "drain" });
    expect(a).toMatchObject({ nested: true, req: { kind: "invoke" } });
    const b = await s.handle({ op: "nested", rid: (a as any).req.rid, res: { ok: null } });
    expect(b).toMatchObject({ nested: true, req: { kind: "release", handles: [4, 5] } });
    expect(await s.handle({ op: "nested", rid: (b as any).req.rid, res: {} })).toEqual({
      done: true,
    });
    expect(x.reply).toHaveBeenCalledTimes(1);
  });

  it("promotes a host's queued task request into a blocking call to that host", async () => {
    const x = fakeHost();
    const s = session({ X: x });
    s.request(x, { t: "Invoke", seq: 9, gen: 1, fn: 1, args: [] });
    const reply = await s.handle({ op: "call", id: "X.f", args: [1], parent: null });
    expect(reply).toMatchObject({ nested: true, req: { kind: "invoke" } });
  });

  it("refuses to re-enter a host across a promoted callback", async () => {
    const x = fakeHost("X");
    const y = fakeHost("Y");
    const s = session({ X: x, Y: y });
    // X runs a task and asks the page (drained), the callback calls Y,
    // Y's queued task request is promoted, and that callback calls X.
    s.request(x, { t: "Invoke", seq: 1, gen: 1, fn: 1, args: [] });
    const a = (await s.handle({ op: "drain" })) as any;
    s.request(y, { t: "Invoke", seq: 2, gen: 1, fn: 2, args: [] });
    const b = (await s.handle({ op: "call", id: "Y.f", args: [0], parent: a.req.rid })) as any;
    expect(b).toMatchObject({ nested: true });
    const c = await s.handle({ op: "call", id: "X.g", args: [0], parent: b.req.rid });
    expect(c).toEqual({ error: "Native plugin X is busy in another callback" });
  });

  it("fails waiting calls when the host goes away or the page unloads", async () => {
    const x = fakeHost();
    const s = session({ X: x });
    const reply = s.handle({ op: "call", id: "X.f", args: [1], parent: null });
    await tick();
    s.hostGone(x, "Native plugin host exited: X");
    expect(await reply).toEqual({ error: "Native plugin host exited: X" });

    const again = s.handle({ op: "call", id: "X.f", args: [1], parent: null });
    await tick();
    s.reset(2);
    expect(await again).toMatchObject({ error: "page unloaded" });

    // Queued requests of the old page and late ones both get "context invalid".
    const y = fakeHost("Y");
    const t = session({ Y: y });
    t.request(y, { t: "Op", seq: 3, gen: 1, target: 0, op: "keys" });
    t.reset(2);
    expect(y.reply).toHaveBeenLastCalledWith({ t: "OpResult", seq: 3, error: "context invalid" });
    t.request(y, { t: "Invoke", seq: 4, gen: 1, fn: 1, args: [] });
    expect(y.reply).toHaveBeenLastCalledWith({
      t: "InvokeResult",
      seq: 4,
      exception: "context invalid",
    });
  });

  it("reports unknown APIs and bad arguments like upstream", async () => {
    const s = session({});
    expect(await s.handle({ op: "call", id: "nope", args: [], parent: null })).toEqual({
      error: "Invalid api id",
    });
    const x = fakeHost();
    const t = session({ X: x });
    expect(await t.handle({ op: "call", id: "X.f", args: "x", parent: null })).toEqual({
      error: "The second argument should be an array.",
    });
    expect(await t.handle({ op: "call", id: "X.f", args: [], parent: null })).toEqual({
      error: "Wrong args count.",
    });
  });
});

describe("native plugin page shim", () => {
  it("snapshots small plain values and hands out handles for the rest", () => {
    const h = new NativeHandles();
    const fn = () => 1;
    expect(h.describe({ a: [1, "x", null, undefined], f: fn })).toEqual({
      obj: [
        ["a", { arr: [1, "x", null, { u: 0 }] }],
        ["f", { h: 1, k: "fn" }],
      ],
    });
    expect(h.describe(new Map())).toEqual({ h: 2, k: "obj" });
    expect(h.describe(NaN)).toEqual({ num: "NaN" });
    const big = Array.from({ length: 70_000 }, () => 0);
    expect(h.describe(big)).toEqual({ h: 3, k: "arr", len: 70_000 });
    // Handles stay until every export is released.
    h.describe(fn);
    h.release(1);
    expect(h.get(1)).toBe(fn);
    h.release(1);
    expect(h.get(1)).toBeUndefined();
  });

  it("runs callbacks with copied buffers and reports exceptions", () => {
    const h = new NativeHandles();
    const run = createNativeRequestHandler(h);
    const fill = h.describe(
      (buf: ArrayBuffer, n: number) => (new Uint8Array(buf).fill(n), "ok")
    ) as any;
    const res = run({
      rid: 1,
      kind: "invoke",
      fn: fill.h,
      this: null,
      args: [{ ab: { id: 42, b64: btoa("\0\0") } }, 7],
    }) as any;
    expect(res).toEqual({ ok: "ok", buffers: [{ id: 42, b64: btoa("\x07\x07") }] });
    const boom = h.describe(() => {
      throw new Error("boom");
    }) as any;
    expect(run({ rid: 2, kind: "invoke", fn: boom.h, this: null, args: [] })).toMatchObject({
      exception: "Error: boom",
    });
  });

  it("serves property operations on page objects", () => {
    const h = new NativeHandles();
    const run = createNativeRequestHandler(h);
    const target = new (class {
      a = 1;
    })();
    const { h: id } = h.describe(target) as any;
    expect(run({ rid: 1, kind: "op", target: id, op: "get_key", key: "a" })).toEqual({ ok: 1 });
    run({ rid: 2, kind: "op", target: id, op: "set_key", key: "b", value: "x" });
    expect(run({ rid: 3, kind: "op", target: id, op: "keys" })).toEqual({ ok: ["a", "b"] });
    expect(run({ rid: 4, kind: "op", target: 999, op: "keys" })).toMatchObject({
      error: expect.any(String),
    });
  });
});
