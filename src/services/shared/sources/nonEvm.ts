/**
 * What the non-EVM families share. Their steps are built here by the SDK from the checked intent: blockhash,
 * sequence and fees make the Swaps API's own build differ from any rebuild, so it can't be checked byte for byte.
 */

import { BASE58, base58Bytes, isRecord } from "../../../constants.js";
import { logger } from "../../logger.js";
import { type DepositParams, buildDeposit, buildMessage, buildNonEvmCancel } from "../../sodax.js";
import type { ChainInfo } from "../../sodaxApi.js";
import { ActionError } from "../errors.js";
import {
  type DepositKind,
  MESSAGE_KINDS,
  type NonEvmSourceType,
  type NonEvmStep,
  type Source,
  type SourceAdapter,
  type StepKind,
} from "./types.js";

/**
 * The SDK's deposit from a non-EVM chain (`buildDeposit`). It reads the chain to build it, and a wallet it can't build
 * for (no account, too little for fees) fails the same way as an outage, where a retry is more likely to help.
 */
export const builtDeposit = (kind: string, chain: ChainInfo, params: DepositParams): Promise<unknown> =>
  buildDeposit(params).catch(() => {
    throw new ActionError("CHAIN_UNAVAILABLE", `Couldn't prepare the ${kind} on ${chain.name} right now.`, {
      explain: "The wallet must hold the amount plus fees and have sent a transaction before.",
      details: { retryAfterSec: 60 },
    });
  });

/** A base58 tx hash of `size` bytes. The length alone lets through text of another size, which a node refuses as an error. */
export const base58Hash = (size: 32 | 64) => {
  const pattern = new RegExp(`^[${BASE58}]{${size === 64 ? "86,88" : "32,44"}}$`);
  return (text: string) => (pattern.test(text) && base58Bytes(text).length === size ? text : undefined);
};

export interface NonEvmFamily {
  family: NonEvmSourceType;
  txHash: SourceAdapter["txHash"];
  /** Its messages carry a payload's keccak only. */
  commitsHash?: boolean;
  /**
   * Where the SDK reads a build's target from the chain, so an RPC could move it: whether it's the one it must be. A
   * deposit (a swap's or a bridge's) calls the asset manager; a message to the hub wallet, the connection.
   */
  callsPinned?(what: "deposit" | "message", raw: unknown, expected?: unknown): boolean;
  /** The SDK's raw tx made ready for a wallet. */
  finish?(raw: unknown): unknown;
  /** The refusal of an amount its allowance doesn't cover, where the family has one of its own. */
  notApproved?(symbol: string): ActionError;
  probe?: SourceAdapter["probe"];
  readSent?: SourceAdapter["readSent"];
  checkSender?: SourceAdapter["checkSender"];
}

/** A non-EVM family's adapter, from what is its own. */
export function nonEvmAdapter(family: NonEvmFamily): SourceAdapter {
  // The SDK's raw tx made ready for a wallet; one it can't finish is this server's error, as a retry builds the same.
  const finish = family.finish ?? ((raw: unknown) => raw);
  return {
    family: family.family,
    txHash: family.txHash,
    commitsHash: family.commitsHash ?? false,
    ...(family.probe && { probe: family.probe }),
    ...(family.readSent && { readSent: family.readSent }),
    ...(family.checkSender && { checkSender: family.checkSender }),
    async prepareSwap(source, { kind, request, built, approved, symbol }) {
      const { chain } = source;
      if (!approved) {
        throw (
          family.notApproved?.(symbol) ??
          new ActionError(
            "SWAP_REJECTED",
            `The swap service says ${symbol} on ${chain.name} needs an approval this server can't build.`,
            { explain: `A ${kind} of ${symbol} from ${chain.name} isn't available here for now.` },
          )
        );
      }
      const raw = await builtDeposit(kind, chain, {
        srcChainKey: request.srcChainKey,
        srcAddress: request.srcAddress,
        token: request.inputToken,
        amount: request.inputAmount,
        to: built.intent.creator,
        payload: built.relayData.payload,
      });
      return { steps: [stepOf(family, source, kind, finish(raw), apiTarget(built.tx))] };
    },
    async cancelStep(source, intent) {
      const { chain } = source;
      const raw = await buildNonEvmCancel(chain.key, intent).catch(() => {
        throw new ActionError("CHAIN_UNAVAILABLE", `Couldn't prepare the cancel on ${chain.name} right now.`);
      });
      return stepOf(family, source, "cancel", finish(raw));
    },
    // Not checked against an API's own build: blockhash, sequence and fees make any two builds differ.
    async message(source, message) {
      const { chain } = source;
      const raw = await buildMessage({ srcChainKey: chain.key, ...message }).catch(() => {
        throw new ActionError("CHAIN_UNAVAILABLE", `Couldn't prepare the ${message.kind} on ${chain.name} right now.`);
      });
      return stepOf(family, source, message.kind, finish(raw));
    },
    depositStep: (source: Source, raw: unknown, expected?: unknown, kind: DepositKind = "bridge") =>
      stepOf(family, source, kind, finish(raw), expected),
  };
}

/** What an API's own build calls (its `to`), "" when it names nothing: never the "none to compare" of `undefined`. */
export const apiTarget = (tx: unknown): string => (isRecord(tx) && typeof tx.to === "string" ? tx.to : "");

/** The SDK's build as the step a wallet signs, refused if it calls another program than it must. */
function stepOf<K extends StepKind>(
  family: NonEvmFamily,
  source: Source,
  kind: K,
  raw: unknown,
  expected?: unknown,
): NonEvmStep & { kind: K } {
  const chainKey = source.chain.key;
  const what = (MESSAGE_KINDS as readonly StepKind[]).includes(kind) ? "message" : "deposit";
  if (family.callsPinned && !family.callsPinned(what, raw, expected)) {
    logger.error({ "chain.key": chainKey }, `The SDK built a ${kind} to another program than expected`);
    const code = kind === "bridge" ? "BRIDGE_MISMATCH" : "SWAP_MISMATCH";
    throw new ActionError(code, `The ${kind} built here calls another program than expected.`, {
      details: { chainKey },
    });
  }
  return toNonEvmStep(kind, family.family, chainKey, raw);
}

/**
 * The SDK's raw tx as JSON, its shape kept: bigints as decimal strings, bytes as base64. The signing hints name
 * its fields, which the contract tests check on live builds.
 */
export function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, jsonSafe(child)]));
  }
  return value;
}

export function toNonEvmStep<K extends StepKind>(
  kind: K,
  family: NonEvmSourceType,
  chainKey: string,
  raw: unknown,
): NonEvmStep & { kind: K } {
  if (!isRecord(raw)) {
    // The same build gives the same shape: a retry only alerts again.
    throw new ActionError("INTERNAL", "The SDK built a transaction this server doesn't recognize.", {
      retryable: false,
    });
  }
  return { kind, chainKey, chainType: family, tx: jsonSafe(raw) };
}
