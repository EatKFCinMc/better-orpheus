/**
 * Converts the page's argument descriptors to call arguments by the types the
 * plugin registered with `addNativeAPI`, with CEF 91's value semantics.
 *
 * Descriptors are what the page shim produces: JSON primitives as themselves,
 * `{u:0}` for undefined, `{num:"NaN"}` for non-finite numbers, and objects for
 * page handles or by-value snapshots.
 */
export const NativeApiType = {
  Int: 0,
  Boolean: 1,
  Double: 2,
  String: 3,
  V8Value: 4,
} as const;

export type NativeArg =
  | { i: number }
  | { b: boolean }
  | { d: number }
  | { s: string }
  | { v: unknown };

/** CEF 91 `get_int_value`: 0 for non-integers and values outside int32. */
function toCefInt(value: unknown) {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= -(2 ** 31) &&
    value < 2 ** 31
    ? value
    : 0;
}

export function convertArgs(types: readonly number[], args: readonly unknown[]): NativeArg[] {
  if (args.length !== types.length) throw new Error("Wrong args count.");
  return types.map((type, index): NativeArg => {
    const value = args[index];
    switch (type) {
      case NativeApiType.Int:
        return { i: toCefInt(value) };
      case NativeApiType.Boolean:
        return { b: value === true };
      case NativeApiType.Double:
        return { d: typeof value === "number" && Number.isFinite(value) ? value : 0 };
      case NativeApiType.String:
        return { s: typeof value === "string" ? value : "" };
      case NativeApiType.V8Value:
        return { v: value === undefined ? { u: 0 } : value };
      default:
        throw new Error("Unsupported argument value!");
    }
  });
}
