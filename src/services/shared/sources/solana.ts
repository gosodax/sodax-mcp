/** Solana as a swap source. Its messages carry a payload's keccak only. */

import { spokeChainConfig } from "@sodax/types";
import { base58Bytes, isRecord } from "../../../constants.js";
import { ByteReader, hex } from "./bytes.js";
import { base58Hash, nonEvmAdapter } from "./nonEvm.js";

/** A program's id as `solanaCalls` names it: its bytes in `0x` hex. */
const solanaSender = (programId: string) => hex(base58Bytes(programId));

const COMPUTE_BUDGET = solanaSender("ComputeBudget111111111111111111111111111111");

/**
 * The calls in an unsigned v0 tx, as the wallet signs it: each instruction's program and accounts, as `0x` hex ids.
 * A legacy tx, one that loads accounts from a lookup table, or any other shape throws.
 */
function solanaCalls(tx: Uint8Array): { program: string; accounts: string[] }[] {
  // Read in loops, so a bad length runs out of bytes, not memory.
  const reader = new ByteReader(tx);
  reader.take(64 * reader.uleb128());
  if (reader.take(1)[0] !== 0x80) throw new Error("not a v0 Solana message");
  reader.take(3);
  const keys: string[] = [];
  for (let count = reader.uleb128(); count > 0; count--) keys.push(hex(reader.take(32)));
  const key = (index: number) => {
    const id = keys[index];
    if (id === undefined) throw new Error("an account outside the Solana message");
    return id;
  };
  reader.take(32);
  const calls: { program: string; accounts: string[] }[] = [];
  for (let count = reader.uleb128(); count > 0; count--) {
    const program = key(reader.take(1)[0]);
    const accounts = [...reader.take(reader.uleb128())].map(key);
    reader.take(reader.uleb128());
    calls.push({ program, accounts });
  }
  if (reader.uleb128() !== 0 || !reader.done) throw new Error("a Solana message with lookups or trailing bytes");
  return calls;
}

export const SOLANA = nonEvmAdapter({
  family: "SOLANA",
  txHash: { format: "a base58 signature", spell: base58Hash(64) },
  commitsHash: true,
  // The SDK takes the programs from their IDL on chain, so the bytes the wallet signs are checked, not the SDK's `to`:
  // besides the compute budget, one call, to the packaged program. A deposit names the connection it calls too.
  callsPinned(what, raw) {
    const { data } = isRecord(raw) ? raw : {};
    if (typeof data !== "string") return false;
    const { assetManager, connection } = spokeChainConfig.solana.addresses;
    let calls: ReturnType<typeof solanaCalls>;
    try {
      calls = solanaCalls(Buffer.from(data, "base64")).filter(call => call.program !== COMPUTE_BUDGET);
    } catch {
      return false;
    }
    if (calls.length !== 1) return false;
    const [{ program, accounts }] = calls;
    if (what === "message") return program === solanaSender(connection);
    return program === solanaSender(assetManager) && accounts.includes(solanaSender(connection));
  },
});
