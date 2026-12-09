import { ipcRenderer } from "electron";

type Reply =
  | { done: true; value?: string }
  | { error: string }
  | { nested: true; req: { rid: number } & Record<string, unknown> };

type Handler = (req: { rid: number } & Record<string, unknown>) => unknown;

/**
 * The page side of native plugin calls. Every call is one blocking loop with
 * the main process: the reply is either the result or a request the page must
 * run first (a callback, a property access, a released handle), whose result
 * goes back before waiting again. Requests from a plugin's own tasks are
 * delivered the same way after a `wake`.
 */
export function createNativePluginLoop() {
  let handler: Handler | undefined;
  const active: number[] = [];

  function loop(first: Record<string, unknown>) {
    let reply = ipcRenderer.sendSync("betterncm.nativePlugin", first) as Reply | undefined;
    for (;;) {
      if (!reply) throw new Error("BetterNCM host unavailable");
      if ("nested" in reply) {
        const { req } = reply;
        let res: unknown;
        active.push(req.rid);
        try {
          res = handler ? handler(req) : { exception: "native plugin shim not installed" };
        } catch (error) {
          res = { exception: `shim aborted: ${String(error)}` };
        } finally {
          active.pop();
        }
        reply = ipcRenderer.sendSync("betterncm.nativePlugin", {
          op: "nested",
          rid: req.rid,
          res,
        }) as Reply | undefined;
        continue;
      }
      if ("error" in reply) throw new Error(reply.error);
      return reply.value;
    }
  }

  ipcRenderer.on("betterncm.nativePlugin.wake", () => {
    if (active.length) return;
    try {
      loop({ op: "drain" });
    } catch (error) {
      console.error("[BetterNCM] Native plugin request failed", error);
    }
  });

  return {
    call: (id: string, args: unknown[]) =>
      loop({ op: "call", id, args, parent: active.at(-1) ?? null }),
    setHandler(next: Handler) {
      handler = next;
    },
  };
}
