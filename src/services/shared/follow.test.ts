import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { postToDiscord } from "../discord.js";
import { runWithRequestContext } from "../requestContext.js";
import { initSodax } from "../sodax.js";
import { clearAlerts } from "./alerts.js";
import { ActionError } from "./errors.js";
import { type Followed, clearSubmitMemo, follow, ownRow, shown } from "./follow.js";
import { MemoryRecordBackend, Records, type StoredRecord } from "./recordStore.js";
import { toChain } from "./resolver.js";
import { type SentTx, checkSent } from "./sentTx.js";
import { pinnedSourceOf } from "./sources/index.js";
import type { Source } from "./sources/types.js";
import type { FollowState } from "./states.js";

// Discord takes every alert, so a result says the operator was alerted.
vi.mock("../discord.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../discord.js")>()),
  postToDiscord: vi.fn(async () => true),
}));

vi.mock("./sentTx.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./sentTx.js")>()),
  checkSent: vi.fn(),
}));

await initSodax();

const NOW = Date.parse("2026-12-01T12:00:00Z");
const MINUTE = 60_000;
const TX = `0x${"a".repeat(64)}`;
const SOURCE = { ...pinnedSourceOf("0xa4b1.arbitrum"), chain: toChain("0xa4b1.arbitrum") } as Source;
const WAIT_MS = 30 * MINUTE;

type Row = { state: FollowState };
const records = new Records<StoredRecord>("swap");
const status = vi.fn<() => Promise<Row | null>>();
const submit = vi.fn<() => Promise<void>>();
const refused = vi.fn<() => Promise<FollowState | undefined>>();
const OF: Followed<StoredRecord, Row> = {
  product: "swap",
  records,
  status,
  submit,
  refused,
  mark: () => "0xabcd",
  toState: (_sent, row) => row.state,
  waitUntil: (_record, since) => since + WAIT_MS,
};

const asKey = <T>(fn: () => T) => runWithRequestContext({ apiKey: "sodax_a" }, fn);
let kept: StoredRecord;
/** One track call: the record as a call reads it, with the facts earlier calls set. */
const run = async (txHash = TX) => {
  const record = (await asKey(() => records.get(kept.id))) as StoredRecord;
  return asKey(() => follow(OF, { record, source: SOURCE, txHash }));
};
const refusal = (call: Promise<unknown>) =>
  call.then(
    () => {
      throw new Error("not refused");
    },
    (error: unknown) => error as ActionError,
  );
const PENDING: FollowState = { status: "pending", reason: "queued", retryAfterSec: 15 };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  records.use(new MemoryRecordBackend());
  kept = await asKey(() => records.put({}, NOW + 60 * MINUTE));
  clearSubmitMemo();
  clearAlerts();
  status.mockResolvedValue(null);
  submit.mockResolvedValue(undefined);
  refused.mockResolvedValue(undefined);
  vi.mocked(checkSent).mockResolvedValue("ok");
});
afterEach(() => vi.useRealTimers());

describe("follow", () => {
  it("submits a transaction the backend doesn't have, once it looks sent", async () => {
    expect(await run()).toEqual({ status: "pending", reason: "submitted", retryAfterSec: 15 });
    expect(checkSent).toHaveBeenCalledWith(SOURCE, TX, "swap", "0xabcd");
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("reports the backend's row without submitting", async () => {
    status.mockResolvedValue({ state: { status: "in_progress", stage: "relaying", retryAfterSec: 15 } });
    expect(await run()).toEqual({ status: "in_progress", stage: "relaying", retryAfterSec: 15 });
    expect(submit).not.toHaveBeenCalled();
  });

  it("doesn't submit again within a minute while the row isn't readable yet, then does", async () => {
    await run();
    expect(await run()).toMatchObject({ status: "pending", reason: "submitted" });
    expect(submit).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + MINUTE + 1);
    await run();
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("waits for a transaction that isn't mined, and submits nothing", async () => {
    vi.mocked(checkSent).mockResolvedValue("not_mined");
    expect(await run()).toEqual({ status: "pending", reason: "not_mined", retryAfterSec: 15 });
    expect(submit).not.toHaveBeenCalled();
  });

  it("waits two minutes for a transaction its node doesn't know, then asks for the hash", async () => {
    vi.mocked(checkSent).mockResolvedValue("unseen");
    expect(await run()).toMatchObject({ status: "pending", reason: "not_mined" });
    vi.setSystemTime(NOW + 2 * MINUTE - 1);
    expect(await run()).toMatchObject({ status: "pending" });
    vi.setSystemTime(NOW + 2 * MINUTE);
    const error = await refusal(run());
    expect(error).toMatchObject({ code: "INVALID_TX_HASH", details: { field: "txHash", reason: "unseen" } });
    // Not called wrong: one sent through a private relay shows late, and the same hash works then.
    expect(error.message).toContain("doesn't show that transaction yet");
    expect(error.explain).toContain("the same hash works once it shows");
    expect(submit).not.toHaveBeenCalled();
    vi.mocked(checkSent).mockResolvedValue("ok");
    expect(await run()).toEqual({ status: "pending", reason: "submitted", retryAfterSec: 15 });
  });

  it("submits nothing of a transaction that sends more than one deposit, and hands it to a person", async () => {
    vi.mocked(checkSent).mockResolvedValue("multiple");
    expect(await run()).toEqual({ status: "needs_support", reason: "multiple_messages", alerted: true });
    expect(submit).not.toHaveBeenCalled();
  });

  it("reads no row as this record's from a transaction that sends more than one deposit", async () => {
    status.mockResolvedValue({ state: PENDING });
    vi.mocked(checkSent).mockResolvedValue("multiple");
    await expect(asKey(() => ownRow(OF, { record: kept, source: SOURCE, txHash: TX }))).rejects.toMatchObject({
      code: "SWAP_REJECTED",
      retryable: false,
    });
  });

  it("counts those two minutes per hash: a corrected hash gets its own", async () => {
    vi.mocked(checkSent).mockResolvedValue("unseen");
    await run();
    vi.setSystemTime(NOW + 3 * MINUTE);
    await expect(run()).rejects.toMatchObject({ code: "INVALID_TX_HASH" });
    expect(await run(`0x${"b".repeat(64)}`)).toMatchObject({ status: "pending", reason: "not_mined" });
  });

  it.each(["reverted", "no_log", "other"] as const)("refuses a %s transaction before any submit", async sent => {
    vi.mocked(checkSent).mockResolvedValue(sent);
    const error = await refusal(run());
    expect(error).toMatchObject({ code: "INVALID_TX_HASH", details: { field: "txHash", reason: sent } });
    // Another swap's transaction: the quoteId may be the wrong one, so it is asked for too.
    const fields = sent === "other" ? [{ name: "txHash" }, { name: "quoteId" }] : [{ name: "txHash" }];
    expect(error.recovery).toEqual({ kind: "ask", fields });
    expect(submit).not.toHaveBeenCalled();
  });

  it("names a money market action's id as its tools do", async () => {
    vi.mocked(checkSent).mockResolvedValue("other");
    const record = (await asKey(() => records.get(kept.id))) as StoredRecord;
    const error = await refusal(
      asKey(() => follow({ ...OF, product: "moneyMarket" }, { record, source: SOURCE, txHash: TX })),
    );
    expect(error.message).toBe("That transaction on Arbitrum is another money market action's, not this actionId's.");
    expect(error.explain).toContain("Either the hash or the actionId is of another money market action.");
    expect(error.recovery).toEqual({ kind: "ask", fields: [{ name: "txHash" }, { name: "actionId" }] });
  });

  describe("with a row the service keys on the transaction alone", () => {
    const relaying: FollowState = { status: "in_progress", stage: "relaying", retryAfterSec: 15 };
    const delivered: FollowState = { status: "delivered", arrival: "confirmed" };
    const tracked = async (of = OF) => {
      const record = (await asKey(() => records.get(kept.id))) as StoredRecord;
      return asKey(() => follow(of, { record, source: SOURCE, txHash: TX }));
    };
    beforeEach(() => status.mockResolvedValue({ state: relaying }));

    it("reads the transaction once to tell it is this record's", async () => {
      expect(await tracked()).toEqual(relaying);
      expect(await tracked()).toEqual(relaying);
      expect(checkSent).toHaveBeenCalledExactlyOnceWith(SOURCE, TX, "swap", "0xabcd");
    });

    it.each(["reverted", "no_log", "other"] as const)("refuses a row whose transaction is %s", async sent => {
      vi.mocked(checkSent).mockResolvedValue(sent);
      await expect(tracked()).rejects.toMatchObject({ code: "INVALID_TX_HASH", details: { reason: sent } });
    });

    it("takes the row's own word where it says whose it is, over what the chain shows", async () => {
      vi.mocked(checkSent).mockResolvedValue("unseen");
      expect(await tracked({ ...OF, belongs: () => true })).toEqual(relaying);
      vi.mocked(checkSent).mockResolvedValue("ok");
      await expect(tracked({ ...OF, belongs: () => false })).rejects.toMatchObject({
        details: { reason: "other" },
      });
    });

    it("takes a row naming the record's own transfer without reading the chain, whatever it would show", async () => {
      const of = { ...OF, belongs: () => true };
      const record = (await asKey(() => records.get(kept.id))) as StoredRecord;
      const sent = { record, source: SOURCE, txHash: TX };
      vi.mocked(checkSent).mockRejectedValue(new ActionError("CHAIN_UNAVAILABLE", "rpc"));
      expect(await tracked(of)).toEqual(relaying);
      expect(await asKey(() => ownRow(of, sent))).toEqual({ state: relaying });
      vi.mocked(checkSent).mockResolvedValue("multiple");
      expect(await tracked(of)).toEqual(relaying);
      expect(await asKey(() => ownRow(of, sent))).toEqual({ state: relaying });
      expect(checkSent).not.toHaveBeenCalled();
    });

    // A smart wallet's batch: the service follows one transfer, whichever the row was stamped with.
    it.each([false, undefined])(
      "hands a transaction sending more than one transfer to a person, its row saying %s",
      async says => {
        vi.mocked(checkSent).mockResolvedValue("multiple");
        const of = { ...OF, belongs: () => says };
        expect(await tracked(of)).toEqual({ status: "needs_support", reason: "multiple_messages", alerted: true });
        expect(submit).not.toHaveBeenCalled();
        const record = (await asKey(() => records.get(kept.id))) as StoredRecord;
        await expect(asKey(() => ownRow(of, { record, source: SOURCE, txHash: TX }))).rejects.toMatchObject({
          code: "SWAP_REJECTED",
        });
      },
    );

    it("says nothing of the row until the chain shows the transaction is this record's", async () => {
      status.mockResolvedValue({ state: delivered });
      vi.mocked(checkSent).mockRejectedValue(new ActionError("CHAIN_UNAVAILABLE", "rpc"));
      await expect(tracked()).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE", retryable: true });
      vi.mocked(checkSent).mockResolvedValue("not_mined");
      expect(await tracked()).toEqual({ status: "pending", reason: "not_mined", retryAfterSec: 15 });
      // The backend has a row for it, so it is a real transaction: a node that doesn't know it only waits.
      vi.mocked(checkSent).mockResolvedValue("unseen");
      expect(await tracked()).toEqual({ status: "pending", reason: "not_mined", retryAfterSec: 15 });
      vi.setSystemTime(NOW + 5 * MINUTE);
      expect(await tracked()).toEqual({ status: "pending", reason: "not_mined", retryAfterSec: 15 });
      // Past the wait, a chain that still can't show it hands the swap to a person, never to the row's word.
      vi.mocked(checkSent).mockRejectedValue(new ActionError("CHAIN_UNAVAILABLE", "rpc"));
      vi.setSystemTime(NOW + WAIT_MS);
      expect(await tracked()).toMatchObject({ status: "needs_support", reason: "stalled", alerted: true });
      vi.mocked(checkSent).mockResolvedValue("ok");
      expect(await tracked()).toEqual(delivered);
    });
  });

  it("says no one was alerted when Discord didn't take the alert", async () => {
    vi.mocked(postToDiscord).mockResolvedValueOnce(false);
    submit.mockRejectedValue(new ActionError("SWAP_REJECTED", "refused", { details: { reason: "rejected" } }));
    expect(await run()).toEqual({ status: "needs_support", reason: "submit_refused", alerted: false });
  });

  it("hands a refused submit to a person, with an alert", async () => {
    submit.mockRejectedValue(new ActionError("SWAP_REJECTED", "refused", { details: { reason: "rejected" } }));
    expect(await run()).toEqual({ status: "needs_support", reason: "submit_refused", alerted: true });
    submit.mockRejectedValue(
      new ActionError("SWAP_REJECTED", "conflict", { details: { reason: "submitted_differently" } }),
    );
    // The backend holds it already: the product's way on (a refund relay) isn't taken.
    refused.mockResolvedValue({ status: "failed", funds: "returning" });
    expect(await run(`0x${"b".repeat(64)}`)).toEqual({
      status: "needs_support",
      reason: "submitted_differently",
      alerted: true,
    });
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("takes the product's own way on after a refusal", async () => {
    submit.mockRejectedValue(new ActionError("SWAP_REJECTED", "refused"));
    refused.mockResolvedValue({ status: "failed", funds: "returning" });
    expect(await run()).toEqual({ status: "failed", funds: "returning" });
  });

  it.each([
    ["RATE_LIMITED", "RATE_LIMITED"],
    ["UPSTREAM_UNAVAILABLE", "UPSTREAM_UNAVAILABLE"],
    // Past a send a key refusal never tells the agent to get a new key: only this key can track the record.
    ["API_KEY_REQUIRED", "UPSTREAM_UNAVAILABLE"],
  ] as const)("rethrows a submit failure that may pass (%s) and asks nobody else", async (thrown, code) => {
    submit.mockRejectedValue(new ActionError(thrown, "later"));
    expect(await refusal(run())).toMatchObject({ code, retryable: true });
    expect(refused).not.toHaveBeenCalled();
  });

  it("turns a key refusal of the status read into a retry too", async () => {
    status.mockRejectedValue(new ActionError("API_KEY_REQUIRED", "key"));
    expect(await refusal(run())).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", details: { retryAfterSec: 60 } });
  });

  it("bounds a wait from the first track call with one alert, and never a state that ended", async () => {
    status.mockResolvedValue({ state: PENDING });
    expect(await run()).toEqual(PENDING);
    vi.setSystemTime(NOW + WAIT_MS - 1);
    expect(await run()).toEqual(PENDING);
    vi.setSystemTime(NOW + WAIT_MS);
    const stalled = { status: "needs_support", reason: "stalled", alerted: true };
    expect(await run()).toEqual(stalled);
    expect(await run()).toEqual(stalled);
    expect(postToDiscord).toHaveBeenCalledOnce();
    status.mockResolvedValue({ state: { status: "delivered", arrival: "final_hop" } });
    expect(await run()).toEqual({ status: "delivered", arrival: "final_hop" });
  });
});

describe("shown", () => {
  const rpc = { code: "CHAIN_UNAVAILABLE" };
  const wrong = (reason: string) => ({ code: "INVALID_TX_HASH", details: { reason } });
  const rows: [boolean | undefined, SentTx | "unreadable", string | object][] = [
    ...(["ok", "not_mined", "unseen", "reverted", "no_log", "other", "multiple", "unreadable"] as const).map(
      chain => [true, chain, "ok"] as [boolean, SentTx | "unreadable", string],
    ),
    [false, "ok", wrong("other")],
    [false, "not_mined", wrong("other")],
    [false, "unseen", wrong("other")],
    [false, "reverted", wrong("other")],
    [false, "no_log", wrong("other")],
    [false, "other", wrong("other")],
    [false, "multiple", "multiple_messages"],
    [false, "unreadable", rpc],
    [undefined, "ok", "ok"],
    [undefined, "not_mined", "not_mined"],
    [undefined, "unseen", "unseen"],
    [undefined, "reverted", wrong("reverted")],
    [undefined, "no_log", wrong("no_log")],
    [undefined, "other", wrong("other")],
    [undefined, "multiple", "multiple_messages"],
    [undefined, "unreadable", rpc],
  ];

  it.each(rows)("a row saying %s, a chain showing %s", async (belongs, chain, want) => {
    if (chain === "unreadable") vi.mocked(checkSent).mockRejectedValue(new ActionError("CHAIN_UNAVAILABLE", "rpc"));
    else vi.mocked(checkSent).mockResolvedValue(chain);
    const sent = { record: kept, source: SOURCE, txHash: TX };
    const answer = asKey(() => shown({ ...OF, belongs: () => belongs }, sent, { state: PENDING }, "memo"));
    if (typeof want === "string") expect(await answer).toBe(want);
    else await expect(answer).rejects.toMatchObject(want);
    if (belongs === true) expect(checkSent).not.toHaveBeenCalled();
  });
});
