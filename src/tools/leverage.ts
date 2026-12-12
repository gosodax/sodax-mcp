/**
 * Leverage tools: the `leverage` profile, off unless `SODAX_LEVERAGE_TOOLS_ENABLED` is set, and only for a connection
 * with an API key. A vault deposit or withdraw is a swap to or from the vault's shares: tracked and cancelled with the
 * swap's lifecycle (`shared/intent/`), on the leverage flow. The token lookup and balance tools serve it too.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { LEVERAGE } from "../services/leverage/flow.js";
import { positions } from "../services/leverage/position.js";
import { quoteDeposit, quoteWithdraw } from "../services/leverage/prepare.js";
import { trackLeverage } from "../services/leverage/track.js";
import { VAULTS, vaultFacts } from "../services/leverage/vaults.js";
import { getRequestContext } from "../services/requestContext.js";
import { ActionError } from "../services/shared/errors.js";
import { cancelIntent } from "../services/shared/intent/cancel.js";
import { INTENT_OPERATIONS } from "../services/shared/intent/records.js";
import { ask } from "../services/shared/recovery.js";
import { amountText } from "../services/shared/units.js";
import { TRACK_WAIT_SEC } from "../services/trackWait.js";
import { registerActionTool } from "./actionTool.js";
import { withFeeTip } from "./decisions/common.js";
import {
  cancelDecision,
  positionDecision,
  quoteDecision,
  trackDecision,
  vaultsDecision,
} from "./decisions/leverage.js";
import { PRODUCT_TOOLS } from "./decisions/products.js";
import {
  addressArg,
  amountArg,
  chainArg,
  deadlineArg,
  quoteIdArg,
  slippageArg,
  textArg,
  tokenArg,
  txHashArg,
} from "./swap.js";

const LEVERAGE_MODULE = { module: "leverage" } as const;
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const FOLLOW = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const PREPARE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const vaultArg = () =>
  textArg(64, 1).describe(
    `The vault: its name (${VAULTS.map(vault => vault.name).join(", ")}), its address, or its asset's symbol.`,
  );
const sharesArg = () =>
  z
    .union([textArg(96, 1), z.number()])
    .describe(
      'Shares to withdraw, in share units as sodax_leverage_quote or sodax_leverage_position give them, or "max" for every share held there.',
    );
const fromChainArg = (what: string) =>
  chainArg().describe(`${what}: name, ticker or key, e.g. "Arbitrum" or "0xa4b1.arbitrum", or EVM chain id.`);
const withdrawFromArg = () =>
  fromChainArg(
    "The chain the shares were deposited from (sodax_leverage_position shows it): only there can the withdraw be signed",
  );

// What track and cancel take to find a deposit or a withdraw: its transaction and its quote.
const followArgs = {
  txHash: txHashArg().describe(
    "Hash of the deposit's or withdraw's transaction on the chain it was signed on, as the wallet shows it (EVM: 0x and 64 hex characters), not the approve's.",
  ),
  quoteId: quoteIdArg(PRODUCT_TOOLS.leverage.track).describe(
    "The quoteId from sodax_leverage_deposit_prepare or sodax_leverage_withdraw_prepare: it is followed with what that call kept.",
  ),
};

/** The arguments a quote's action needs: those absent are asked for together, as a token or a chain not named. */
function needed<Field extends string>(
  args: Partial<Record<Field, string>>,
  fields: readonly Field[],
  action: string,
): Record<Field, string> {
  const missing = fields.filter(field => args[field] === undefined);
  const [first, ...more] = missing;
  if (first) {
    const code = missing.some(field => field.endsWith("Token")) ? "UNKNOWN_TOKEN" : "UNSUPPORTED_CHAIN";
    throw new ActionError(code, `A ${action} quote needs ${missing.join(" and ")}.`, {
      details: { field: first, missing },
      recovery: ask(first, ...more),
    });
  }
  return Object.fromEntries(fields.map(field => [field, args[field]])) as Record<Field, string>;
}

/** A deposit's amount is in its token: another unit is refused, never read as that many tokens. */
const depositUnit = () =>
  new ActionError("INVALID_AMOUNT", "A deposit's amount is counted in the token deposited: unit is a withdraw's.", {
    details: { field: "unit" },
    recovery: {
      kind: "pick",
      field: "unit",
      question: "A deposit's amount is in the token you deposit, not in USD or shares. Is your amount in that token?",
      choices: [{ label: "Yes, it is in the token deposited", change: { omit: ["unit"] } }],
    },
  });

export function registerLeverageTools(server: McpServer): void {
  registerActionTool(
    server,
    "sodax_leverage_vaults",
    "List the SODAX leverage-yield vaults: each one's asset, net yield a year (what it earns less what it pays to borrow, which can be negative) and its parts, its leverage, and what it holds in all, in its asset and USD. A deposit swaps a token into a vault's shares; a withdraw swaps them back out to a token on any chain.",
    {},
    READ,
    async () => {
      // One vault's failed read leaves the others listed, and is named; none read is the failure itself.
      const reads = await Promise.allSettled(VAULTS.map(vaultFacts));
      const vaults = reads.flatMap(read => (read.status === "fulfilled" ? [read.value] : []));
      const failed = reads.find(read => read.status === "rejected");
      if (failed && vaults.length === 0) throw failed.reason;
      const unread = VAULTS.filter((_, i) => reads[i].status === "rejected").map(vault => vault.name);
      return { status: "ok", vaults, ...(unread.length > 0 && { unread }), ...vaultsDecision(vaults, unread) };
    },
    LEVERAGE_MODULE,
  );

  registerActionTool(
    server,
    "sodax_leverage_position",
    "Read what an address holds in each vault: shares, what they redeem for now in the vault's asset, and USD. Shares never show in a wallet: they sit in the SODAX account (hub wallet) of the chain and address that deposited them, and can only be withdrawn from that chain. Without a chain, every chain that address could have deposited from is read.",
    {
      address: textArg(128, 1).describe("The wallet address that deposited."),
      chain: chainArg()
        .optional()
        .describe("The chain it deposited from. Omit to read every chain that address could have deposited from."),
    },
    READ,
    async args => {
      const result = await positions(args.address, args.chain);
      return { status: "ok", ...result, ...positionDecision(result) };
    },
    LEVERAGE_MODULE,
  );

  registerActionTool(
    server,
    "sodax_leverage_quote",
    "Price a vault deposit or withdraw: what the user would receive and both sides' USD value. It builds and holds nothing. A deposit: vault, fromChain, fromToken and amount in that token. A withdraw: vault, fromChain (where the shares were deposited from), amount in unit (shares, the vault's asset, or USD) or \"max\" with fromAddress, toChain and toToken; it answers the shares to pass to sodax_leverage_withdraw_prepare.",
    {
      action: z.enum(INTENT_OPERATIONS).describe("deposit: a token into the vault; withdraw: shares out to a token."),
      vault: vaultArg(),
      fromChain: fromChainArg("A deposit's source chain, or the chain a withdraw's shares were deposited from"),
      fromToken: tokenArg().optional().describe('A deposit\'s token: symbol ("USDC"), contract address, or "native".'),
      amount: amountArg("A deposit's amount in its token; a withdraw's in unit, or \"max\""),
      unit: z
        .enum(["shares", "asset", "usd"])
        .optional()
        .describe(
          "How a withdraw's amount is counted: in shares (the default), in the vault's asset, or in USD. Leave it out for a deposit, whose amount is in its token.",
        ),
      toChain: chainArg().optional().describe("A withdraw's destination chain."),
      toToken: tokenArg().optional().describe('A withdraw\'s token to receive: symbol, contract address, or "native".'),
      fromAddress: addressArg().describe('The wallet that deposited: a withdraw of "max" reads what it holds.'),
      toAddress: addressArg().describe("A withdraw's recipient, if already known."),
    },
    READ,
    async args => {
      const { partnerFee } = getRequestContext();
      const amount = amountText(args.amount);
      const common = {
        vault: args.vault,
        fromChain: args.fromChain,
        fromAddress: args.fromAddress,
        mode: "price" as const,
      };
      // Any unit named, shares included: a deposit's amount is never read as other than its token.
      if (args.action === "deposit" && args.unit !== undefined) throw depositUnit();
      const quote =
        args.action === "deposit"
          ? await quoteDeposit({ ...common, ...needed(args, ["fromToken"], "deposit"), amount }, partnerFee)
          : await quoteWithdraw({
              ...common,
              amount,
              unit: args.unit ?? "shares",
              ...needed(args, ["toChain", "toToken"], "withdraw"),
              toAddress: args.toAddress,
            });
      const decision = quoteDecision(quote);
      return { ...quote, ...(args.action === "deposit" ? withFeeTip(decision, !!partnerFee) : decision) };
    },
    LEVERAGE_MODULE,
  );

  registerActionTool(
    server,
    "sodax_leverage_deposit_prepare",
    "Prepare a vault deposit for the user's wallet to sign: the transactions in order (approve if needed, then the deposit) and the quoteId sodax_leverage_submit_and_track needs. The token is swapped into the vault's shares, which go to the user's SODAX account on Sonic, not to the wallet. It holds the quote until its deadline (expiresAt), so call it once the user has seen the price and is ready to sign. This server never signs or moves funds.",
    {
      vault: vaultArg(),
      fromChain: fromChainArg("Source chain"),
      fromToken: tokenArg().describe('Token the user deposits: symbol ("USDC"), contract address, or "native".'),
      amount: amountArg("Amount the user deposits, in token units"),
      fromAddress: addressArg().describe(
        "The user's wallet on the source chain, which sends the deposit and whose SODAX account receives the shares. Required.",
      ),
      slippageBps: slippageArg("it"),
      deadlineMinutes: deadlineArg("Minutes the user has to send it before the quote expires (expiresAt)."),
    },
    PREPARE,
    async args => {
      const { partnerFee } = getRequestContext();
      const quote = await quoteDeposit({ ...args, amount: amountText(args.amount), mode: "prepare" }, partnerFee);
      return { ...quote, ...quoteDecision(quote) };
    },
    LEVERAGE_MODULE,
  );

  registerActionTool(
    server,
    "sodax_leverage_withdraw_prepare",
    "Prepare a vault withdraw for the user's wallet to sign: one message from the wallet to its SODAX account, which sells the shares for a token delivered on any chain, and the quoteId sodax_leverage_submit_and_track needs. It must be signed on the chain and from the address that deposited the shares; no token leaves the wallet. It holds the quote until its deadline (expiresAt). This server never signs or moves funds.",
    {
      vault: vaultArg(),
      fromChain: withdrawFromArg(),
      fromAddress: addressArg().describe("The wallet that deposited the shares, which signs the withdraw. Required."),
      amount: sharesArg(),
      toChain: chainArg().describe("Destination chain name, ticker, key or EVM chain id."),
      toToken: tokenArg().describe('Token the user receives: symbol, contract address, or "native".'),
      toAddress: addressArg().describe(
        "Recipient on the destination chain. Needed unless both chains are EVM; then it defaults to fromAddress.",
      ),
      slippageBps: slippageArg("it"),
      deadlineMinutes: deadlineArg("Minutes the user has to send it before the quote expires (expiresAt)."),
    },
    PREPARE,
    async args => {
      const quote = await quoteWithdraw({ ...args, amount: amountText(args.amount), unit: "shares", mode: "prepare" });
      return { ...quote, ...quoteDecision(quote) };
    },
    LEVERAGE_MODULE,
  );

  registerActionTool(
    server,
    "sodax_leverage_submit_and_track",
    `Submit and track a vault deposit or withdraw once the user's wallet has sent its transaction. Call it right after sending, since its first call is what hands it to the SODAX swap service; then follow each result's nextAction until terminal is true (a call to make again waits up to ${TRACK_WAIT_SEC} seconds for it to move on). A repeat does no harm. This server never signs or moves funds.`,
    followArgs,
    FOLLOW,
    async args => {
      const result = await trackLeverage(args);
      return { ...result, ...trackDecision(result) };
    },
    LEVERAGE_MODULE,
  );

  registerActionTool(
    server,
    "sodax_leverage_cancel",
    "Cancel a submitted vault deposit or withdraw that hasn't been filled, where its track result offers a cancel. The first call returns the cancel transaction for the user's wallet to sign, built and checked here; once the wallet has sent it, call again with cancelTxHash: this server hands it to the relay where the source chain needs one, then reports whether the swap service shows it cancelled. One cancel each. This server never signs or moves funds.",
    {
      ...followArgs,
      cancelTxHash: txHashArg()
        .optional()
        .describe("Hash of the cancel transaction as the wallet shows it, once the user's wallet has sent it."),
    },
    FOLLOW,
    async args => {
      const result = await cancelIntent(LEVERAGE, args);
      return { ...result, ...cancelDecision(result) };
    },
    LEVERAGE_MODULE,
  );
}
