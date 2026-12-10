import { open } from "node:fs/promises";

/**
 * The header fields that identify a GGUF speech model: all three live in the
 * `general.*` key/value block that starts right after the 24-byte file header.
 */
export interface GgufHeader {
  /** `general.architecture`, e.g. "cohere_v2" or "parakeet" */
  architecture: string;
  /** `general.name`, e.g. "Cohere Transcribe 2.0" */
  name: string;
  /** `general.file_type`: the ggml type most weights are stored in */
  fileType: number;
}

/** ggml `file_type` values of the quantizations model files ship in */
export const GGUF_FILE_TYPES: Record<number, string> = {
  0: "F32",
  1: "F16",
  7: "Q8_0",
  15: "Q4_K_M",
  17: "Q5_K_M",
  18: "Q6_K",
  32: "BF16",
};

const FIRST_READ_BYTES = 256 * 1024;
/** Tokenizer tables make large headers; beyond this the file is not one we can read. */
const MAX_HEADER_BYTES = 8 * 1024 * 1024;

const TYPE_U8 = 0;
const TYPE_I8 = 1;
const TYPE_U16 = 2;
const TYPE_I16 = 3;
const TYPE_U32 = 4;
const TYPE_I32 = 5;
const TYPE_F32 = 6;
const TYPE_BOOL = 7;
const TYPE_STRING = 8;
const TYPE_ARRAY = 9;
const TYPE_U64 = 10;
const TYPE_I64 = 11;
const TYPE_F64 = 12;

const SCALAR_BYTES: Record<number, number> = {
  [TYPE_U8]: 1,
  [TYPE_I8]: 1,
  [TYPE_U16]: 2,
  [TYPE_I16]: 2,
  [TYPE_U32]: 4,
  [TYPE_I32]: 4,
  [TYPE_F32]: 4,
  [TYPE_BOOL]: 1,
  [TYPE_U64]: 8,
  [TYPE_I64]: 8,
  [TYPE_F64]: 8,
};

/** Reads little-endian values; running past the buffer throws RangeError. */
class Reader {
  offset = 0;

  constructor(private readonly buffer: Buffer) {}

  bytes(count: number): Buffer {
    const end = this.offset + count;
    if (end > this.buffer.length) throw new RangeError("buffer ends");
    const slice = this.buffer.subarray(this.offset, end);
    this.offset = end;
    return slice;
  }

  u32(): number {
    return this.bytes(4).readUInt32LE(0);
  }

  /** GGUF counts and lengths are 64-bit; sizes here stay far below 2^53. */
  u64(): number {
    return Number(this.bytes(8).readBigUInt64LE(0));
  }

  string(): string {
    return this.bytes(this.u64()).toString("utf-8");
  }

  value(type: number): unknown {
    if (type === TYPE_STRING) return this.string();
    if (type === TYPE_ARRAY) {
      const itemType = this.u32();
      const count = this.u64();
      for (let i = 0; i < count; i++) this.value(itemType);
      return undefined;
    }
    const width = SCALAR_BYTES[type];
    if (width === undefined) throw new TypeError(`unknown GGUF value type ${type}`);
    return this.bytes(width);
  }
}

/**
 * Read the identifying keys from the start of a GGUF file image.
 * Returns "truncated" when the buffer ends before the keys are reached and
 * null when the bytes are not a GGUF header.
 */
export function parseGgufHeader(buffer: Buffer): GgufHeader | "truncated" | null {
  if (buffer.length < 4) return "truncated";
  if (buffer.toString("ascii", 0, 4) !== "GGUF") return null;

  const reader = new Reader(buffer);
  reader.bytes(4);
  let version: number;
  let kvCount: number;
  try {
    version = reader.u32();
    reader.u64(); // tensor count
    kvCount = reader.u64();
  } catch {
    return "truncated";
  }
  if (version !== 2 && version !== 3) return null;

  const keys: Partial<GgufHeader> = {};
  try {
    for (let i = 0; i < kvCount; i++) {
      const key = reader.string();
      const type = reader.u32();
      if (key === "general.architecture") {
        if (type !== TYPE_STRING) return null;
        keys.architecture = reader.string();
      } else if (key === "general.name") {
        if (type !== TYPE_STRING) return null;
        keys.name = reader.string();
      } else if (key === "general.file_type") {
        const width = SCALAR_BYTES[type];
        if (width === undefined) return null;
        const raw = reader.bytes(width);
        keys.fileType = width === 8 ? Number(raw.readBigUInt64LE(0)) : raw.readUIntLE(0, width);
      } else {
        reader.value(type);
      }
      if (keys.architecture !== undefined && keys.name !== undefined && keys.fileType !== undefined) {
        return { architecture: keys.architecture, name: keys.name, fileType: keys.fileType };
      }
    }
  } catch (error) {
    if (error instanceof RangeError) return "truncated";
    if (error instanceof TypeError) return null;
    throw error;
  }
  return null;
}

/**
 * The identifying header of a GGUF file, or null when the file is not a GGUF
 * model (or its header is unreadable). Only the first megabytes are read.
 */
export async function readGgufHeader(path: string): Promise<GgufHeader | null> {
  const handle = await open(path, "r").catch(() => null);
  if (!handle) return null;

  try {
    const { size } = await handle.stat();
    const limit = Math.min(size, MAX_HEADER_BYTES);
    let length = Math.min(size, FIRST_READ_BYTES);
    for (;;) {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, 0);
      const header = parseGgufHeader(buffer.subarray(0, bytesRead));
      if (header !== "truncated" || bytesRead >= limit) return header === "truncated" ? null : header;
      length = Math.min(limit, length * 4);
    }
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}
