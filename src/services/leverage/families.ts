/**
 * Which source families a vault deposit or withdraw may start from: one table, so switching a family on after its
 * canary run is a data change. Read by prepare, position and cancel, so a family not yet proven is refused before any
 * upstream call. A non-EVM family's withdraw and each cancel also need their `message` checked (sender, hub wallet,
 * payload) first: today it checks only the program the build calls. A deposit's cancel is on with its deposit
 * (`flow.ts`), so switching a family's deposit on switches that cancel on too.
 */

import { isBitcoinChainKeyType } from "@sodax/sdk";
import { ActionError } from "../shared/errors.js";
import { ask, pickOr } from "../shared/recovery.js";
import { catalogChains } from "../shared/resolver.js";
import { sourceFor } from "../shared/sides.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import type { Source, SourceFamily } from "../shared/sources/types.js";
import type { CatalogChain, TokenCatalog } from "../shared/tokens.js";
import type { ChainInfo } from "../sodaxApi.js";

export type LeverageAction = "deposit" | "withdraw" | "cancelWithdraw";

const OFF = { deposit: false, withdraw: false, cancelWithdraw: false } as const;

/**
 * EVM spokes and Sonic first. A withdraw's cancel waits for one canary run showing the shares back in the hub wallet;
 * the other families, for one deposit and one withdraw each.
 */
const SOURCES: Record<SourceFamily, Record<LeverageAction, boolean>> = {
  EVM: { deposit: true, withdraw: true, cancelWithdraw: false },
  SOLANA: OFF,
  SUI: OFF,
  STELLAR: OFF,
  NEAR: OFF,
  INJECTIVE: OFF,
};

export const leverageOn = (family: SourceFamily, action: LeverageAction) => SOURCES[family][action];

/** The chains `SOURCES` turns on, as sentences name them. */
export const LEVERAGE_SOURCES = "EVM chains and Sonic";

export const STARTS = `Vault deposits and withdraws start from ${LEVERAGE_SOURCES} for now.`;

const WHAT: Record<LeverageAction, [string, string]> = {
  deposit: ["A vault deposit", STARTS],
  withdraw: ["A vault withdraw", STARTS],
  cancelWithdraw: [
    "Cancelling a vault withdraw",
    "An unfilled withdraw is refunded after its deadline: its shares go back to the user's SODAX account.",
  ],
};

/** The refusal of a source family the table doesn't switch on for this action, if it doesn't. */
export function leverageRefusal(source: Source, action: LeverageAction): ActionError | undefined {
  if (leverageOn(source.adapter.family, action)) return undefined;
  const [what, explain] = WHAT[action];
  return new ActionError("UNSUPPORTED_SOURCE", `${what} from ${source.chain.name} isn't available here yet.`, {
    explain,
    details: { chainKey: source.chain.key },
  });
}

export function checkLeverageOn(source: Source, action: LeverageAction): void {
  const refusal = leverageRefusal(source, action);
  if (refusal) throw refusal;
}

/**
 * The source a deposit or withdraw starts from, refused in a vault's words where a swap can't start either: a deposit
 * is offered the chains this table turns on; a withdraw has none to offer, its shares being where they were deposited.
 */
export function leverageSource(
  catalog: TokenCatalog,
  side: { chain: ChainInfo; config: CatalogChain },
  action: "deposit" | "withdraw",
): Source {
  let source: Source;
  try {
    source = sourceFor(catalog, side);
  } catch (error) {
    if (!(error instanceof ActionError) || error.code !== "UNSUPPORTED_SOURCE") throw error;
    const [what] = WHAT[action];
    const on = catalogChains(catalog, true).filter(chain => {
      const pinned = pinnedSourceOf(chain.key);
      return pinned !== undefined && leverageOn(pinned.adapter.family, action);
    });
    const choices = on.map(chain => ({ label: chain.name, args: { fromChain: chain.key } }));
    throw new ActionError("UNSUPPORTED_SOURCE", `${what} from ${side.chain.name} isn't available here.`, {
      explain: STARTS,
      details: { field: "fromChain", chainKey: side.chain.key },
      recovery: action === "deposit" ? pickOr("fromChain", choices) : { kind: "end" },
    });
  }
  checkLeverageOn(source, action);
  return source;
}

/** A withdraw's destination the SDK won't build one for (Bitcoin): refused at the quote, not first at the prepare. */
export function checkWithdrawTo(chain: ChainInfo): void {
  if (!isBitcoinChainKeyType(chain.key as Parameters<typeof isBitcoinChainKeyType>[0])) return;
  throw new ActionError("UNSUPPORTED_CHAIN", `A vault withdraw can't pay out on ${chain.name}.`, {
    explain: "Pick another chain, and a token on it, to receive on.",
    details: { field: "toChain", chainKey: chain.key },
    recovery: ask("toChain", "toToken"),
  });
}
