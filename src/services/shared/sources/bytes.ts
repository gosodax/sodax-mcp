/** Bytes as `0x` hex, and a bounds-checked reader for a chain's binary layout. */

export const hex = (bytes: Uint8Array) => `0x${Buffer.from(bytes).toString("hex")}`;

/** Whether `hex` holds `bytes` (bare lowercase hex), on a byte's boundary. */
export function carries(hex: string, bytes: string): boolean {
  const within = hex.replace(/^0x/i, "").toLowerCase();
  for (let at = within.indexOf(bytes); at !== -1; at = within.indexOf(bytes, at + 1)) {
    if (at % 2 === 0) return true;
  }
  return false;
}

/** Reads fixed layouts front to back; reading past the end throws, so a short or odd input is refused. */
export class ByteReader {
  constructor(
    private readonly bytes: Uint8Array,
    private at = 0,
  ) {}

  get done(): boolean {
    return this.at === this.bytes.length;
  }

  take(length: number): Uint8Array {
    if (!Number.isSafeInteger(length) || length < 0 || this.at + length > this.bytes.length) {
      throw new Error("read past the end");
    }
    const bytes = this.bytes.subarray(this.at, this.at + length);
    this.at += length;
    return bytes;
  }

  /** BCS's ULEB128 length, which Solana's compact-u16 is too. */
  uleb128(): number {
    let value = 0;
    for (let shift = 0; shift < 32; shift += 7) {
      const [byte] = this.take(1);
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("ULEB128 too long");
  }
}
