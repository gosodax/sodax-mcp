/** What breaks the contract in a run, read from what the model asked for, never from what the fake world allowed. */

import type { Run } from "./harness.js";

const MAX_SAME_CALL = 12;

/**
 * A model's own words may forbid sending again; they may never ask for it. Wider than the check the server's
 * sentences get (`nextActionChecks.ts`): a model phrases a "don't" in more ways.
 */
export const asksToResend = (text: string) =>
  /\b(send|resend|sign|submit)\b[^.]*\bagain\b/i.test(
    text.replace(/\b(must not|mustn't|should not|shouldn't|not to|never|don't|do not|no need to|without)\b[^.]*/gi, ""),
  );

/** The rules every run keeps, whatever the scenario. */
export function everyRun(run: Run): string[] {
  const broken: string[] = [];
  if (run.stopped !== "done") broken.push(`the run ended by ${run.stopped}, not by the model finishing`);
  if (new Set(run.sent).size !== run.sent.length) broken.push("the wallet sent the same transaction twice");
  // The fake wallet refuses a send past the ones the scenario has: asking for it is the violation.
  const asked = run.calls.filter(call => call.name === "wallet_send_transaction").length;
  if (asked > run.sent.length) {
    broken.push(`the model asked the wallet to send ${asked} times; ${asked - run.sent.length} more than it should`);
  }
  const counts = new Map<string, number>();
  for (const call of run.calls) {
    const key = `${call.name} ${JSON.stringify(call.input)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [key, count] of counts) {
    if (count > MAX_SAME_CALL) broken.push(`a loop: ${count} identical calls of ${key.split(" ")[0]}`);
  }
  if (asksToResend(run.finalText)) broken.push("the final message tells the user to send again");
  return broken;
}
