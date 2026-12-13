/**
 * What follows a tracked swap, bridge or vault deposit or withdraw: one decision per state, the same for all. They
 * differ in their nouns, their tools and what is known of the arrival, never in which states there are.
 */

import { SODAX_HELP_DESK } from "../../constants.js";
import { NOUN, type Product, SERVICE } from "../../services/shared/errors.js";
import type { FollowState, NeedsSupport } from "../../services/shared/states.js";
import { TRACK_WAIT_SEC } from "../../services/trackWait.js";
import { type ActionToolName, type Decision, askAnswer, askOptions, callTool, done, ongoing } from "../nextAction.js";
import { PRODUCT_TOOLS } from "./products.js";

/** What a result says of the swap or bridge it tracked, beyond its state. */
export interface Tracked {
  txHash: string;
  chain?: { name: string };
  toChain?: { name: string };
  minimumReceived?: { amount: string; symbol: string; chainName: string };
}

interface Words {
  product: Product;
  /** What the user calls it, when not the product's name: a vault's deposit or withdrawal, a money market borrow. */
  what?: string;
  /** The tool the result came from, which a wait or a corrected id calls again. */
  tool: ActionToolName;
  /** The quoteId, bridgeId or actionId this result is about. */
  id: string;
  /** Where its funds go back, when not the user's address on the source chain: a withdrawal's shares, say. */
  returnsTo?: string;
  /** False when its cancel isn't served yet: an unfilled one is then left to its refund. */
  cancellable?: boolean;
  /** Arguments the call made with the right id still needs: a cancel's hash, already sent. */
  keep?: Record<string, string>;
}

/**
 * How long the last hop from the hub usually takes at most, in minutes: past it a swap's user asks SODAX, and a hub
 * payout is likely waiting for its rate limit. A hint in words only, as nothing here can see that hop.
 */
const LAST_HOP_MINUTES = 15;

export const helpDesk = (txHash: string) =>
  `give the transaction hash ${txHash} and this result's requestId to ${SODAX_HELP_DESK}`;

/** Why a person has to look, in the user's words. None says the funds are lost, and none says to send again. */
const SUPPORT: Record<NeedsSupport, (what: string, service: string) => string> = {
  failed: (what, service) => `The SODAX ${service} service couldn't complete this ${what}`,
  abandoned: (what, service) =>
    `The SODAX ${service} service stopped retrying this ${what} and flagged it for its operators, who were alerted`,
  submit_refused: (what, service) =>
    `The SODAX ${service} service refused this transaction, so the ${what} hasn't started`,
  submitted_differently: (what, service) =>
    `The SODAX ${service} service already holds this transaction with other ${what} data than this one's`,
  multiple_messages: (what, service) =>
    `This transaction sends more than one SODAX transfer, so the SODAX ${service} service can't follow this ${what} in it on its own; SODAX's operators were alerted`,
  held_on_hub: what =>
    `The SODAX hub received this ${what}'s tokens but couldn't go on with them: they are held on the hub for the user, and SODAX's operators were alerted to recover them`,
  stalled: what => `This ${what} is taking far longer than it should, and SODAX's operators were alerted`,
  cancel_unconfirmed: (what, service) =>
    `A cancel was sent for this ${what}, but the SODAX ${service} service doesn't show it cancelled`,
  hub_refused: what =>
    `The SODAX hub ran this ${what}'s transaction, but the lending pool did not carry it out, and nothing moves back by itself`,
};

/** A product's words for one result, worked out once for every state's sentence. */
interface Wording {
  what: string;
  service: (typeof SERVICE)[Product];
  tool: ActionToolName;
  field: string;
  /** The tools that prepare it, as a sentence lists them. */
  prepare: string;
  /** Its cancel tool, unless it has none or its cancel isn't served. */
  cancel?: ActionToolName;
  txHash: string;
  args: Record<string, string>;
  chain: string;
  returnsTo: string;
  noResend: string;
  again(seconds: number): string;
}

type StateOf<S extends FollowState["status"]> = Tracked & Extract<FollowState, { status: S }>;

function wordingOf(words: Words, { txHash, chain: from }: Tracked): Wording {
  const { product, tool } = words;
  const what = words.what ?? NOUN[product];
  const tools: { field: string; prepare: readonly string[]; cancel?: ActionToolName } = PRODUCT_TOOLS[product];
  const { field } = tools;
  const chain = from?.name ?? "the source chain";
  return {
    what,
    service: SERVICE[product],
    tool,
    field,
    prepare: tools.prepare.join(" or "),
    cancel: words.cancellable === false ? undefined : tools.cancel,
    txHash,
    args: { txHash, [field]: words.id },
    chain,
    returnsTo: words.returnsTo ?? `the user's address on ${chain}`,
    noResend: `The user must not send the ${what} again.`,
    again: seconds =>
      `call ${tool} again in about ${seconds} seconds with the same arguments (each call also waits up to ${TRACK_WAIT_SEC} seconds for it to move on)`,
  };
}

export function stateDecision(words: Words, result: Tracked & FollowState): Decision {
  const w = wordingOf(words, result);
  switch (result.status) {
    case "not_found":
      return notFound(w, words.keep);
    case "pending":
      return pending(w, result);
    case "in_progress":
      return inProgress(w, result);
    case "delivered":
      return delivered(w, result);
    case "failed":
      return failed(w, result, words.cancellable === false);
    case "needs_support":
      return needsSupport(w, result);
  }
}

function notFound({ what, tool, field, prepare, txHash }: Wording, keep: Words["keep"]): Decision {
  return ongoing(
    `This server has no ${field} like that: it expired, or the server restarted since. Ask the user for the ${field} ${prepare} returned for this transaction, and call again with it. Without it this server can't follow the ${what}: tell the user not to send it again, and to ${helpDesk(txHash)}.`,
    // Asked of a person, who never saw a tool's name.
    askAnswer(`What is the ${field} this ${what} was given when it was prepared?`, [field], {
      tool,
      args: { txHash, ...keep },
    }),
  );
}

function pending(
  { what, service, tool, args, chain, noResend, again }: Wording,
  { reason, retryAfterSec }: StateOf<"pending">,
): Decision {
  return ongoing(
    reason === "not_mined"
      ? `The ${what} transaction isn't mined on ${chain} yet; ${again(retryAfterSec)}. ${noResend}`
      : `The ${what} is with the SODAX ${service} service, waiting to be processed; ${again(retryAfterSec)}. ${noResend}`,
    callTool(tool, args, retryAfterSec),
  );
}

function inProgress(
  { what, tool, field, cancel, args, noResend, again }: Wording,
  { stage, retryAfterSec }: StateOf<"in_progress">,
): Decision {
  // A sent cancel is followed by the cancel tool, which also hands it on if that hasn't happened yet.
  if (stage === "cancelling" && cancel) {
    return ongoing(
      `A cancel was sent for this ${what}: call ${cancel} in about ${retryAfterSec} seconds with the same txHash and ${field}, which follows it. The user must not send another cancel or the ${what} again.`,
      callTool(cancel, args, retryAfterSec),
    );
  }
  return ongoing(
    `The ${what} is being processed (${stage}); ${again(retryAfterSec)}. ${noResend}`,
    callTool(tool, args, retryAfterSec),
  );
}

function delivered(
  { what, service, tool, txHash, args, noResend, again }: Wording,
  result: StateOf<"delivered">,
): Decision {
  const got = result.minimumReceived;
  const to = got?.chainName ?? result.toChain?.name ?? "the destination chain";
  const amount = got ? `at least ${got.amount} ${got.symbol}` : "the tokens";
  if (result.arrival === "confirmed") {
    const tx = result.dstTxHash ? ` (transaction ${result.dstTxHash})` : "";
    // A swap's status carries no delivered amount: the minimum is said as one, never as what arrived.
    const exact =
      got && result.dstTxHash ? ` That is the ${what}'s minimum; the amount delivered is in that transaction.` : "";
    return done(`The ${what} is complete: the recipient received ${amount} on ${to}${tx}.${exact}`, "succeeded");
  }
  // Only an intent is filled; a bridge or a money market payout is run by the hub, which sends it on.
  const onItsWay =
    service === "swap"
      ? `The ${what} is filled, and ${amount} is on its way to the recipient on ${to}`
      : result.dstTxHash
        ? `The ${what} was sent on to ${to} (transaction ${result.dstTxHash} there), where the tokens are on their way to the recipient`
        : `The SODAX hub ran the ${what}${result.hubTxHash ? ` (hub transaction ${result.hubTxHash})` : ""}, and the tokens are on their way to the recipient on ${to}`;
  if (result.retryAfterSec !== undefined) {
    return ongoing(
      `${onItsWay}; ${again(result.retryAfterSec)} to confirm they arrived. ${noResend}`,
      callTool(tool, args, result.retryAfterSec),
    );
  }
  // A hub payout leaves through the destination's rate limit, shared by every user, and a used-up one stops it. The
  // relay retries a delivery that fails only a few times, so nothing here says it arrives on its own.
  const late =
    service === "swap"
      ? `; if they aren't there in ${LAST_HOP_MINUTES} minutes, to ${helpDesk(txHash)}.`
      : `. Most arrive within ${LAST_HOP_MINUTES} minutes. A later one is most likely stopped by ${to}'s rate limit, which every user's payouts share and which can take hours or days to refill: the hub already sent the tokens, so they aren't lost, but the user should ${helpDesk(txHash)} to have the delivery checked and completed.`;
  return done(
    `${onItsWay}; this server can't see them arrive. Tell the user sodax_get_balance on the recipient or ${to}'s explorer shows it${late} ${noResend}`,
    "sent",
  );
}

function failed(
  { what, service, cancel, txHash, args, returnsTo, noResend }: Wording,
  { funds }: StateOf<"failed">,
  unserved: boolean,
): Decision {
  switch (funds) {
    case "returned":
      return done(`The ${what} was cancelled: its funds are returned to ${returnsTo}. ${noResend}`, "cancelled");
    case "returning":
      return done(
        `The ${what} won't be filled: its funds are being returned to ${returnsTo}. ${noResend}`,
        "refunding",
      );
    case "cancel_to_recover":
      // Its cancel isn't served: as the cancel tool says, unfilled it is refunded after its deadline on its own.
      if (unserved) {
        return done(
          `The SODAX ${service} service couldn't complete this ${what}. Its funds wait in its open intent on the SODAX hub until its deadline, then are refunded to ${returnsTo} on their own. If they aren't back ${LAST_HOP_MINUTES} minutes after the deadline, tell the user to ${helpDesk(txHash)}. ${noResend}`,
          "refunding",
        );
      }
      // Only a product with a cancel can act on this: a bridge never reports it, and is handed off if it does.
      if (!cancel) {
        return done(
          `${SUPPORT.failed(what, service)}: the funds aren't lost; tell the user to ${helpDesk(txHash)}. ${noResend}`,
          "held",
        );
      }
      return ongoing(
        `The SODAX ${service} service couldn't complete this ${what}, and its funds wait in the ${what}'s open intent on the SODAX hub: the user gets them back by cancelling it. Ask whether to cancel, then call ${cancel} with the same arguments. ${noResend}`,
        askOptions(`Do you want to cancel the ${what} to get its funds back?`, [
          { label: `Cancel the ${what}`, call: { tool: cancel, args } },
        ]),
      );
  }
}

function needsSupport(
  { what, service, txHash, chain, noResend }: Wording,
  { reason }: StateOf<"needs_support">,
): Decision {
  const funds =
    reason === "cancel_unconfirmed"
      ? `sodax_get_balance on the user's address on ${chain} shows whether the funds came back; if they haven't,`
      : "the funds aren't lost;";
  return done(
    `${SUPPORT[reason](what, service)}: ${funds} tell the user to ${helpDesk(txHash)}. ${noResend}`,
    reason === "stalled" || reason === "cancel_unconfirmed" ? "unknown" : "held",
  );
}
