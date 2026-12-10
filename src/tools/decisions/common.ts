/**
 * Decisions the swap and bridge tools share: the token and balance lookups both toolsets serve, how a wallet sends
 * prepared steps, and how the user is asked for an argument.
 */

import { ChainKeys } from "@sodax/types";
import { BRIDGE_HELP, LEVERAGE_HELP, MONEY_MARKET_HELP, SWAP_HELP } from "../../constants.js";
import type { BalanceResult } from "../../services/shared/balance.js";
import { ID_FIELD, type Product, TRACK_TOOL } from "../../services/shared/errors.js";
import { type Resolution, resolutionOptions, tokenLabel } from "../../services/shared/resolver.js";
import type { AddressField } from "../../services/shared/sides.js";
import type { Allowance, EvmStep, NonEvmSourceType, Step } from "../../services/shared/sources/types.js";
import type { TokenPurpose } from "../../services/toolsets.js";
import {
  type AnswerField,
  type Call,
  type ConfirmSummary,
  type Decision,
  askAnswer,
  askOptions,
  done,
  ongoing,
} from "../nextAction.js";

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
const PURPOSE_WORDS: Record<TokenPurpose, { listed: string; sending: string }> = {
  swap: { listed: "swap token", sending: "Swapping" },
  bridge: { listed: "bridge token", sending: "Bridging" },
  moneyMarket: { listed: "money market token", sending: "Supplying or repaying" },
};

// What a resolved token is most often for, by the toolset the lookup serves, and how that call's amount is named.
const TOKEN_USE: Record<Product, { call: string; amount: string }> = {
  swap: { call: "sodax_swap_price", amount: "a quote's" },
  bridge: { call: "sodax_bridge_prepare", amount: "an" },
  leverage: { call: "sodax_leverage_quote", amount: "a quote's" },
  moneyMarket: { call: "sodax_mm_markets", amount: "an" },
};

// The agent knows which call returned UNKNOWN_TOKEN; a lookup of its own is most often for a quote, a bridge, or the
// money market's list.
const unknownTokenCall = (product: Product) =>
  `the call that returned UNKNOWN_TOKEN (${TOKEN_USE[product].call} if there was none)`;
const useResolved = (product: Product) =>
  `Pass chain.key and token.address to ${unknownTokenCall(product)}; ${TOKEN_USE[product].amount} amount stays in token units.`;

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
export function resolveNextStep(
  resolution: Resolution,
  purpose: TokenPurpose = "swap",
  product: Product = purpose,
): string {
  const chain = resolution.chain.name;
  const { listed } = PURPOSE_WORDS[purpose];
  switch (resolution.status) {
    case "resolved": {
      const { token } = resolution;
      const named = `${token.symbol} on ${chain}`;
      // The same address can be a different token on each chain.
      const found = resolution.matchedBy === "address" ? `That address is ${named}. ` : "";
      const restricted = token.access ? `${named} ${RESTRICTED[token.access]}. ` : "";
      return `${found}${restricted}${useResolved(product)}`;
    }
    case "ambiguous": {
      // Two candidates can share a symbol in any case (bridged and native USDC); the address tells them apart.
      const { candidates } = resolution;
      const labels = candidates.map(token => tokenLabel(token, candidates));
      const ask =
        labels.length === 1
          ? `whether they mean ${labels[0]} on ${chain}`
          : `which of ${labels.join(", ")} on ${chain} they mean`;
      return `Ask the user ${ask}, then pass its address to ${unknownTokenCall(product)}.`;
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

/** `product` is the toolset whose tools the connection serves for `purpose`'s list: the purpose's own by default. */
export function resolveDecision(
  resolution: Resolution,
  purpose: TokenPurpose = "swap",
  product: Product = purpose,
): Decision {
  const nextStep = resolveNextStep(resolution, purpose, product);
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

/** The user's hub wallet, as a sentence to the user names it. */
export const HUB_ACCOUNT = "their SODAX account on Sonic (the hub wallet SODAX keeps for that address and chain)";

/** That a result's `batch` may go in place of its steps: how is the contract's to say (`public/next-action.md`). */
export const SEND_BATCH = ", or the batch if the wallet batches (sodax://next-action says how)";

/** What the approve step, if any, lets its spender take. */
export const approveOf = ({ steps }: { steps: readonly { kind: string }[] }) =>
  steps.find((step): step is EvmStep => step.kind === "approve")?.approves;

/** A leg of a ready action as its confirm summary names it. */
export const legOf = ({ amount, symbol, chain }: { amount: string; symbol: string; chain: { key: string } }) => ({
  amount,
  symbol,
  chain: chain.key,
});

/** The confirm summary's approve, if the steps have one. */
export const approveField = (allowance: Allowance | undefined) =>
  allowance ? { approve: { spender: allowance.spender, amount: allowance.amount, symbol: allowance.symbol } } : {};

/**
 * A ready action's wallet send from `chain`: the summary the user confirms, its steps (or batch), and the track call
 * with `product`'s id to make once the last one is broadcast.
 */
export const walletSend = (
  nextStep: string,
  { chain, batch, expiresAt }: { chain: string; batch?: unknown; expiresAt: string },
  confirm: ConfirmSummary,
  product: Product,
  id: string,
): Decision =>
  ongoing(nextStep, {
    type: "wallet_send",
    chain,
    stepsAt: "steps",
    ...(batch ? { batchAt: "batch" as const } : {}),
    confirm,
    expiresAt,
    afterSend: { tool: TRACK_TOOL[product], args: { [ID_FIELD[product]]: id }, needs: "txHash" },
  });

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

/**
 * How the user's wallet on `chain` sends a ready action's steps: a lone one by its name (`one`), several in order, each
 * mined before the next. `when` says by when ("before it expires").
 */
export function sendStepsText(
  chain: { name: string },
  steps: readonly Step[],
  { one, batch = false, when = "" }: { one: string; batch?: boolean; when?: string },
): string {
  const [first] = steps;
  const several = steps.length > 1;
  const what = several ? `the steps in order${when}, each mined before the next` : `the ${one} step${when}`;
  return "chainType" in first
    ? `Once they confirm, have their ${chain.name} wallet send ${what}${several ? ". Each is" : ":"} ${SIGN_NON_EVM_TX[first.chainType]}.`
    : `Once they confirm, have their wallet on ${chain.name} (chain id ${first.chainId}) send ${what}${batch ? SEND_BATCH : ""}.`;
}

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

/**
 * After a price or a preview: whether to go ahead (`lead` asks it, a negative yield named, say), and if so the
 * addresses preparing needs, asked for only then.
 */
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
  unit: "whether that amount is in shares or in the vault's asset",
  fromAddress: "your wallet address on the source chain",
  toAddress: "the address to receive at on the destination chain",
  address: "the wallet address",
  txHash: "the hash of the transaction your wallet sent",
  cancelTxHash: "the hash of the cancel transaction your wallet sent",
  quoteId: "the quoteId its prepare call returned",
  bridgeId: "the bridgeId sodax_bridge_prepare returned",
};

const nameOf = (field: string | AnswerField) => (typeof field === "string" ? field : field.name);

/** A vault withdraw's units, as its question names them. */
const WITHDRAW_UNITS: Record<string, string> = { shares: "shares", asset: "the vault's asset", usd: "USD" };

/**
 * What `field` is called in the question asked for `call`. A vault withdraw's amount is counted in its unit (shares
 * unless one is named), or in none when the unit is asked for too.
 */
function fieldAsk(field: string, asked: string[], call?: Call): string {
  const args = call?.args ?? {};
  // A money market action's amount is what it supplies, withdraws, borrows or repays: not always one the user sends.
  const mm = field === "amount" && /^sodax_mm_(supply|withdraw|borrow|repay)_prepare$/.exec(call?.tool ?? "");
  if (mm) return `the amount to ${mm[1]}, in token units`;
  const withdraw = call?.tool === "sodax_leverage_withdraw_prepare" || args.action === "withdraw";
  if (field !== "amount" || !withdraw) return FIELD_ASKS[field] ?? field;
  if (asked.includes("unit")) return "the amount to withdraw";
  return `the amount to withdraw, in ${WITHDRAW_UNITS[String(args.unit ?? "shares")] ?? "shares"}`;
}

/** The question that asks the user for `fields`, to answer into `call`. */
export const fieldsQuestion = (fields: (string | AnswerField)[], call?: Call) => {
  const asked = fields.map(nameOf);
  return `What is ${asked.map(field => fieldAsk(field, asked, call)).join(", and ")}?`;
};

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
  "This connection takes no partner fee: if you haven't told the user yet, tell them once that whoever set it up can take 1 to 100 basis points of every swap, bridge, vault deposit and money market borrow, by adding partnerAddress and partnerFeeBps to this server's URL and connecting again. It is never a tool input.";

export const withFeeTip = <T extends { nextStep: string }>(decision: T, takesPartnerFee: boolean): T =>
  takesPartnerFee ? decision : { ...decision, nextStep: `${decision.nextStep} ${PARTNER_FEE_TIP}` };
