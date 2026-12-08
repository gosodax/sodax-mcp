/** Sui as a swap source. */

import { spokeChainConfig } from "@sodax/types";
import { z } from "zod";
import { isRecord } from "../../../constants.js";
import { logger } from "../../logger.js";
import { ActionError } from "../errors.js";
import { base58Hash, nonEvmAdapter } from "./nonEvm.js";

// An address in full, with 64 hex digits: a config may drop leading zeros.
const fullAddress = (address: string) => `0x${address.replace(/^0x/, "").toLowerCase().padStart(64, "0")}`;

/** A Move type or call target (`<package>::...`) with its package in full. */
const target = (text: string) => {
  const [pkg, ...rest] = text.split("::");
  return `${fullAddress(pkg)}::${rest.join("::")}`;
};

/** A member of a config string's module (`<package>::<module>::<state object>`), as `target` spells it. */
const memberOf = (config: string, member: string) => {
  const [pkg, module] = config.split("::");
  return target(`${pkg}::${module}::${member}`);
};

export const SUI = nonEvmAdapter({
  family: "SUI",
  txHash: { format: "a base58 digest", spell: base58Hash(32) },
  // What the wallet signs is checked, not the SDK's `to`. The SDK reads the upgraded asset manager package from the
  // chain: a deposit must call the one an API's own build names (`expected`), or with none to compare (a money market
  // deposit) the SDK's; a message to the hub, the packaged connection.
  // The state objects it's given must be the packaged ones too, as Solana's accounts must.
  callsPinned(what, raw, expected) {
    const call = moveCallOf(raw);
    if (!call) return false;
    const { assetManager, connection } = spokeChainConfig.sui.addresses;
    const given = (config: string) => call.objects.includes(fullAddress(config.split("::")[2] ?? ""));
    if (what === "message") return call.target === memberOf(connection, "send_message_ua") && given(connection);
    const named = typeof expected === "string" ? target(expected) : call.target;
    return (
      /::asset_manager::transfer$/.test(named) && call.target === named && given(assetManager) && given(connection)
    );
  },
  finish: withSender,
});

// The SDK serializes a tx unbuilt (`Transaction.serialize`, the v1 JSON): its inputs, objects by id, and its commands,
// MoveCalls naming a target.
const suiPtb = z.object({
  version: z.literal(1),
  inputs: z.array(z.object({ type: z.string().optional(), value: z.unknown() })),
  transactions: z.array(z.object({ kind: z.string(), target: z.string().optional() })),
});
// Only coin handling besides the one call: what a deposit splits off or merges, and nothing that moves anything else.
const COIN_COMMANDS = ["SplitCoins", "MergeCoins"];

/** The one Move call in an SDK build and the objects the tx is given, or `undefined` for a build of any other shape. */
function moveCallOf(raw: unknown): { target: string; objects: string[] } | undefined {
  const ptb = suiPtb.safeParse(isRecord(raw) && typeof raw.data === "string" ? jsonRecord(raw.data) : undefined);
  if (!ptb.success) return undefined;
  const calls = ptb.data.transactions.filter(command => !COIN_COMMANDS.includes(command.kind));
  if (calls.length !== 1 || calls[0].kind !== "MoveCall" || calls[0].target === undefined) return undefined;
  const objects = ptb.data.inputs.flatMap(input =>
    input.type === "object" && typeof input.value === "string" ? [fullAddress(input.value)] : [],
  );
  return { target: target(calls[0].target), objects };
}

// The SDK leaves a Sui tx's sender unset, so a wallet would sign as whichever account is active: native SUI split
// from that account's gas would pay for the quoted sender's swap. A build it can't set one on isn't handed out, nor
// one in another format than the v1 JSON `callsPinned` reads (an SDK on a newer serializer), which is this server's
// to update, not a build calling another program.
function withSender(raw: unknown): unknown {
  const parsed = isRecord(raw) && typeof raw.from === "string" && typeof raw.data === "string" && jsonRecord(raw.data);
  if (!parsed || !suiPtb.safeParse(parsed).success) {
    logger.error("The SDK built a Sui transaction in a shape this server doesn't read");
    throw new ActionError("INTERNAL", "The SDK built a transaction this server doesn't recognize.", {
      retryable: false,
    });
  }
  return { ...raw, data: JSON.stringify({ ...parsed, sender: raw.from }) };
}

function jsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
