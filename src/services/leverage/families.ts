/**
 * Which source families a vault deposit or withdraw may start from: one table, so switching a family on after its
 * canary run is a data change. Read by prepare, position and cancel, so a family not yet proven is refused before any
 * upstream call. A non-EVM family's withdraw or withdraw cancel also needs its `message` checked (sender, hub wallet,
 * payload) first: today it checks only the program the build calls.
 */

import { ActionError } from "../shared/errors.js";
import type { Source, SourceFamily } from "../shared/sources/types.js";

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

export const STARTS = "Vault deposits and withdraws start from EVM chains and Sonic for now.";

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
