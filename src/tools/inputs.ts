import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex } from "@noble/hashes/utils";
import { z } from "zod";
import { EVM_ADDRESS_PATTERN, EVM_TX_HASH_PATTERN } from "../constants.js";

/**
 * An EVM address in its EIP-55 spelling, or `undefined` when it isn't one or its mixed case fails the checksum. Not the
 * SDK's: a builder-only server never loads it.
 */
export function toChecksumAddress(text: string): string | undefined {
  const typed = text.trim().replace(/^0X/, "0x");
  if (!EVM_ADDRESS_PATTERN.test(typed)) return undefined;
  const hex = typed.slice(2);
  const lower = hex.toLowerCase();
  const hash = bytesToHex(keccak_256(lower));
  const checksummed = [...lower].map((digit, i) => (hash[i] >= "8" ? digit.toUpperCase() : digit)).join("");
  return [lower, lower.toUpperCase(), checksummed].includes(hex) ? `0x${checksummed}` : undefined;
}

/** A 32-byte hex id in lower case, or `undefined` when it isn't one. */
function toHexId(text: string): string | undefined {
  const typed = text.trim().replace(/^0X/, "0x");
  return EVM_TX_HASH_PATTERN.test(typed) ? typed.toLowerCase() : undefined;
}

/** A text input sent on as `spell` writes it, refused with `message` when `spell` gives nothing. */
const spelled = (spell: (text: string) => string | undefined, message: string) =>
  z.string().transform((text, ctx) => {
    const value = spell(text);
    if (value !== undefined) return value;
    ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    return z.NEVER;
  });

/**
 * An EVM address, sent checksummed: some routes match it letter for letter, and all answer a mistyped one with
 * "nothing found".
 */
export const evmAddress = () =>
  spelled(
    toChecksumAddress,
    "Not an EVM address (0x and 40 hex digits), or its capitals don't match its checksum: check each character, or pass it in lower case",
  );

/** The same, with blank text as no address. */
export const optionalEvmAddress = () =>
  z.preprocess(text => (typeof text === "string" && !text.trim() ? undefined : text), evmAddress().optional());

/** An intent hash or a pool id, sent in lower case: that is how the API stores and matches it. */
export const hexId = () => spelled(toHexId, "Not a 32-byte id (0x and 64 hex digits): check that all of it was copied");

/** A source chain's transaction hash as the relay matches it: a hex one in lower case, another chain's as it is. */
export const relayTxHash = () => z.string().transform(text => toHexId(text) ?? text);
