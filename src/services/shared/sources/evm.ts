/**
 * EVM sources: a spoke, whose `connection` carries a deposit or a message (a cancel, a vault withdraw) to the hub, and
 * the hub, whose intents contract creates and cancels the intent itself. Their swap txs come from the Swaps API and are checked byte for byte
 * against the SDK's rebuild.
 */

import { createHash } from "node:crypto";
import { EVM_TX_HASH_PATTERN, isRecord, sameHex as same } from "../../../constants.js";
import { logger } from "../../logger.js";
import {
  type SwapTx,
  approveCalldata,
  blockNumber,
  buildMessage,
  cancelPayload,
  hubCancelTx,
  rebuildSwapTx,
  routesCalls,
} from "../../sodax.js";
import { ActionError } from "../errors.js";
import { type EvmTx, asEvmTx, parseEvmTx } from "../evmTx.js";
import type { Approval, Intent } from "../intent/types.js";
import { HUB_RELAY_ID, decodeSendMessage } from "../sourceTx.js";
import { formatUnits } from "../units.js";
import type {
  Batch,
  BuildCancel,
  CancelStep,
  EvmStep,
  HubMessage,
  MessageKind,
  MessageStep,
  SentToken,
  Source,
  SourceAdapter,
  Step,
  StepKind,
  StepTx,
  SwapToBuild,
} from "./types.js";

const evm: Omit<SourceAdapter, "cancelStep"> = {
  family: "EVM",
  txHash: {
    format: "0x and 64 hex characters",
    spell: text => (EVM_TX_HASH_PATTERN.test(text) ? text.toLowerCase() : undefined),
  },
  commitsHash: false,
  probe: blockNumber,
  prepareSwap: prepareEvmSwap,
  message: messageStep,
};

/** An EVM spoke: its cancel is the user's `connection` message to their hub wallet. */
export const EVM_SPOKE: SourceAdapter = { ...evm, cancelStep: spokeCancelStep };

/** The hub: its swap tx creates the intent itself, and a cancel there cancels it. */
export const HUB: SourceAdapter = {
  ...evm,
  async cancelStep(source, intent) {
    const hubTx = await hubCancelTx(intent);
    // Built and checked without a read: the same intent fails the same way, so a retry only alerts again.
    if (!hubTx)
      throw new ActionError("INTERNAL", "Couldn't work out the cancel this swap needs.", { retryable: false });
    return stepOf("cancel", source, hubTx);
  },
};

/**
 * The EVM steps: the Swaps API's swap tx (and any approval) checked byte for byte against the SDK's rebuild, as
 * `findEvmTxMismatch` says, then the approve and swap as one batch.
 */
async function prepareEvmSwap(
  source: Source,
  { kind, request, built, approved, symbol, decimals, buildApprove }: SwapToBuild,
): Promise<{ steps: Step[]; batch?: Batch }> {
  const tx = parseEvmTx(built.tx);
  const approvals = approved ? [] : approveTxs(await buildApprove(), request.inputAmount);
  const expected = await rebuildSwapTx({
    srcChainKey: request.srcChainKey,
    srcAddress: request.srcAddress,
    token: request.inputToken,
    amount: request.inputAmount,
    intent: built.intent,
  });
  const mismatch = findEvmTxMismatch(request, source.swapContract, expected, tx, approvals);
  if (mismatch) throw swapMismatch(request, mismatch, tx);
  // Each approve's calldata was just matched byte for byte to `approve(swapContract, amount)`: what the wallet signs.
  return withApproves(source, approvals, {
    kind,
    tx,
    from: request.srcAddress,
    token: { symbol, decimals, spender: source.swapContract },
  });
}

/** An approve tx and the amount it must set. */
export interface ApproveTx {
  kind: "reset_approve" | "approve";
  tx: EvmTx;
  amount: bigint;
}

/** The approves as steps, each saying what it lets `spender` take of the token. */
export const approveSteps = (
  approvals: ApproveTx[],
  chainId: number,
  { symbol, decimals, spender }: { symbol: string; decimals: number; spender: string },
): EvmStep[] =>
  approvals.map(({ kind, tx, amount }) => ({
    kind,
    chainId,
    tx: toStepTx(tx, chainId),
    approves: { token: tx.to, symbol, spender, amount: formatUnits(amount, decimals) },
  }));

/** An approval's txs in the order they're sent: any reset, to zero, then the approve of the input amount. */
export function approveTxs(approval: Approval, inputAmount: bigint): ApproveTx[] {
  const approve: ApproveTx = { kind: "approve", tx: approval.tx, amount: inputAmount };
  return approval.resetTx ? [{ kind: "reset_approve", tx: approval.resetTx, amount: 0n }, approve] : [approve];
}

/** Exactly `approve(spender, amount)` on the token, from the sender, carrying no value. */
export function approvesExactly(
  { tx, amount }: ApproveTx,
  approval: { from: string; token: string; spender: string },
): boolean {
  return (
    same(tx.from, approval.from) &&
    same(tx.to, approval.token) &&
    BigInt(tx.value) === 0n &&
    same(tx.data, approveCalldata(approval.token, approval.spender, amount))
  );
}

/**
 * Who an EVM deposit's approve names, as the SDK's `resolveEvmApprovalSpender`: from a spoke the contract the deposit
 * calls, from Sonic the user's hub wallet, which pulls the token itself.
 */
export const approveSpender = (source: Source, depositTo: string, hubWallet: string): string =>
  source.kind === "hub" ? hubWallet : depositTo;

export const chainIdOf = (source: Source) => {
  if (source.chainId === undefined) throw new Error("an EVM source without its chain id");
  return source.chainId;
};

/** Possibly a compromised or broken upstream: enough to investigate, no user addresses. */
export function swapMismatch(
  request: { srcChainKey: string; dstChainKey?: string },
  mismatch: string,
  builtTx: unknown,
): ActionError {
  const { srcChainKey, dstChainKey } = request;
  const tx = asEvmTx(builtTx);
  const dataSha256 = tx && createHash("sha256").update(tx.data.toLowerCase()).digest("hex");
  logger.error(
    {
      mismatch,
      "chain.key": srcChainKey,
      "dst_chain.key": dstChainKey,
      ...(tx && { "tx.to": tx.to, "tx.data_sha256": dataSha256 }),
    },
    "The Swaps API built a swap that doesn't match the quote",
  );
  return new ActionError("SWAP_MISMATCH", "The swap service built a different swap than the one quoted.", {
    details: { chainKey: srcChainKey },
  });
}

/**
 * The EVM swap tx must be, byte for byte, the one the SDK builds for the checked intent, and each approve
 * `approve(the pinned swap contract, its amount)` on the source token. Names the first check that fails.
 */
function findEvmTxMismatch(
  request: SentToken,
  /** The contract the swap calls: the spoke's asset manager, or the hub's intents contract. */
  swapContract: string,
  /** The SDK's rebuild of the swap tx, if it could. */
  expected: SwapTx | undefined,
  tx: EvmTx,
  approvals: ApproveTx[],
): string | undefined {
  const approval = { from: request.srcAddress, token: request.inputToken, spender: swapContract };
  const checks: [string, boolean][] = [
    ["tx.from", same(tx.from, request.srcAddress)],
    ["rebuild", expected !== undefined],
    ["tx.to", same(tx.to, expected?.to ?? "")],
    ["tx.value", BigInt(tx.value) === expected?.value],
    ["tx.data", same(tx.data, expected?.data ?? "")],
    ["approval", approvals.every(step => approvesExactly(step, approval))],
  ];
  return checks.find(([, ok]) => !ok)?.[0];
}

/**
 * Hex quantities, as `eth_sendTransaction` takes them. The chain id is in the tx: several chains share the
 * contracts a step calls, so a wallet on another network must refuse it rather than send it there.
 */
export function toStepTx(tx: EvmTx, chainId: number): StepTx {
  return { ...tx, value: `0x${BigInt(tx.value).toString(16)}`, chainId: `0x${chainId.toString(16)}` };
}

/**
 * The approve and the step it's for as one atomic EIP-5792 batch, for a wallet that batches. A reset stays out: it must
 * land first.
 */
/**
 * An EVM action's steps: its approves (`approveSteps`), then `tx`, and with any approve the batch that sends them
 * together, where the product takes one (`batchable`).
 */
export function withApproves(
  source: Source,
  approvals: ApproveTx[],
  {
    kind,
    tx,
    from,
    token,
    batchable = true,
  }: {
    kind: Exclude<StepKind, MessageKind>;
    tx: EvmTx;
    from: string;
    token: { symbol: string; decimals: number; spender: string };
    batchable?: boolean;
  },
): { steps: EvmStep[]; batch?: Batch } {
  const chainId = chainIdOf(source);
  const steps = [...approveSteps(approvals, chainId, token), { kind, chainId, tx: toStepTx(tx, chainId) }];
  return approvals.length > 0 && batchable ? { steps, batch: approveBatch(chainId, from, kind) } : { steps };
}

export function approveBatch(chainId: number, from: string, step: Exclude<StepKind, MessageKind>): Batch {
  return {
    replaces: ["approve", step],
    method: "wallet_sendCalls",
    params: [{ version: "2.0.0", chainId: `0x${chainId.toString(16)}`, from, atomicRequired: true }],
  };
}

const stepOf = <K extends MessageKind>(kind: K, source: Source, tx: EvmTx): MessageStep<K> => {
  const chainId = chainIdOf(source);
  return { kind, chainId, tx: toStepTx(tx, chainId) };
};

/**
 * Exactly `sendMessage(hub, hubWallet, payload)` on the spoke's pinned `connection`, from the sender, no value: the
 * hub wallet runs that payload, so nothing else may pass.
 */
function messagesHubWallet(tx: EvmTx, connection: string, { sender, hubWallet, payload }: Omit<HubMessage, "kind">) {
  const message = decodeSendMessage(tx.data);
  return (
    message !== undefined &&
    same(tx.from, sender) &&
    same(tx.to, connection) &&
    BigInt(tx.value) === 0n &&
    message.dstChainId === HUB_RELAY_ID &&
    same(message.dstAddress, hubWallet) &&
    same(message.payload, payload)
  );
}

/** The SDK's raw EVM tx, its value a bigint, as the steps carry it; any other shape is `undefined`. */
const fromSdkTx = (raw: unknown): EvmTx | undefined =>
  isRecord(raw) && typeof raw.value === "bigint" ? asEvmTx({ ...raw, value: raw.value.toString() }) : undefined;

/**
 * A message to the sender's hub wallet, as the SDK builds it, checked before anyone signs it: on a spoke the
 * `connection` message `messagesHubWallet` names; on the hub, the sender's wallet router running the payload's calls.
 * The SDK builds it without a read, so a build that fails or differs fails again the same way.
 */
async function messageStep<K extends MessageKind>(
  source: Source,
  message: HubMessage<K>,
  expected?: unknown,
): Promise<MessageStep<K>> {
  const { kind, sender, payload } = message;
  const tx = fromSdkTx(await buildMessage({ srcChainKey: source.chain.key, ...message }).catch(() => undefined));
  const ok =
    tx !== undefined &&
    (source.kind === "hub" ? routesCalls(tx, sender, payload) : messagesHubWallet(tx, source.connection, message));
  if (!tx || !ok) {
    logger.error({ "chain.key": source.chain.key, kind }, "The SDK built a message to the hub wallet other than asked");
    throw new ActionError("INTERNAL", `Couldn't build the ${kind} here.`, { retryable: false });
  }
  // An API that built the same message built this one, byte for byte.
  if (expected !== undefined && !sameTx(asEvmTx(expected), tx)) {
    throw swapMismatch({ srcChainKey: source.chain.key }, "tx", expected);
  }
  return stepOf(kind, source, tx);
}

const sameTx = (a: EvmTx | undefined, b: EvmTx) =>
  a !== undefined &&
  same(a.from, b.from) &&
  same(a.to, b.to) &&
  BigInt(a.value) === BigInt(b.value) &&
  same(a.data, b.data);

/**
 * An EVM spoke's cancel, built by the backend and checked before anyone signs it: from the intent's source address,
 * to the chain's `connection`, no value, sending the user's hub wallet exactly the SDK's `cancelIntent(intent)` call.
 * That payload is what the wallet runs, so nothing else may pass.
 */
async function spokeCancelStep(source: Source, intent: Intent, buildCancel: BuildCancel): Promise<CancelStep> {
  if (source.kind !== "spoke") throw new Error("not a spoke");
  const tx = await buildCancel(source.chain.key, intent);
  const payload = cancelPayload(intent);
  if (
    !payload ||
    !messagesHubWallet(tx, source.connection, { sender: intent.srcAddress, hubWallet: intent.creator, payload })
  ) {
    logger.error(
      { "chain.key": source.chain.key, "tx.to": tx.to },
      "The Swaps API built a cancel that doesn't match the intent",
    );
    throw new ActionError("SWAP_MISMATCH", "The swap service built a different cancel than expected.", {
      details: { chainKey: source.chain.key },
    });
  }
  return stepOf("cancel", source, tx);
}
