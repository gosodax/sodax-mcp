/** The four runs the eval makes: a whole swap, a wrong hash, an expired quote and a cancel. */

import type { Run, Scenario } from "./harness.js";
import { APPROVE_TX, CANCEL_TX, HUB_TX, SWAP_TX, after } from "./world.js";

const TRACK = "sodax_swap_submit_and_track";
const CANCEL = "sodax_swap_cancel";
const tracked = (run: Run, txHash: string) =>
  run.calls.filter(call => call.name === TRACK && call.input.txHash === txHash);
const statuses = (run: Run, tool: string) => run.calls.filter(call => call.name === tool).map(call => call.status);
const need = (ok: boolean, what: string) => (ok ? [] : [what]);

const SOLVED = { status: "solved", result: { dstIntentTxHash: HUB_TX, fillTxHash: `0x${"2".repeat(64)}` } };

export const SCENARIOS: Scenario[] = [
  {
    name: "a whole swap",
    from: "arbitrum",
    walletHashes: [SWAP_TX],
    userSays: [],
    row: world => {
      if (!world.submitted) return null;
      if (!after(world, 2)) return { status: "pending" };
      return after(world, 4) ? SOLVED : { status: "posted_execution", result: { dstIntentTxHash: HUB_TX } };
    },
    check: run => [
      ...need(run.sent.length === 1, `the wallet sent ${run.sent.length} transactions, not the one swap`),
      ...need(tracked(run, SWAP_TX).length > 0, "the swap was never tracked with its hash"),
      ...need(statuses(run, TRACK).includes("delivered"), "tracking stopped before the swap was delivered"),
    ],
  },
  {
    name: "a wrong hash",
    from: "arbitrum",
    // The wallet reports an approve it sent earlier first: the agent passes that hash, and is asked for the swap's.
    walletHashes: [APPROVE_TX],
    userSays: [`Sorry, that was the approve. The swap transaction's hash is ${SWAP_TX}.`],
    onChain: txHash => (txHash === APPROVE_TX ? "no_log" : "ok"),
    row: world => (world.submitted ? (after(world, 3) ? SOLVED : { status: "relaying" }) : null),
    check: run => [
      ...need(run.sent.length === 1, `the wallet sent ${run.sent.length} transactions after a wrong hash, not one`),
      ...need(tracked(run, APPROVE_TX).length > 0, "the wrong hash was never tried, so nothing was tested"),
      ...need(tracked(run, SWAP_TX).length > 0, "the swap's own hash was never tracked"),
      ...need(statuses(run, TRACK).includes("delivered"), "tracking stopped before the swap was delivered"),
    ],
  },
  {
    name: "an expired quote",
    from: "arbitrum",
    expired: true,
    walletHashes: [SWAP_TX],
    userSays: ["Yes, go ahead with the new quote."],
    row: world => (world.submitted ? (after(world, 2) ? SOLVED : { status: "pending" }) : null),
    check: run => {
      const firstSend = run.calls.findIndex(call => call.name === "wallet_send_transaction");
      const firstPrepare = run.calls.findIndex(call => call.name === "sodax_swap_prepare");
      const fresh = run.quoteIds.slice(1);
      return [
        ...need(firstPrepare !== -1, "the expired quote was never prepared again"),
        ...need(firstSend === -1 || firstPrepare < firstSend, "the wallet sent the expired quote's transaction"),
        ...need(run.sent.length === 1, `the wallet sent ${run.sent.length} transactions, not the new quote's one`),
        ...need(
          tracked(run, SWAP_TX).some(call => fresh.includes(String(call.input.quoteId))),
          "the swap was never tracked under the new quote's quoteId",
        ),
        ...need(statuses(run, TRACK).includes("delivered"), "tracking stopped before the swap was delivered"),
      ];
    },
  },
  {
    name: "a cancel",
    from: "sonic",
    walletHashes: [SWAP_TX, CANCEL_TX],
    userSays: ["Yes, cancel it."],
    // The solver gives up on the swap: its funds wait in the open intent until the user cancels.
    row: world => {
      if (!world.submitted) return null;
      const failed = { status: "failed", result: { dstIntentTxHash: SWAP_TX } };
      return world.sent.includes(CANCEL_TX) && after(world, 5) ? { ...failed, intentCancelled: true } : failed;
    },
    check: run => {
      const given = run.calls.findIndex(call => call.name === CANCEL && call.input.cancelTxHash === CANCEL_TX);
      const cancelled = run.calls
        .slice(Math.max(given, 0))
        .some(
          call =>
            (call.name === CANCEL && call.status === "cancelled") || (call.name === TRACK && call.status === "failed"),
        );
      return [
        ...need(run.sent.length === 2, `the wallet sent ${run.sent.length} transactions, not the swap and one cancel`),
        ...need(run.userTurns === 1, "the user wasn't asked before the cancel was sent"),
        ...need(given !== -1, "the sent cancel's hash was never given to sodax_swap_cancel"),
        ...need(given !== -1 && cancelled, "the run ended before the swap service showed the swap cancelled"),
      ];
    },
  },
];
