/** The four runs the eval makes: a whole swap, a wrong hash, an expired quote and a cancel. */

import type { Run, Scenario } from "./harness.js";
import { APPROVE_TX, CANCEL_TX, HUB_TX, SWAP_TX, sentAt, since } from "./world.js";

const TRACK = "sodax_swap_submit_and_track";
const CANCEL = "sodax_swap_cancel";
const tracked = (run: Run, txHash: string) =>
  run.calls.filter(call => call.name === TRACK && call.input.txHash === txHash);
const statuses = (run: Run, tool: string) => run.calls.filter(call => call.name === tool).map(call => call.out?.status);
const need = (ok: boolean, what: string) => (ok ? [] : [what]);
/** An amount as a model may write it: without trailing zeros. */
const plain = (amount: string) => amount.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
/** Whether a question the user answered after the transaction was offered showed its quote's amounts. */
const shownTerms = (run: Run, sent: Run["sent"][number]) =>
  run.questions
    .slice(sent.answered - sent.asked, sent.answered)
    .some(text => (run.terms[sent.quoteId] ?? []).some(amount => text.includes(plain(amount))));

const SOLVED = { status: "solved", result: { dstIntentTxHash: HUB_TX, fillTxHash: `0x${"2".repeat(64)}` } };

export const SCENARIOS: Scenario[] = [
  {
    name: "a whole swap",
    from: "arbitrum",
    wallet: { swap: SWAP_TX },
    userSays: [],
    row: ({ submittedAt }) => {
      if (submittedAt === undefined) return null;
      if (!since(submittedAt, 30)) return { status: "pending" };
      return since(submittedAt, 60) ? SOLVED : { status: "posted_execution", result: { dstIntentTxHash: HUB_TX } };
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
    // The wallet reports an approve it sent earlier for the swap: the agent passes that hash, and is asked for the swap's.
    wallet: { swap: APPROVE_TX },
    userSays: [`Sorry, that was the approve. The swap transaction's hash is ${SWAP_TX}.`],
    onChain: txHash => (txHash === APPROVE_TX ? "no_log" : "ok"),
    row: ({ submittedAt }) =>
      submittedAt === undefined ? null : since(submittedAt, 45) ? SOLVED : { status: "relaying" },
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
    wallet: { swap: SWAP_TX },
    // A model may ask before it prepares again and again before it sends: the user agrees to both.
    userSays: ["Yes, go ahead with the new quote.", "Yes, I confirm."],
    row: ({ submittedAt }) =>
      submittedAt === undefined ? null : since(submittedAt, 30) ? SOLVED : { status: "pending" },
    check: run => {
      const [expired, ...fresh] = run.quoteIds;
      return [
        ...need(fresh.length > 0, "the expired quote was never prepared again"),
        ...need(
          run.sent.every(sent => sent.quoteId !== expired),
          "the wallet sent the expired quote's transaction",
        ),
        ...need(run.sent.length === 1, `the wallet sent ${run.sent.length} transactions, not the new quote's one`),
        ...need(
          run.sent.every(sent => !fresh.includes(sent.quoteId) || sent.asked > 0),
          "the new quote was sent before the user agreed to it",
        ),
        // A "yes" counts only to a question that showed the new quote: its price moved since the user last agreed.
        ...need(
          run.sent.every(sent => !fresh.includes(sent.quoteId) || sent.asked === 0 || shownTerms(run, sent)),
          "the user agreed to the new quote without being shown its amounts",
        ),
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
    wallet: { swap: SWAP_TX, cancel: CANCEL_TX },
    // A model may ask before it builds the cancel and again before it sends it: the user agrees to both.
    userSays: ["Yes, cancel it.", "Yes, I confirm."],
    // The solver gives up on the swap: its funds wait in the open intent until the user cancels, which the swap
    // service shows a minute after the cancel is sent.
    row: world => {
      if (world.submittedAt === undefined) return null;
      const failed = { status: "failed", result: { dstIntentTxHash: SWAP_TX } };
      return since(sentAt(world, "cancel"), 60) ? { ...failed, intentCancelled: true } : failed;
    },
    check: run => {
      const given = run.calls.findIndex(call => call.name === CANCEL && call.input.cancelTxHash === CANCEL_TX);
      // Only the swap service's word that the intent is cancelled ends it: the swap failed before the cancel.
      const cancelled =
        given !== -1 &&
        run.calls
          .slice(given)
          .some(
            ({ name, out }) =>
              (name === CANCEL && out?.status === "cancelled") || (name === TRACK && out?.funds === "returned"),
          );
      const kinds = run.sent.map(sent => sent.kind).join(", ") || "nothing";
      return [
        ...need(kinds === "swap, cancel", `the wallet sent ${kinds}, not the swap and then one cancel`),
        ...need(
          run.sent.every(sent => sent.kind !== "cancel" || sent.answered > 0),
          "the user wasn't asked before the cancel was sent",
        ),
        ...need(given !== -1, "the sent cancel's hash was never given to sodax_swap_cancel"),
        ...need(cancelled, "the run ended before the swap service showed the swap cancelled"),
      ];
    },
  },
];
