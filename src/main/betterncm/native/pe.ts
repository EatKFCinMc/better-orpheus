import { openSync, readSync, closeSync } from "node:fs";

/** Machine type of a PE image: x64, x86, or undefined when not a PE file. */
export function peArch(path: string): "x64" | "x86" | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const dos = Buffer.alloc(64);
    if (readSync(fd, dos, 0, 64, 0) < 64 || dos.toString("latin1", 0, 2) !== "MZ") return undefined;
    const offset = dos.readUInt32LE(0x3c);
    const header = Buffer.alloc(6);
    if (readSync(fd, header, 0, 6, offset) < 6 || header.toString("latin1", 0, 4) !== "PE\0\0")
      return undefined;
    const machine = header.readUInt16LE(4);
    return machine === 0x8664 ? "x64" : machine === 0x14c ? "x86" : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
