/**
 * Page side of Wine-hosted native plugins, running in the page's main world.
 *
 * Native code sees page values as handles. This shim owns the handle table,
 * turns call arguments into descriptors, and runs what the hosts ask for:
 * calling a page function, reading or writing a property, or dropping a
 * handle. Plain arrays and objects that are small enough travel by value;
 * array buffers the plugin passes in are copied here and copied back after the
 * callback, so writes to them reach the plugin's memory.
 */

export interface NativePluginLoop {
  call(id: string, args: unknown[]): string | undefined;
  setHandler(handler: (req: NativeRequest) => unknown): void;
}

export type NativeRequest = { rid: number; kind: string } & Record<string, any>;

type Desc = unknown;
type Budget = { left: number; issued: number[] };

const SNAPSHOT_DEPTH = 4;
const SNAPSHOT_BUDGET = 64 * 1024;

function toBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function fromBase64(text: string) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function isPlain(value: object) {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export class NativeHandles {
  private values = new Map<number, unknown>([[0, globalThis]]);
  private ids = new Map<unknown, number>([[globalThis, 0]]);
  /** How many times each handle was handed out and not yet released. */
  private exported = new Map<number, number>();
  private next = 1;

  get size() {
    return this.values.size - 1;
  }

  /** Describes a value for native code. */
  describe(value: unknown): Desc {
    return this.describeAt(value, 0, { left: SNAPSHOT_BUDGET, issued: [] });
  }

  private describeAt(value: unknown, depth: number, ctx: Budget): Desc {
    switch (typeof value) {
      case "undefined":
        return { u: 0 };
      case "boolean":
        return value;
      case "number":
        return Number.isFinite(value) ? value : { num: String(value) };
      case "string":
        ctx.left -= value.length;
        return value;
      case "function":
        return this.issue(value, "fn", undefined, ctx);
      case "object":
        break;
      default:
        return { u: 0 };
    }
    if (value === null) return null;
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value))
      return this.issue(value, "ab", value.byteLength, ctx);
    if (depth < SNAPSHOT_DEPTH && (Array.isArray(value) || isPlain(value))) {
      const snapshot = this.snapshot(value, depth, ctx);
      if (snapshot) return snapshot;
    }
    return Array.isArray(value)
      ? this.issue(value, "arr", value.length, ctx)
      : this.issue(value, "obj", undefined, ctx);
  }

  /** By-value copy, or undefined when it would exceed the budget. */
  private snapshot(value: object, depth: number, ctx: Budget): Desc | undefined {
    const mark = ctx.issued.length;
    const left = ctx.left;
    let result: Desc;
    if (Array.isArray(value)) {
      ctx.left -= value.length;
      result = { arr: value.map((item) => this.describeAt(item, depth + 1, ctx)) };
    } else {
      result = {
        obj: Object.entries(value).map(([key, item]) => {
          ctx.left -= key.length + 1;
          return [key, this.describeAt(item, depth + 1, ctx)];
        }),
      };
    }
    if (ctx.left >= 0) return result;
    // Too big: take back the handles issued for its members.
    for (const id of ctx.issued.splice(mark)) this.release(id);
    ctx.left = left;
    return undefined;
  }

  private issue(value: unknown, kind: string, len: number | undefined, ctx: Budget) {
    const desc = this.handle(value, kind, len);
    ctx.issued.push(desc.h);
    return desc;
  }

  private handle(value: unknown, kind: string, len?: number) {
    let id = this.ids.get(value);
    if (id === undefined) {
      id = this.next++;
      this.ids.set(value, id);
      this.values.set(id, value);
    }
    if (id !== 0) this.exported.set(id, (this.exported.get(id) ?? 0) + 1);
    return len === undefined ? { h: id, k: kind } : { h: id, k: kind, len };
  }

  get(id: number) {
    return this.values.get(id);
  }

  release(id: number) {
    const count = (this.exported.get(id) ?? 0) - 1;
    if (count > 0) {
      this.exported.set(id, count);
      return;
    }
    this.exported.delete(id);
    if (id === 0) return;
    this.ids.delete(this.values.get(id));
    this.values.delete(id);
  }

  /** Builds a page value from a descriptor, collecting copied array buffers. */
  revive(desc: Desc, buffers: [number, ArrayBuffer][]): unknown {
    if (desc === null || typeof desc !== "object") return desc;
    const d = desc as Record<string, any>;
    if ("u" in d) return undefined;
    if ("num" in d) return Number(d.num);
    if ("h" in d) return this.values.get(d.h);
    if ("ab" in d) {
      const buffer = fromBase64(d.ab.b64 ?? "");
      buffers.push([d.ab.id, buffer]);
      return buffer;
    }
    if ("arr" in d) return (d.arr as Desc[]).map((item) => this.revive(item, buffers));
    if ("obj" in d)
      return Object.fromEntries(
        (d.obj as [string, Desc][]).map(([key, item]) => [key, this.revive(item, buffers)])
      );
    return undefined;
  }
}

export function createNativeRequestHandler(handles: NativeHandles) {
  return (req: NativeRequest): unknown => {
    switch (req.kind) {
      case "invoke": {
        const buffers: [number, ArrayBuffer][] = [];
        const fn = handles.get(req.fn);
        const self = handles.revive(req.this, buffers);
        const args = ((req.args as Desc[]) ?? []).map((arg) => handles.revive(arg, buffers));
        let res: Record<string, unknown>;
        try {
          if (typeof fn !== "function") throw new TypeError("not a function");
          res = { ok: handles.describe(Reflect.apply(fn, self, args)) };
        } catch (error) {
          res = { exception: String(error) };
        }
        res.buffers = buffers
          .filter(([, buffer]) => !buffer.detached)
          .map(([id, buffer]) => ({ id, b64: toBase64(buffer) }));
        return res;
      }
      case "op":
        try {
          return { ok: runOp(handles, req) };
        } catch (error) {
          return { error: String(error) };
        }
      case "release":
        for (const id of (req.handles as number[]) ?? []) handles.release(id);
        return {};
      default:
        return { exception: `unknown request ${req.kind}` };
    }
  };
}

function runOp(handles: NativeHandles, req: NativeRequest): unknown {
  const target = handles.get(req.target) as any;
  if (target === null || (typeof target !== "object" && typeof target !== "function"))
    throw new TypeError("not an object");
  const key = req.op.endsWith("_index") ? req.index : req.key;
  switch (req.op) {
    case "get_key":
    case "get_index":
      return handles.describe(target[key]);
    case "set_key":
    case "set_index":
      target[key] = handles.revive(req.value, []);
      return true;
    case "has_key":
    case "has_index":
      return key in target;
    case "del_key":
    case "del_index":
      return delete target[key];
    case "keys":
      return Object.keys(target);
    default:
      throw new Error(`unknown op ${req.op}`);
  }
}

/**
 * Routes `betterncm_native.native_plugin.call` through the native plugin loop
 * when Wine support exposed one; otherwise leaves the bridge as it is.
 */
export function installNativePluginShim(page: any = window) {
  const loop: NativePluginLoop | undefined = page.__betterNCMNativePlugin;
  const native = page.betterncm_native;
  if (!loop || !native) return;
  const handles = new NativeHandles();
  loop.setHandler(createNativeRequestHandler(handles));
  const original = native.native_plugin;
  const shim = {
    getRegisteredAPIs: () => original.getRegisteredAPIs(),
    call(id: string, args: unknown) {
      if (!Array.isArray(args)) throw new Error("The second argument should be an array.");
      return loop.call(
        id,
        args.map((arg) => handles.describe(arg))
      );
    },
  };
  try {
    native.native_plugin = shim;
  } catch {
    // Fall through to the check below.
  }
  if (native.native_plugin !== shim)
    console.error("[BetterNCM] Could not install the native plugin bridge");
}
