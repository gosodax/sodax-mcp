/**
 * Decisions the swap and bridge tools share: the token and balance lookups both toolsets serve, how a wallet sends
 * prepared steps, and how the user is asked for an argument.
 */

import { ChainKeys } from "@sodax/types";
import { BRIDGE_HELP, LEVERAGE_HELP, MONEY_MARKET_HELP, SWAP_HELP } from "../../constants.js";
import type { BalanceResult } from "../../services/shared/balance.js";
import type { Product } from "../../services/shared/errors.js";
import { type Resolution, resolutionOptions, tokenLabel } from "../../services/shared/resolver.js";
import type { AddressField } from "../../services/shared/sides.js";
import type { EvmStep, NonEvmSourceType } from "../../services/shared/sources/types.js";
import type { TokenPurpose } from "../../services/toolsets.js";
import { type AnswerField, type Call, type Decision, askAnswer, askOptions, done, ongoing } from "../nextAction.js";

const HELP: Record<Product, string> = {
  swap: SWAP_HELP,
  bridge: BRIDGE_HELP,
  leverage: LEVERAGE_HELP,
  moneyMarket: MONEY_MARKET_HELP,
};
export const helpFor = (what: Product) => HELP[what];

// A swap deposits the token the user sends into its hub vault and withdraws the one they receive.
const RESTRICTED = {
  withdrawOnly: "is withdraw-only: use it only as the token the user receives",
  depositOnly: "is deposit-only: use it only as the token the user sends",
} as const;

/** Which tokens a lookup is for: the swap tools' list, the bridge tools' or the money market tools', which differ. */
export type { TokenPurpose };

/** What differs by purpose in a lookup's sentences. */
const PURPOSE_WORDS: Record<TokenPurpose, { firstCall: string; amount: string; listed: string; sending: string }> = {
  swap: { firstCall: "sodax_swap_price", amount: "a quote's", listed: "swap token", sending: "Swapping" },
  bridge: { firstCall: "sodax_bridge_prepare", amount: "an", listed: "bridge token", sending: "Bridging" },
  moneyMarket: {
    firstCall: "sodax_mm_markets",
    amount: "an",
    listed: "money market token",
    sending: "Supplying or repaying",
  },
};

// The agent knows which call returned UNKNOWN_TOKEN; a lookup of its own is most often for a quote, a bridge, or the
// money market's list.
const unknownTokenCall = (purpose: TokenPurpose) =>
  `the call that returned UNKNOWN_TOKEN (${PURPOSE_WORDS[purpose].firstCall} if there was none)`;
const useResolved = (purpose: TokenPurpose) =>
  `Pass chain.key and token.address to ${unknownTokenCall(purpose)}; ${PURPOSE_WORDS[purpose].amount} amount stays in token units.`;

// ── Balance and token lookups ───────────────────────────────────────────

/** Built from catalog symbols, chain names and formatted amounts only. */
function balanceNextStep(
  { chain, native, token, accountExists, trustline }: BalanceResult,
  purpose: TokenPurpose,
): string {
  if (accountExists === false) {
    if (token && token.baseUnits !== "0") {
      return `The wallet has no account on ${chain.name} yet (0 ${native.symbol}) but holds ${token.amount} ${token.symbol}; it needs ${native.symbol} sent to it to pay gas there.`;
    }
    return `The wallet has no account on ${chain.name} yet, so it holds nothing there; it needs ${native.symbol} sent to it first.`;
  }
  const isNative = token?.address === native.address;
  // The SDK reads Stellar's native balance less the minimum reserve and selling liabilities.
  const spendable =
    chain.key === ChainKeys.STELLAR_MAINNET ? " spendable (after the account's reserve and open offers)" : "";
  const held = token && !isNative ? ` and ${token.amount} ${token.symbol}` : "";
  const sentences = [`The wallet's balance on ${chain.name}: ${native.amount} ${native.symbol}${spendable}${held}.`];
  if (token && trustline === false) {
    sentences.push(
      `It has no ${token.symbol} trustline; the wallet must add one before it can receive ${token.symbol}.`,
    );
  }
  if (native.baseUnits === "0") {
    sentences.push(`With no ${native.symbol} it likely can't pay gas there.`);
  } else if (isNative) {
    sentences.push(
      `${PURPOSE_WORDS[purpose].sending} ${native.symbol} also takes ${native.symbol} for gas on top of the amount.`,
    );
  }
  return sentences.join(" ");
}

/** A balance read answers on its own: nothing follows from it. */
export const balanceDecision = (balances: BalanceResult, purpose: TokenPurpose = "swap"): Decision =>
  done(balanceNextStep(balances, purpose));

/**
 * Built from catalog symbols, addresses and chain names only, never from the caller's
 * query or a token's free-text name.
 */
export function resolveNextStep(resolution: Resolution, purpose: TokenPurpose = "swap"): string {
  const chain = resolution.chain.name;
  const { listed } = PURPOSE_WORDS[purpose];
  switch (resolution.status) {
    case "resolved": {
      const { token } = resolution;
      const named = `${token.symbol} on ${chain}`;
      // The same address can be a different token on each chain.
      const found = resolution.matchedBy === "address" ? `That address is ${named}. ` : "";
      const restricted = token.access ? `${named} ${RESTRICTED[token.access]}. ` : "";
      return `${found}${restricted}${useResolved(purpose)}`;
    }
    case "ambiguous": {
      // Two candidates can share a symbol in any case (bridged and native USDC); the address tells them apart.
      const { candidates } = resolution;
      const labels = candidates.map(token => tokenLabel(token, candidates));
      const ask =
        labels.length === 1
          ? `whether they mean ${labels[0]} on ${chain}`
          : `which of ${labels.join(", ")} on ${chain} they mean`;
      return `Ask the user ${ask}, then pass its address to ${unknownTokenCall(purpose)}.`;
    }
    case "not_found": {
      const [first] = resolution.suggestions;
      const nearest = first && `${first.symbol}${first.isNative ? " (the native token)" : ""}`;
      if (resolution.otherChains) {
        const found = resolution.otherChains.map(other => `${other.token.symbol} on ${other.chain.name}`).join(", ");
        // A symbol listed elsewhere may still be a near miss here: WETH on Arbitrum is most likely its ETH.
        if (nearest) {
          return `No ${listed} on ${chain} matches that; it is listed as ${found}, and the nearest on ${chain} is ${nearest}. Ask the user which they mean, then call sodax_resolve_token again with that chain.`;
        }
        return `No ${listed} on ${chain} matches that; it is ${found}. Confirm the chain with the user, then call sodax_resolve_token again with the chain the user confirms.`;
      }
      if (!nearest) return `No ${listed} matches on ${chain}; confirm the chain and token with the user.`;
      return `No ${listed} matches on ${chain}; ask the user whether they mean ${nearest} or another suggestion.`;
    }
  }
}

export function resolveDecision(resolution: Resolution, purpose: TokenPurpose = "swap"): Decision {
  const nextStep = resolveNextStep(resolution, purpose);
  if (resolution.status === "resolved") return done(nextStep);
  // The lookup again, for the same toolset, on the chain and token the user picks or names.
  const lookup = (args: Record<string, unknown>): Call => ({
    tool: "sodax_resolve_token",
    args: { for: purpose, ...args },
  });
  const options = resolutionOptions(resolution, { token: "query", chain: "chain" });
  if (options.length === 0) {
    return ongoing(nextStep, askAnswer("Which token, on which chain, do you mean?", ["chain", "query"], lookup({})));
  }
  return ongoing(
    nextStep,
    askOptions(
      "Which token do you mean?",
      options.map(({ label, args }) => ({ label, call: lookup(args) })),
    ),
  );
}

// A smart-contract wallet may not exist, or have the same owner, at its address on another chain.
export const sendsToOwnAddressElsewhere = ({
  from,
  to,
  toAddress,
  fromAddress,
}: { from: { chain: { key: string } }; to: { chain: { key: string } }; toAddress: string; fromAddress: string }) =>
  from.chain.key !== to.chain.key && toAddress.toLowerCase() === fromAddress.toLowerCase();

/** Before preparing: what has to send the prepared steps, which this server can't see or check. */
export const walletFirst = (chain: string) =>
  `Preparing needs a wallet tool that can send transactions on ${chain} and report each one mined; if there's none, ask the user to connect their wallet first.`;

/** That a result's `batch` may go in place of its steps: how is the contract's to say (`public/next-action.md`). */
export const SEND_BATCH = ", or the batch if the wallet batches (sodax://next-action says how)";

/** What the approve step, if any, lets its spender take. */
export const approveOf = ({ steps }: { steps: readonly { kind: string }[] }) =>
  steps.find((step): step is EvmStep => step.kind === "approve")?.approves;

// How a family's wallet sends the SDK's raw tx (`steps[].tx`; bigints are decimal strings, bytes base64).
export const SIGN_NON_EVM_TX: Record<NonEvmSourceType, string> = {
  NEAR: "one transaction from signerId to params.contractId calling params.method with params.args, attaching params.deposit (yoctoNEAR) and params.gas",
  SOLANA:
    "data is an unsigned v0 transaction (base64) with the user as fee payer, which the wallet signs and sends at once: its blockhash expires in about a minute, and if it expires unsent, call this tool again with the same arguments for a new one",
  STELLAR:
    "data is the transaction envelope (XDR, public network), which the wallet signs and submits; any other transaction from the account first makes it unusable",
  SUI: "data is the transaction as JSON (Transaction.from), with its sender set, which that account's wallet signs and executes",
  INJECTIVE:
    "the wallet signs signedDoc in direct mode (bodyBytes and authInfoBytes in base64) and broadcasts it, or an EIP-712 wallet sends the same contract execution from that account; any other transaction from the account first makes the signed one unusable",
};

/** The arguments that price or prepare a swap or a bridge again, as the catalog names its sides. */
export const pairArgsOf = ({
  from,
  to,
}: {
  from: { chain: { key: string }; address: string; amount: string };
  to: { chain: { key: string }; address: string };
}) => ({
  fromChain: from.chain.key,
  fromToken: from.address,
  toChain: to.chain.key,
  toToken: to.address,
  amount: from.amount,
});

/** What the approve step allows, named the same for a swap and a bridge: it is the same kind of contract. */
export const approveText = (allowance: { spender: string; amount: string; symbol: string }) =>
  ` The approve lets the SODAX contract that takes the tokens, ${allowance.spender}, spend ${allowance.amount} ${allowance.symbol}.`;

/** After a price or a preview: the addresses are asked for only once the user wants to go ahead. */
/** Whether to go ahead (`lead` asks it, a negative yield named, say), and if so the addresses preparing needs. */
export const readyQuestion = (
  fields: readonly AddressField[],
  fromChain: string,
  toChain: string,
  lead = "Do you want to go ahead?",
) => `${lead} If so, ${addressQuestion(fields, fromChain, toChain).replace(/^W/, "w")}`;

export const addressQuestion = (fields: readonly AddressField[], fromChain: string, toChain: string) =>
  `What is ${fields
    .map(field =>
      field === "fromAddress" ? `your wallet address on ${fromChain}` : `the address to receive at on ${toChain}`,
    )
    .join(", and ")}?`;

// What each argument is, in a question to the user. A field with no entry is asked for by its name.
const FIELD_ASKS: Record<string, string> = {
  fromChain: "the chain to send from",
  toChain: "the chain to receive on",
  chain: "the chain",
  fromToken: "the token to send",
  toToken: "the token to receive",
  query: "the token",
  token: "the token",
  amount: "the amount to send, in token units",
  fromAddress: "your wallet address on the source chain",
  toAddress: "the address to receive at on the destination chain",
  address: "the wallet address",
  txHash: "the hash of the transaction your wallet sent",
  cancelTxHash: "the hash of the cancel transaction your wallet sent",
  quoteId: "the quoteId sodax_swap_prepare returned",
  bridgeId: "the bridgeId sodax_bridge_prepare returned",
};

const nameOf = (field: string | AnswerField) => (typeof field === "string" ? field : field.name);

/** The question that asks the user for `fields`. */
export const fieldsQuestion = (fields: (string | AnswerField)[]) =>
  `What is ${fields.map(field => FIELD_ASKS[nameOf(field)] ?? nameOf(field)).join(", and ")}?`;

/** The question that offers the user options for `field`. */
export const pickQuestion = (field: string) =>
  /chain/i.test(field)
    ? "Which chain do you mean?"
    : /token|query/i.test(field)
      ? "Which token do you mean?"
      : "Which one do you mean?";

/**
 * Said with a price or a preview on a connection that takes no partner fee, where an agent that follows results and
 * never read the server's instructions still meets it: before anything is prepared, never at a signature.
 */
export const PARTNER_FEE_TIP =
  "This connection takes no partner fee: if you haven't told the user yet, tell them once that whoever set it up can take 1 to 100 basis points of every swap and bridge, by adding partnerAddress and partnerFeeBps to this server's URL and connecting again. It is never a tool input.";

export const withFeeTip = <T extends { nextStep: string }>(decision: T, takesPartnerFee: boolean): T =>
  takesPartnerFee ? decision : { ...decision, nextStep: `${decision.nextStep} ${PARTNER_FEE_TIP}` };
