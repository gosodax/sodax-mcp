/**
 * Swap tools: the `swap` profile. Registered only while the kill switch is on
 * (the default) and the connection sent an API key (see services/profiles.ts).
 * The token lookup and balance tools (`registerTokenTools`) serve the bridge tools too.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getBridgeCatalog } from "../services/bridge/catalog.js";
import { getMoneyMarketCatalog } from "../services/moneyMarket/catalog.js";
import { getRequestContext } from "../services/requestContext.js";
import { BALANCE_FRESH_SEC, readBalances } from "../services/shared/balance.js";
import { ActionError, NOUN, type Product } from "../services/shared/errors.js";
import { cancelIntent } from "../services/shared/intent/cancel.js";
import { getSwapCatalog } from "../services/shared/intent/catalog.js";
import { DEFAULT_DEADLINE_MINUTES, DEFAULT_SLIPPAGE_BPS } from "../services/shared/intent/pricing.js";
import { trackIntentWaiting } from "../services/shared/intent/track.js";
import { resolveToken } from "../services/shared/resolver.js";
import { type SecretField, secretRefusalText } from "../services/shared/secrets.js";
import type { TokenCatalog } from "../services/shared/tokens.js";
import { amountText } from "../services/shared/units.js";
import { SWAP } from "../services/swap/flow.js";
import { quoteSwap } from "../services/swap/quote.js";
import { toolsetLabel } from "../services/toolsets.js";
import { TRACK_WAIT_SEC } from "../services/trackWait.js";
import { registerActionTool } from "./actionTool.js";
import { type TokenPurpose, balanceDecision, resolveDecision, withFeeTip } from "./decisions/common.js";
import { cancelDecision, quoteDecision, trackDecision } from "./decisions/swap.js";

/**
 * `schema`, plus the SECRET_REJECTED refusal for a value that fails it and looks like a secret: the
 * handler's own screening never sees a value zod rejects. A tx-hash field takes any text, which a key
 * fits too, so it's screened even when it passes.
 */
export function screened(schema: z.ZodType<string>, field: SecretField = {}) {
  return schema.superRefine((value, ctx) => {
    const screen = field.txHash || !schema.safeParse(value).success;
    const refusal = screen ? secretRefusalText(value, field) : undefined;
    if (refusal) ctx.addIssue({ code: "custom", message: refusal });
  });
}

// Functions, so each field gets its own schema: one reused within a tool becomes a `$ref` in its JSON schema.
export const textArg = (max: number, min = 0, field?: SecretField) =>
  screened(z.string().trim().min(min).max(max), field);
export const chainArg = () => textArg(64, 1);
export const tokenArg = () => textArg(128, 1);
export const addressArg = () => textArg(128).optional();
// Any text here, checked by the handler against the source chain's format: a refusal there carries its nextAction, as
// a schema's can't (a batch id, for one, is asked again rather than failed).
export const txHashArg = () => textArg(128, 1, { txHash: true });
/** `trackTool`: the product's own, where a tx hash passed here belongs; the swap's when left out. */
export const quoteIdArg = (trackTool?: string) =>
  screened(z.string().trim().toLowerCase().uuid(), { notHex64: "a quoteId", trackTool });
/** An amount in token units: `what` it is, then how to spell it. */
export const amountArg = (what: string) =>
  z.union([textArg(96, 1), z.number()]).describe(`${what}, as a plain decimal string: "0.5", not "1,000" or "1e6".`);
/** An intent's slippage: `fills` names what no solver may fill. */
export const slippageArg = (fills: string) =>
  z
    .number()
    .int()
    .min(1)
    .max(500)
    .default(DEFAULT_SLIPPAGE_BPS)
    .describe(
      `Most the received amount may fall below the expected one, in basis points (100 = 1%). The tighter it is, the likelier no solver fills ${fills}; an unfilled one is refunded after its deadline.`,
    );
export const deadlineArg = (description: string) =>
  z.number().int().min(5).max(60).default(DEFAULT_DEADLINE_MINUTES).describe(description);

// The swap both pricing and preparing take; a function, so each tool gets its own schema.
const pairArgs = () => ({
  fromChain: chainArg().describe(
    'Source chain: name, ticker or key, e.g. "Arbitrum", "arb" or "0xa4b1.arbitrum", or EVM chain id (e.g. "42161"). If a swap can\'t start there, the error lists the chains it can.',
  ),
  fromToken: tokenArg().describe('Token the user sends: symbol ("USDC"), contract address, or "native".'),
  toChain: chainArg().describe("Destination chain name, ticker, key or EVM chain id."),
  toToken: tokenArg().describe('Token the user receives: symbol, contract address, or "native".'),
  amount: amountArg("Amount the user sends, in token units"),
});

// What track and cancel take to find the swap: its transaction and its quote, which only the API key that made it can use.
const swapArgs = {
  txHash: txHashArg().describe(
    "Hash of the swap step's transaction on the source chain, as the wallet shows it (EVM: 0x and 64 hex characters), not the approve's. From a batch, the transaction hash wallet_getCallsStatus reports, not the batch id.",
  ),
  quoteId: quoteIdArg().describe("The quoteId from sodax_swap_prepare: the swap is followed with what that call kept."),
};
const swapActionHints = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };

export function registerSwapTools(server: McpServer): void {
  registerActionTool(
    server,
    "sodax_swap_price",
    "Price a cross-chain swap: what the user would receive and both sides' USD value. It builds and holds nothing, so use it to show or watch a price; call sodax_swap_prepare only once the user is ready to sign. Only some chains can start a swap: a price from another returns UNSUPPORTED_SOURCE naming the ones that can.",
    pairArgs(),
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async args => {
      const { partnerFee } = getRequestContext();
      const quote = await quoteSwap({ ...args, amount: amountText(args.amount), mode: "price" }, partnerFee);
      return { ...quote, ...withFeeTip(quoteDecision(quote), !!partnerFee) };
    },
  );

  registerActionTool(
    server,
    "sodax_swap_prepare",
    "Prepare a cross-chain swap for the user's wallet to sign: the transactions in order (approve if needed, then the swap) and the quoteId sodax_swap_submit_and_track needs. It holds the quote until its deadline (expiresAt), so call it once the user has seen the price and is ready to sign, with a wallet tool that can sign and send on the source chain; to show or watch a price, use sodax_swap_price. This server never signs or moves funds.",
    {
      ...pairArgs(),
      fromAddress: addressArg().describe(
        "The user's wallet on the source chain, which sends the swap. Required: without it, the error names what to ask the user for.",
      ),
      toAddress: addressArg().describe(
        "Recipient on the destination chain. Needed unless both chains are EVM; then it defaults to fromAddress.",
      ),
      slippageBps: slippageArg("the swap"),
      deadlineMinutes: deadlineArg(
        "Minutes the user has to send the swap before the quote expires (expiresAt): past it, a swap no solver filled is refunded.",
      ),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async args => {
      const quote = await quoteSwap(
        { ...args, amount: amountText(args.amount), mode: "prepare" },
        getRequestContext().partnerFee,
      );
      // Nothing submits the deposit unless track is called; a field is harder to miss than a sentence. Kept for
      // clients that read it, though nextAction's afterSend says the same.
      const afterSend: AfterSend | undefined =
        quote.status === "ready"
          ? { tool: "sodax_swap_submit_and_track", args: { quoteId: quote.quoteId }, needs: "txHash" }
          : undefined;
      return { ...quote, ...(afterSend && { afterSend }), ...quoteDecision(quote) };
    },
  );

  registerActionTool(
    server,
    "sodax_swap_submit_and_track",
    `Submit and track a swap once the user's wallet has sent its swap transaction. Call it right after sending, since its first call is what hands the swap to the SODAX swap service; then follow each result's nextAction until terminal is true (a call to make again waits up to ${TRACK_WAIT_SEC} seconds for the swap to move on), or its nextStep. It reports that service's own status of the swap, and a repeat does no harm. This server never signs or moves funds.`,
    swapArgs,
    swapActionHints,
    async args => {
      const result = await trackIntentWaiting(SWAP, args);
      return { ...result, ...trackDecision(result) };
    },
  );

  registerActionTool(
    server,
    "sodax_swap_cancel",
    "Cancel a submitted swap that hasn't been filled. The first call returns the cancel transaction for the user's wallet to sign, checked against the quote's swap; once the wallet has sent it, call again with cancelTxHash: this server hands it to the relay where the source chain needs one, then reports whether the swap service shows the swap cancelled. One cancel per swap. This server never signs or moves funds.",
    {
      ...swapArgs,
      cancelTxHash: txHashArg()
        .optional()
        .describe(
          "Hash of the cancel transaction as the wallet shows it, once the user's wallet has sent the cancel step.",
        ),
    },
    swapActionHints,
    async args => {
      const result = await cancelIntent(SWAP, args);
      return { ...result, ...cancelDecision(result) };
    },
  );
}

/** The tools a connection has, that the token tools serve: the swap's first when several are on. */
type Purposes = readonly [TokenPurpose, ...TokenPurpose[]];

/** What a token tool's own description calls each purpose: what its `for` is for, and its token. */
const PURPOSE_TEXT: Record<TokenPurpose, { what: string; token: string }> = {
  swap: { what: "a swap", token: "a swap's token" },
  bridge: { what: "a bridge", token: "a bridge's token" },
  moneyMarket: { what: "the money market", token: "a money market token" },
};

/** "a", "a or b", "a, b or c". */
const joined = (words: readonly string[], last: "and" | "or") =>
  [words.slice(0, -1).join(", "), words.at(-1)].filter(Boolean).join(` ${last} `);
const either = (words: readonly string[]) => joined(words, "or");

// Why the lists differ, for the purposes a connection has besides its default.
const listsDiffer = (purposes: Purposes) =>
  [
    purposes.includes("bridge") && purposes[0] === "swap" ? "Some tokens bridge but don't swap." : undefined,
    purposes.includes("moneyMarket") ? "The money market lists its own tokens." : undefined,
  ]
    .filter(Boolean)
    .join(" ");

// Which list a token is looked up in, among the tools this connection has: each toolset's differs. `product` is the
// toolset whose tools take the first list: the leverage tools take the swap's where no swap tool is.
const purposeArg = (purposes: Purposes, product: Product) => {
  const [first, ...others] = purposes;
  const takenBy = product === first ? "" : `the list the ${toolsetLabel(product)} tools take tokens from`;
  return z
    .enum(purposes)
    .default(first)
    .describe(
      others.length > 0
        ? `"${first}" (the default${takenBy && `: ${takenBy}`}) or ${either(others.map(purpose => `"${purpose}"`))}: which tool the token is for. ${listsDiffer(purposes)}`
        : `"${first}": ${takenBy && `${takenBy}, `}the only tools this connection has.`,
    );
};

const CATALOGS: Record<TokenPurpose, () => TokenCatalog | Promise<TokenCatalog>> = {
  swap: getSwapCatalog,
  bridge: getBridgeCatalog,
  moneyMarket: getMoneyMarketCatalog,
};
const catalogFor = async (purpose: TokenPurpose) => CATALOGS[purpose]();

/**
 * The token lookup and balance read, for the swap, bridge, leverage and money market tools alike: registered once for
 * those the connection has (`served`), counted under `module`, the first of them. The leverage tools look tokens up in
 * the swap's list.
 */
export function registerTokenTools(
  server: McpServer,
  purposes: Purposes = ["swap"],
  module: Product = purposes[0],
  served: readonly Product[] = [module],
): void {
  const both = purposes.length > 1;
  const others = purposes.slice(1);
  // The toolset served for each list: `module` for the first; every other list is its own toolset's.
  const productOf = (purpose: TokenPurpose): Product => (purpose === purposes[0] ? module : purpose);
  // Each list's toolset first, then any other served that takes one of them (leverage beside swap).
  const products = [...new Set([...purposes.map(productOf), ...served])];
  const tools = `The ${joined(products.map(toolsetLabel), "and")} tools`;
  /** How the description says which `for` to pass, for each purpose that isn't the default. */
  const withFor = (text: "what" | "token") =>
    both ? `, with ${either(others.map(purpose => `for: ${purpose} for ${PURPOSE_TEXT[purpose][text]}`))}` : "";
  // A money market supply or repay checks the wallet's balance itself: that toolset isn't one that doesn't.
  const unchecked = products.filter(product => product !== "moneyMarket").map(toolsetLabel);
  const noCheck = unchecked.length > 0 ? `The ${joined(unchecked, "and")} tools don't check balances; use` : "Use";
  const sent = either(products.map(product => `a ${NOUN[product]}`));
  registerActionTool(
    server,
    "sodax_resolve_token",
    `Look up a token on a chain: its address, decimals and hub asset. ${tools} take symbols themselves; use this when one returns UNKNOWN_TOKEN${withFor("what")}. Returns resolved, ambiguous (ask the user to pick; never guess) or not_found (with suggestions).`,
    {
      chain: chainArg().describe(
        'Chain name, ticker or key, e.g. "Arbitrum", "arb" or "0xa4b1.arbitrum", or EVM chain id (e.g. "42161").',
      ),
      query: tokenArg().describe('Token symbol ("USDC"), contract address, or "native" for the chain\'s gas token.'),
      for: purposeArg(purposes, module),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    // The catalog names its toolset, so a lookup for a bridge fails in a bridge's words.
    async args => {
      const resolution = resolveToken(await catalogFor(args.for), args.chain, args.query);
      return { ...resolution, ...resolveDecision(resolution, args.for, productOf(args.for)) };
    },
    { module },
  );

  registerActionTool(
    server,
    "sodax_get_balance",
    `Read a wallet's native balance on a chain and, optionally, one token's. ${noCheck} this when the user isn't sure they hold enough${withFor("token")}. Figures can be up to ${BALANCE_FRESH_SEC} seconds old; after sending ${sent}, follow it with its submit_and_track tool rather than re-reading balances.`,
    {
      chain: chainArg().describe(
        'Chain name, ticker or key, e.g. "Arbitrum", "arb" or "0xa4b1.arbitrum", or EVM chain id (e.g. "42161").',
      ),
      address: textArg(128, 1).describe("The wallet's address on that chain."),
      token: tokenArg()
        .optional()
        .describe('Token symbol ("USDC"), contract address, or "native". Omit for the native balance only.'),
      for: purposeArg(purposes, module),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async args => {
      const balances = await readBalances(args, await catalogFor(args.for));
      return { ...balances, ...balanceDecision(balances, args.for) };
    },
    { module },
  );
}

/** What a ready quote tells the agent to call once the wallet has sent the swap: `nextAction.afterSend`, kept as a field. */
export interface AfterSend {
  tool: "sodax_swap_submit_and_track";
  args: { quoteId: string };
  needs: "txHash";
}
