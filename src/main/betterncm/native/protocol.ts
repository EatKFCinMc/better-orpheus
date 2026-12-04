// Channel B framing between the main process and a Wine plugin host
export const PROTOCOL_VERSION = 1;
export const MAX_FRAME = 256 * 1024 * 1024;

export interface Frame {
  t: string;
  [key: string]: unknown;
}

export function encodeFrame(message: Frame): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  if (body.length > MAX_FRAME) throw new Error(`Frame too large: ${body.length} bytes`);
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

/** Incremental decoder for a byte stream of frames. */
export class FrameReader {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Frame[] {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames: Frame[] = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length > MAX_FRAME) throw new Error(`Frame too large: ${length} bytes`);
      if (this.buffer.length < 4 + length) break;
      const body = this.buffer.subarray(4, 4 + length).toString("utf8");
      this.buffer = this.buffer.subarray(4 + length);
      const frame = JSON.parse(body) as Frame;
      if (!frame || typeof frame.t !== "string") throw new Error("Malformed frame");
      frames.push(frame);
    }
    return frames;
  }
}
