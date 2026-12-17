import { hubConfig } from "@sodax/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sameHex } from "../../constants.js";
import { HttpError, fetchJson } from "../http.js";
import { logger } from "../logger.js";
import { submitRelayTx } from "../relay.js";
import { runWithRequestContext } from "../requestContext.js";
import { NOT_FOUND, answerRelay, relayReads } from "../shared/__fixtures__/relay.js";
import SOLANA_SENT from "../shared/__fixtures__/solana-sent.json" with { type: "json" };
import { clearAlerts } from "../shared/alerts.js";
import { clearSubmitMemo } from "../shared/follow.js";
import { LAST_HOP_UNREAD_MS, LAST_HOP_WAIT_MS, clearLastHopMemo } from "../shared/lastHop.js";
import { LAST_ANSWER_MS, MemoryRecordBackend } from "../shared/recordStore.js";
import { MESSAGE_TOPIC, checkSent } from "../shared/sentTx.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import { type EvmReceipt, getEvmReceipt, getSolanaTx, hubBalances, initSodax } from "../sodax.js";
import receipts from "./__fixtures__/track/hub-receipts.json" with { type: "json" };
import sent from "./__fixtures__/track/relay-packets.json" with { type: "json" };
import { POOL_EVENT_TOPICS } from "./events.js";
import { MM_KEEP_MS, MM_WAIT_MS, mmRecords } from "./records.js";
import { clearPoolRanMemo, packetIsOf, trackMoneyMarket } from "./track.js";
import type { MmAction, MmRecord } from "./types.js";

vi.mock("../http.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../http.js")>()),
  fetchJson: vi.fn(),
}));
vi.mock("../relay.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../relay.js")>()),
  submitRelayTx: vi.fn(),
}));
vi.mock("../shared/sentTx.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../shared/sentTx.js")>()),
  checkSent: vi.fn(),
}));
vi.mock("../sodax.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../sodax.js")>()),
  getEvmReceipt: vi.fn(),
  getSolanaTx: vi.fn(),
  hubBalances: vi.fn(),
}));

await initSodax();
const { checkSent: realCheckSent } = await vi.importActual<typeof import("../shared/sentTx.js")>("../shared/sentTx.js");

const NOW = Date.parse("2026-12-01T12:00:00Z");
const TX = `0x${"a".repeat(64)}`;
const HUB_TX = `0x${"1".repeat(64)}`;
const DST_TX = `0x${"2".repeat(64)}`;
const SENDER = `0x${"1".repeat(40)}`;
const OTHER_WALLET = `0x${"7".repeat(40)}`;
const PAYLOAD = "0x1234abcd";
const ARBITRUM = "0xa4b1.arbitrum";
const BASE = "0x2105.base";
// Arbitrum's USDC, its hub asset and its vault, as the packaged config lists them.
const USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const USDC_HUB_ASSET = "0xdB7BdA65c3a1C51D64dC4444e418684677334109";

const asKey = <T>(apiKey: string, fn: () => T) => runWithRequestContext({ apiKey }, fn);
const bare = (hex: string) => hex.toLowerCase().replace(/^0x/, "");
// A packet by its destination's relay id: the hub is 146, Base 30, Arbitrum 23.
const packet = (status: string, dst_chain_id = 146, dst_tx_hash = status === "executed" ? HUB_TX : "") => ({
  success: true,
  data: [{ dst_chain_id, status, dst_tx_hash }],
});
const NO_EVENT: EvmReceipt = { reverted: false, logs: [] };
/** That action's hub receipt, its pool event `off` vault units from what the action asked. */
const offBy = (action: "withdraw" | "repay", off: bigint) => {
  const { receipt, amount } = receipts[action];
  const word = (BigInt(amount) + off).toString(16).padStart(64, "0");
  const logs = receipt.logs.map(log =>
    sameHex(log.topics[0] ?? "", POOL_EVENT_TOPICS[action]) ? { ...log, data: `0x${word}${log.data.slice(66)}` } : log,
  );
  return { ...receipt, logs };
};

/** A record whose hub wallet and reserve are the ones the recorded hub receipt of that action names. */
const prepare = (
  action: MmAction,
  {
    srcChainKey = ARBITRUM,
    dstChainKey = BASE,
    hubCalldata = undefined as string | undefined,
    poolReserve = receipts[action].reserve,
    poolAmount = receipts[action].amount,
    payload = PAYLOAD,
  } = {},
) =>
  asKey("sodax_a", () =>
    mmRecords.put(
      {
        action,
        srcChainKey,
        srcAddress: SENDER,
        hubWallet: receipts[action].hubWallet,
        token: USDC,
        poolReserve,
        poolAmount,
        relayData: { address: receipts[action].hubWallet, payload },
        ...((action === "withdraw" || action === "borrow") && { dstChainKey }),
        ...(hubCalldata && { hubCalldata }),
      },
      NOW + MM_KEEP_MS,
    ),
  );
const track = (actionId: string, txHash = TX, apiKey = "sodax_a") =>
  asKey(apiKey, () => trackMoneyMarket({ txHash, actionId }));

/** The relay's packets by the chain asked: the source's to the hub, and the hub's on to the payout chain. */
function relayHas(toHub: unknown, fromHub: unknown = NOT_FOUND) {
  answerRelay(({ chain_id }) => (chain_id === "146" ? fromHub : toHub));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mmRecords.use(new MemoryRecordBackend());
  clearSubmitMemo();
  clearLastHopMemo();
  clearPoolRanMemo();
  clearAlerts();
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
  vi.mocked(fetchJson).mockReset();
  answerRelay(() => NOT_FOUND);
  vi.mocked(submitRelayTx).mockReset().mockResolvedValue({ success: true, message: "ok" });
  vi.mocked(checkSent).mockReset().mockResolvedValue("ok");
  vi.mocked(getEvmReceipt).mockReset().mockResolvedValue(null);
  vi.mocked(hubBalances)
    .mockReset()
    .mockResolvedValue([[0n]]);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("trackMoneyMarket", () => {
  describe("with no packet at the relay", () => {
    it("waits for a transaction its chain doesn't show yet, submitting nothing", async () => {
      const { id } = await prepare("supply");
      vi.mocked(checkSent).mockResolvedValue("unseen");
      expect(await track(id)).toMatchObject({ status: "pending", reason: "not_mined" });
      vi.mocked(checkSent).mockResolvedValue("not_mined");
      expect(await track(id)).toMatchObject({ status: "pending", reason: "not_mined" });
      expect(submitRelayTx).not.toHaveBeenCalled();
    });

    it("submits a transaction that is the record's own to the relay, once", async () => {
      const { id } = await prepare("supply");
      const result = await track(id);
      expect(result).toMatchObject({ status: "pending", reason: "queued", txHash: TX, actionId: id });
      expect(result).toMatchObject({ action: "supply", chain: { key: ARBITRUM } });
      expect(result).not.toHaveProperty("toChain");
      expect(checkSent).toHaveBeenCalledWith(expect.anything(), TX, "moneyMarket", PAYLOAD);
      expect(relayReads()).toContainEqual({ chain_id: "23", tx_hash: TX });
      // An EVM message carries its payload, so the relay is given none.
      expect(submitRelayTx).toHaveBeenCalledExactlyOnceWith({ chain_id: "23", tx_hash: TX });
      expect(await track(id)).toMatchObject({ status: "pending", reason: "queued" });
      expect(submitRelayTx).toHaveBeenCalledTimes(1);
    });

    it("gives the relay the payload where the chain's message carries its hash only", async () => {
      const solana = pinnedSourceOf("solana");
      expect(solana?.adapter.commitsHash).toBe(true);
      const { id, relayData } = await prepare("supply", { srcChainKey: "solana" });
      const signature = "5oDnt8sXEgYfMBy8UvtTgKh2LRxSxrjvqNLfiR8dsrsBbCk68VxgUJaZSrxpXPf21RYJB56bkmrfV9To8zFVBys3";
      expect(await track(id, signature)).toMatchObject({ status: "pending", reason: "queued" });
      expect(submitRelayTx).toHaveBeenCalledExactlyOnceWith({ chain_id: "1", tx_hash: signature, data: relayData });
    });

    it("refuses another transaction's hash, and one that failed", async () => {
      const { id } = await prepare("borrow");
      vi.mocked(checkSent).mockResolvedValue("other");
      await expect(track(id)).rejects.toMatchObject({ code: "INVALID_TX_HASH", details: { reason: "other" } });
      vi.mocked(checkSent).mockResolvedValue("reverted");
      await expect(track(id)).rejects.toMatchObject({ code: "INVALID_TX_HASH", nothingSent: true });
      expect(submitRelayTx).not.toHaveBeenCalled();
    });

    it("takes a packet to another chain for none", async () => {
      const { id } = await prepare("supply");
      relayHas(packet("executed", 30));
      expect(await track(id)).toMatchObject({ status: "pending", reason: "queued" });
      expect(getEvmReceipt).not.toHaveBeenCalled();
    });

    it("fails, to be retried, on any refusal but the relay's not found, and on a relay that is down", async () => {
      const { id } = await prepare("supply");
      // A chain id the relay doesn't serve: its 400.
      answerRelay(() => {
        throw new HttpError("HTTP 400 Bad Request", 400);
      });
      await expect(track(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
      answerRelay(() => {
        throw new Error("HTTP 502 https://relay.example");
      });
      const down = await track(id).catch(error => error);
      expect(down).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
      expect(down.message).not.toContain("relay.example");
      expect(checkSent).not.toHaveBeenCalled();
      expect(submitRelayTx).not.toHaveBeenCalled();
    });

    it("fails, to be retried, when the relay doesn't take the transaction", async () => {
      const { id } = await prepare("supply");
      vi.mocked(submitRelayTx).mockResolvedValue({ success: false, message: "tx not found" });
      await expect(track(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
      vi.mocked(submitRelayTx).mockResolvedValue({ success: true, message: "ok" });
      expect(await track(id)).toMatchObject({ status: "pending", reason: "queued" });
    });
  });

  it.each(["pending", "validating", "executing"])("is relaying while its packet is %s", async status => {
    const { id } = await prepare("withdraw");
    relayHas(packet(status));
    const result = await track(id);
    expect(result).toMatchObject({ status: "in_progress", stage: "relaying", retryAfterSec: 15 });
    expect(result).toMatchObject({ action: "withdraw", toChain: { key: BASE } });
    expect(submitRelayTx).not.toHaveBeenCalled();
    expect(getEvmReceipt).not.toHaveBeenCalled();
  });

  describe("once the hub ran its packet", () => {
    beforeEach(() => relayHas(packet("executed")));

    it.each(["supply", "repay"] as const)("a %s with the pool's event is done", async action => {
      const { id } = await prepare(action);
      vi.mocked(getEvmReceipt).mockResolvedValue(receipts[action].receipt);
      const result = await track(id);
      expect(result).toMatchObject({ status: "delivered", arrival: "confirmed", hubTxHash: HUB_TX });
      expect(result).not.toHaveProperty("retryAfterSec");
      expect(getEvmReceipt).toHaveBeenCalledExactlyOnceWith("sonic", HUB_TX);
      // Nothing is paid out, so nothing is asked of the relay past the transaction's own packet.
      expect(relayReads()).toHaveLength(1);
      expect(hubBalances).not.toHaveBeenCalled();
    });

    it.each(["withdraw", "borrow"] as const)(
      "a %s with the pool's event is on its last hop, then confirmed by the hub's packet to the payout chain",
      async action => {
        const { id } = await prepare(action);
        vi.mocked(getEvmReceipt).mockResolvedValue(receipts[action].receipt);
        const onItsWay = await track(id);
        expect(onItsWay).toMatchObject({ status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX });
        expect(onItsWay).toMatchObject({ retryAfterSec: 15 });
        expect(relayReads().at(-1)).toEqual({ chain_id: "146", tx_hash: HUB_TX });
        relayHas(packet("executed"), packet("executed", 30, DST_TX));
        const arrived = await track(id);
        expect(arrived).toMatchObject({ arrival: "confirmed", hubTxHash: HUB_TX, dstTxHash: DST_TX });
        expect(arrived).not.toHaveProperty("retryAfterSec");
        // The hub receipt showed the pool's event once: the later look asks only for the last hop.
        expect(getEvmReceipt).toHaveBeenCalledTimes(1);
      },
    );

    it("a payout whose last hop isn't seen in three minutes is left on its way", async () => {
      const { id } = await prepare("borrow");
      vi.mocked(getEvmReceipt).mockResolvedValue(receipts.borrow.receipt);
      expect(await track(id)).toMatchObject({ arrival: "final_hop", retryAfterSec: 15 });
      vi.setSystemTime(NOW + LAST_HOP_WAIT_MS);
      const last = await track(id);
      expect(last).toMatchObject({ status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX });
      expect(last).not.toHaveProperty("retryAfterSec");
    });

    it("a payout whose last hop the relay can't tell is said as unread, then handed to the operator", async () => {
      const { id } = await prepare("borrow");
      vi.mocked(getEvmReceipt).mockResolvedValue(receipts.borrow.receipt);
      answerRelay(({ chain_id }) => {
        if (chain_id === "146") throw new Error("down");
        return packet("executed");
      });
      expect(await track(id)).toMatchObject({ arrival: "final_hop", retryAfterSec: 15 });
      vi.setSystemTime(NOW + LAST_HOP_UNREAD_MS);
      // Never said as a payout the relay showed and didn't deliver: whether it arrived isn't known.
      await expect(track(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
      vi.setSystemTime(NOW + MM_WAIT_MS);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled" });
    });

    it("a payout on the hub itself is done in the hub transaction, with no last hop", async () => {
      const { id } = await prepare("withdraw", { dstChainKey: "sonic" });
      vi.mocked(getEvmReceipt).mockResolvedValue(receipts.withdraw.receipt);
      expect(await track(id)).toMatchObject({ arrival: "confirmed", hubTxHash: HUB_TX, dstTxHash: HUB_TX });
      expect(relayReads()).toHaveLength(1);
    });

    it.each(["supply", "repay"] as const)(
      "a %s for another position is done by the pool's event for that position's hub wallet, not the sender's",
      async action => {
        const named = receipts[action].hubWallet;
        const forPosition = (sender: string, owner: string) =>
          asKey("sodax_a", () =>
            mmRecords.put(
              {
                action,
                srcChainKey: ARBITRUM,
                srcAddress: SENDER,
                hubWallet: sender,
                position: { chainKey: BASE, address: SENDER, hubWallet: owner },
                token: USDC,
                poolReserve: receipts[action].reserve,
                poolAmount: receipts[action].amount,
                relayData: { address: sender, payload: PAYLOAD },
              },
              NOW + MM_KEEP_MS,
            ),
          );
        vi.mocked(getEvmReceipt).mockResolvedValue(receipts[action].receipt);
        // The sender's hub wallet ran the calls; the event names the position's own.
        const { id } = await forPosition(SENDER, named);
        expect(await track(id)).toMatchObject({
          status: "delivered",
          arrival: "confirmed",
          position: { chain: { key: BASE }, address: SENDER },
        });
        // An event naming the sender's hub wallet only did nothing for the position.
        const wrong = await forPosition(named, SENDER);
        expect(await track(wrong.id, `0x${"b".repeat(64)}`)).toMatchObject({
          status: "needs_support",
          reason: "held_on_hub",
        });
      },
    );

    it("the pool's event for another wallet is not this record's", async () => {
      const { id } = await prepare("supply");
      vi.mocked(getEvmReceipt).mockResolvedValue(receipts.withdraw.receipt);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "held_on_hub" });
    });

    it("the pool's event on another reserve, for the same wallet, is not this record's", async () => {
      // The relay may run two packets of one hub wallet in one hub transaction: a supply that failed beside one that ran.
      const { id } = await prepare("supply", { poolReserve: receipts.borrow.reserve });
      vi.mocked(getEvmReceipt).mockResolvedValue(receipts.supply.receipt);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "held_on_hub" });
    });

    it("a supply whose transaction has another packet to the hub first is done by its own packet", async () => {
      const { id } = await prepare("supply");
      const toHub = { dst_chain_id: 146, status: "executed", dst_address: hubConfig.addresses.assetManager };
      const own = { ...toHub, dst_tx_hash: HUB_TX, payload: `0x${bare(receipts.supply.hubWallet)}${bare(PAYLOAD)}` };
      const other = { ...toHub, dst_tx_hash: `0x${"3".repeat(64)}`, payload: `0x${bare(OTHER_WALLET)}deadbeef` };
      relayHas({ success: true, data: [other, own] });
      vi.mocked(getEvmReceipt).mockResolvedValue(receipts.supply.receipt);
      expect(await track(id)).toMatchObject({ status: "delivered", arrival: "confirmed", hubTxHash: HUB_TX });
    });

    describe("a withdraw whose transaction has another wallet's packet to the hub first", () => {
      const hubWallet = receipts.withdraw.hubWallet;
      const toHub = { dst_chain_id: 146, status: "executed", src_address: SENDER, payload: PAYLOAD };
      const other = { ...toHub, dst_address: OTHER_WALLET, dst_tx_hash: `0x${"3".repeat(64)}` };

      it("follows its own packet whose sender the packet doesn't say, once its chain shows it", async () => {
        const { id } = await prepare("withdraw");
        const own = { ...toHub, dst_address: hubWallet, dst_tx_hash: HUB_TX, src_address: "someone" };
        relayHas({ success: true, data: [other, own] });
        vi.mocked(getEvmReceipt).mockResolvedValue(receipts.withdraw.receipt);
        expect(await track(id)).toMatchObject({ status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX });
        expect(checkSent).toHaveBeenCalledOnce();
        expect(getEvmReceipt).toHaveBeenCalledExactlyOnceWith("sonic", HUB_TX);
      });

      it("refuses it as another's when no packet to the hub is or may be its own", async () => {
        const { id } = await prepare("withdraw");
        const another = { ...other, dst_tx_hash: `0x${"4".repeat(64)}`, payload: "0xdeadbeef" };
        relayHas({ success: true, data: [other, { ...another, dst_address: hubWallet }] });
        await expect(track(id)).rejects.toMatchObject({ code: "INVALID_TX_HASH", details: { reason: "other" } });
        expect(submitRelayTx).not.toHaveBeenCalled();
        expect(getEvmReceipt).not.toHaveBeenCalled();
      });
    });

    it("a withdraw whose pool event pays less than it asked goes to a person", async () => {
      const { id } = await prepare("withdraw");
      vi.mocked(getEvmReceipt).mockResolvedValue(offBy("withdraw", -1n));
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "failed" });
      expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ "record.id": id }), expect.any(String));
    });

    it("a repay the pool capped at a debt that shrank since it was read is done", async () => {
      const { id } = await prepare("repay");
      vi.mocked(getEvmReceipt).mockResolvedValue(offBy("repay", -1n));
      expect(await track(id)).toMatchObject({ status: "delivered", arrival: "confirmed", hubTxHash: HUB_TX });
      expect(hubBalances).not.toHaveBeenCalled();
    });

    it("a repay whose pool event is more than it sent says where its funds are, without an amount", async () => {
      const { id } = await prepare("repay");
      vi.mocked(getEvmReceipt).mockResolvedValue(offBy("repay", 1n));
      vi.mocked(hubBalances).mockResolvedValue([[0n]]);
      const result = await track(id);
      expect(result).toMatchObject({ status: "needs_support", reason: "held_on_hub" });
      expect(result).not.toHaveProperty("stranded");
    });

    it("stays relaying while the hub's node doesn't show the transaction yet", async () => {
      const { id } = await prepare("supply");
      const result = await track(id);
      expect(result).toMatchObject({ status: "in_progress", stage: "relaying", hubTxHash: HUB_TX });
    });

    it("fails, to be retried, when the hub can't be read or the packet names no hub transaction", async () => {
      const { id } = await prepare("supply");
      vi.mocked(getEvmReceipt).mockRejectedValue(new Error("rpc"));
      await expect(track(id)).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE", retryable: true });
      relayHas(packet("executed", 146, "not a hash"));
      await expect(track(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
    });

    describe("without the pool's event", () => {
      beforeEach(() => {
        vi.mocked(getEvmReceipt).mockResolvedValue(NO_EVENT);
        vi.mocked(hubBalances).mockResolvedValue([[1_500_000n]]);
      });

      it.each(["supply", "repay"] as const)(
        "a %s goes to a person, with what the hub wallet holds of the asset",
        async action => {
          const { id, hubWallet } = await prepare(action);
          const result = await track(id);
          expect(result).toMatchObject({ status: "needs_support", reason: "held_on_hub" });
          expect(result.stranded).toEqual({ amount: "1.5", symbol: "USDC", hubWallet });
          expect(hubBalances).toHaveBeenCalledExactlyOnceWith([hubWallet], [USDC_HUB_ASSET]);
        },
      );

      it.each(["withdraw", "borrow"] as const)(
        "a %s goes to a person, with no last hop asked: it moved nothing",
        async action => {
          const { id } = await prepare(action);
          const result = await track(id);
          expect(result).toMatchObject({ status: "needs_support", reason: "failed" });
          expect(result).not.toHaveProperty("stranded");
          expect(hubBalances).not.toHaveBeenCalled();
          expect(relayReads()).toHaveLength(1);
        },
      );

      it("says so without the balance when the hub can't be read for it", async () => {
        const { id } = await prepare("supply");
        vi.mocked(hubBalances).mockRejectedValue(new Error("rpc"));
        const result = await track(id);
        expect(result).toMatchObject({ status: "needs_support", reason: "held_on_hub" });
        expect(result).not.toHaveProperty("stranded");
      });

      it("alerts the operator once, however often it is asked", async () => {
        vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
        const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
        const { id } = await prepare("supply");
        for (let call = 0; call < 3; call++) {
          expect(await track(id)).toMatchObject({ reason: "held_on_hub" });
        }
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledTimes(1);
        const body = String(fetch.mock.calls[0][1]?.body);
        expect(body).toContain(TX);
        expect(body).toContain("Sent transaction stuck");
        expect(body).toContain("held_on_hub");
        expect(logger.error).toHaveBeenCalledWith(
          expect.objectContaining({ alert: "funds_stuck", reason: "held_on_hub" }),
          expect.any(String),
        );
        // An alert carries no address.
        expect(body.toLowerCase()).not.toContain(receipts.supply.hubWallet.slice(2));
        vi.unstubAllEnvs();
      });
    });
  });

  describe("waiting past the limit", () => {
    it("hands an action still relaying 45 minutes after its first track call to a person", async () => {
      const { id } = await prepare("supply");
      relayHas(packet("executing"));
      expect(await track(id)).toMatchObject({ status: "in_progress" });
      vi.setSystemTime(NOW + MM_WAIT_MS - 1);
      expect(await track(id)).toMatchObject({ status: "in_progress" });
      vi.setSystemTime(NOW + MM_WAIT_MS);
      expect(await track(id)).toEqual(expect.objectContaining({ status: "needs_support", reason: "stalled" }));
      // No backend follows it: the operator is alerted (logged here, with no webhook).
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ alert: "funds_stuck", reason: "stalled", "record.id": id }),
        expect.any(String),
      );
    });

    it("alerts again when a stalled supply then runs on the hub without the pool's event", async () => {
      const { id } = await prepare("supply");
      relayHas(packet("executing"));
      expect(await track(id)).toMatchObject({ status: "in_progress" });
      vi.setSystemTime(NOW + MM_WAIT_MS);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled" });
      relayHas(packet("executed"));
      vi.mocked(getEvmReceipt).mockResolvedValue(NO_EVENT);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "held_on_hub" });
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ alert: "funds_stuck", reason: "stalled" }),
        expect.any(String),
      );
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ alert: "funds_stuck", reason: "held_on_hub" }),
        expect.any(String),
      );
    });

    it("hands one the relay can't be asked about past the limit to a person, not to another retry", async () => {
      const { id } = await prepare("borrow");
      expect(await track(id)).toMatchObject({ status: "pending", reason: "queued" });
      vi.setSystemTime(NOW + MM_WAIT_MS);
      answerRelay(() => {
        throw new Error("down");
      });
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled" });
    });

    it("hands one first tracked late to a person before its build goes, never not_found", async () => {
      const { id } = await prepare("supply");
      relayHas(packet("pending"));
      vi.setSystemTime(NOW + MM_KEEP_MS - 10 * 60_000);
      expect(await track(id)).toMatchObject({ status: "in_progress" });
      vi.setSystemTime(NOW + MM_KEEP_MS - LAST_ANSWER_MS);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled" });
    });
  });

  it("answers not_found without its build, and refuses another key's", async () => {
    const unknown = "00000000-0000-4000-8000-000000000000";
    expect(await track(unknown, ` ${TX} `)).toEqual({ txHash: TX, actionId: unknown, status: "not_found" });
    const { id } = await prepare("supply");
    await expect(track(id, TX, "sodax_b")).rejects.toMatchObject({ code: "QUOTE_KEY_MISMATCH" });
    expect(relayReads()).toEqual([]);
  });

  it("refuses what isn't a transaction hash on the source chain", async () => {
    const { id } = await prepare("supply");
    await expect(track(id, "0x1234")).rejects.toMatchObject({ code: "INVALID_TX_HASH" });
  });

  // `checkSent` itself, not stubbed: an EVM spoke's connection logs a `Message` carrying the record's payload.
  describe("on an EVM spoke, by the transaction's own Message log", () => {
    const arbitrum = pinnedSourceOf(ARBITRUM);
    const connection = arbitrum?.kind === "spoke" ? arbitrum.connection : "";
    const message = (payload: string): EvmReceipt => ({
      reverted: false,
      logs: [{ address: connection, topics: [MESSAGE_TOPIC], data: `0x${"00".repeat(64)}${payload.slice(2)}00` }],
    });
    beforeEach(() => {
      vi.mocked(checkSent).mockImplementation(realCheckSent);
    });

    it("submits the one that carries the payload", async () => {
      const { id } = await prepare("supply");
      vi.mocked(getEvmReceipt).mockResolvedValue(message(PAYLOAD));
      expect(await track(id)).toMatchObject({ status: "pending", reason: "queued" });
      expect(getEvmReceipt).toHaveBeenCalledWith(ARBITRUM, TX);
      expect(submitRelayTx).toHaveBeenCalledTimes(1);
    });

    it("refuses one that carries another payload, or no Message at all, even with a packet at the relay", async () => {
      const { id } = await prepare("supply");
      relayHas(packet("executing"));
      vi.mocked(getEvmReceipt).mockResolvedValue(message("0xdeadbeef"));
      await expect(track(id)).rejects.toMatchObject({ code: "INVALID_TX_HASH", details: { reason: "other" } });
      vi.mocked(getEvmReceipt).mockResolvedValue(NO_EVENT);
      await expect(track(id)).rejects.toMatchObject({ code: "INVALID_TX_HASH", details: { reason: "no_log" } });
      expect(submitRelayTx).not.toHaveBeenCalled();
    });

    it("hands a transaction that sends two SODAX messages to a person, with the operator alerted", async () => {
      const { id } = await prepare("supply");
      const [log] = message(PAYLOAD).logs;
      vi.mocked(getEvmReceipt).mockResolvedValue({ reverted: false, logs: [log, log] });
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "multiple_messages" });
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ alert: "funds_stuck", reason: "multiple_messages" }),
        expect.any(String),
      );
      expect(submitRelayTx).not.toHaveBeenCalled();
    });
  });
});

// `checkSent` itself, not stubbed: the relay takes a Solana signature's payload unchecked, so Solana is read first.
describe("trackMoneyMarket from Solana, by the transaction read there", () => {
  const { message } = SOLANA_SENT;
  const fromSolana = (payload = message.payload) => prepare("borrow", { srcChainKey: "solana", payload });
  beforeEach(() => {
    vi.mocked(checkSent).mockImplementation(realCheckSent);
    vi.mocked(getSolanaTx).mockReset().mockResolvedValue(null);
  });

  it("submits the one that carries the keccak of the payload, with the payload", async () => {
    const { id, relayData } = await fromSolana();
    vi.mocked(getSolanaTx).mockResolvedValue(message.tx);
    expect(await track(id, message.signature)).toMatchObject({ status: "pending", reason: "queued" });
    expect(getSolanaTx).toHaveBeenCalledWith(message.signature);
    expect(submitRelayTx).toHaveBeenCalledExactlyOnceWith({
      chain_id: "1",
      tx_hash: message.signature,
      data: relayData,
    });
  });

  it("never submits a signature Solana doesn't have, or another action's with this one's payload", async () => {
    const { id } = await fromSolana();
    const invented = "5".repeat(88);
    expect(await track(id, invented)).toMatchObject({ status: "pending", reason: "not_mined" });
    vi.setSystemTime(NOW + 2 * 60 * 1000 + 1);
    const unseen = await track(id, invented).catch(error => error);
    expect(unseen).toMatchObject({ code: "INVALID_TX_HASH", details: { reason: "unseen" } });
    // An approve and a batch are an EVM wallet's: not named to a Solana one.
    expect(`${unseen.message} ${unseen.explain}`).not.toMatch(/approve|wallet_getCallsStatus/);
    const other = await fromSolana(PAYLOAD);
    vi.mocked(getSolanaTx).mockResolvedValue(message.tx);
    await expect(track(other.id, message.signature)).rejects.toMatchObject({
      code: "INVALID_TX_HASH",
      details: { reason: "other" },
    });
    expect(submitRelayTx).not.toHaveBeenCalled();
  });
});

describe("whose a relay packet is", () => {
  const recordOf = (kase: (typeof sent.cases)[number]) =>
    ({
      action: kase.action,
      srcChainKey: kase.srcChainKey,
      srcAddress: kase.srcAddress,
      hubWallet: kase.hubWallet,
      relayData: { address: kase.hubWallet, payload: kase.payload },
    }) as MmRecord;
  const packetOf = (kase: (typeof sent.cases)[number]) => kase.packet;
  const hashes = (kase: { family: string }) => kase.family === "SOLANA";

  it.each(sent.cases)("$name: the real packet is its record's, and no other's", kase => {
    const record = recordOf(kase);
    expect(pinnedSourceOf(kase.srcChainKey)?.adapter.commitsHash).toBe(hashes(kase));
    expect(packetIsOf(record, hashes(kase), packetOf(kase))).toBe(true);
    // Another call list, another hub wallet, and a deposit's packet named for a message (or the reverse).
    const other = { ...record, relayData: { ...record.relayData, payload: `${kase.payload}00` } };
    expect(packetIsOf(other, hashes(kase), packetOf(kase))).toBe(false);
    expect(packetIsOf({ ...record, hubWallet: OTHER_WALLET }, hashes(kase), packetOf(kase))).toBe(false);
    const swapped = record.action === "supply" || record.action === "repay" ? "withdraw" : "supply";
    expect(packetIsOf({ ...record, action: swapped }, hashes(kase), packetOf(kase))).toBe(false);
  });

  it("doesn't say for a packet with no payload, or a message whose sender is spelled another way", () => {
    const [deposit] = sent.cases;
    const message = sent.cases.find(({ action }) => action === "borrow") as (typeof sent.cases)[number];
    expect(packetIsOf(recordOf(deposit), false, { ...packetOf(deposit), payload: "" })).toBeUndefined();
    expect(packetIsOf(recordOf(deposit), false, {})).toBeUndefined();
    expect(packetIsOf(recordOf(message), false, { ...packetOf(message), src_address: "someone" })).toBeUndefined();
  });

  it("finds a deposit's hub wallet and call list only where they start on a byte", () => {
    const [deposit] = sent.cases;
    const record = recordOf(deposit);
    const shifted = `0x0${bare(record.hubWallet)}${bare(record.relayData.payload)}`;
    expect(packetIsOf(record, false, { ...packetOf(deposit), payload: shifted })).toBe(false);
  });

  it("takes a packet that is the record's over what its chain shows, and refuses another's as the wrong transaction", async () => {
    const [kase] = sent.cases;
    const record = { ...recordOf(kase), token: USDC };
    const { id } = await asKey("sodax_a", () => mmRecords.put(record, NOW + MM_KEEP_MS));
    const { id: othersId } = await asKey("sodax_a", () =>
      mmRecords.put({ ...record, relayData: { address: kase.hubWallet, payload: PAYLOAD } }, NOW + MM_KEEP_MS),
    );
    relayHas({ success: true, data: [{ ...kase.packet, status: "executing" }] });
    vi.mocked(checkSent).mockResolvedValue("no_log");
    expect(await track(id)).toMatchObject({ status: "in_progress", stage: "relaying" });
    // The packet says whose it is: the chain isn't read.
    expect(checkSent).not.toHaveBeenCalled();
    await expect(track(othersId)).rejects.toMatchObject({ code: "INVALID_TX_HASH", details: { reason: "other" } });
    expect(submitRelayTx).not.toHaveBeenCalled();
  });
});

describe("from Sonic, where the wallet's transaction is the hub's own", () => {
  const SONIC = "sonic";
  const CALLDATA = "0x65a3b0a5beef";
  const fromSonic = (action: MmAction, dstChainKey = SONIC) =>
    prepare(action, { srcChainKey: SONIC, dstChainKey, hubCalldata: CALLDATA });
  const ranWith = (action: MmAction) => vi.mocked(getEvmReceipt).mockResolvedValue(receipts[action].receipt);

  it.each(["supply", "repay"] as const)(
    "is done by a %s's own receipt carrying the pool's event, with nothing relayed",
    async action => {
      const { id } = await fromSonic(action);
      ranWith(action);
      expect(await track(id)).toMatchObject({
        status: "delivered",
        arrival: "confirmed",
        hubTxHash: TX,
        chain: { key: SONIC },
      });
      expect(checkSent).toHaveBeenCalledWith(expect.objectContaining({ kind: "hub" }), TX, "moneyMarket", {
        calldata: CALLDATA,
      });
      expect(getEvmReceipt).toHaveBeenCalledWith(SONIC, TX);
      expect(relayReads()).toEqual([]);
      expect(submitRelayTx).not.toHaveBeenCalled();
    },
  );

  it.each(["withdraw", "borrow"] as const)("pays a %s out on Sonic in that same transaction", async action => {
    const { id } = await fromSonic(action);
    ranWith(action);
    expect(await track(id)).toMatchObject({ status: "delivered", arrival: "confirmed", hubTxHash: TX, dstTxHash: TX });
    expect(submitRelayTx).not.toHaveBeenCalled();
  });

  it("hands a payout to another chain to the relay once, then follows its last hop there", async () => {
    const { id } = await fromSonic("withdraw", BASE);
    ranWith("withdraw");
    expect(await track(id)).toMatchObject({ status: "delivered", arrival: "final_hop", hubTxHash: TX });
    expect(submitRelayTx).toHaveBeenCalledExactlyOnceWith({ chain_id: "146", tx_hash: TX });
    relayHas(NOT_FOUND, packet("executed", 30, DST_TX));
    expect(await track(id)).toMatchObject({ status: "delivered", arrival: "confirmed", dstTxHash: DST_TX });
    expect(relayReads()).toContainEqual({ chain_id: "146", tx_hash: TX });
    expect(submitRelayTx).toHaveBeenCalledTimes(1);
  });

  it("hands nothing over that the relay already has, as after a restart", async () => {
    const { id } = await fromSonic("withdraw", BASE);
    ranWith("withdraw");
    relayHas(NOT_FOUND, packet("pending", 30));
    expect(await track(id)).toMatchObject({ status: "delivered", arrival: "final_hop", hubTxHash: TX });
    expect(submitRelayTx).not.toHaveBeenCalled();
  });

  it("hands nothing over while the relay can't say whether it has it", async () => {
    const { id } = await fromSonic("withdraw", BASE);
    ranWith("withdraw");
    answerRelay(() => ({ success: false, message: "boom" }));
    // What the pool did is said, not lost behind the relay's failure.
    await expect(track(id)).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      message: expect.stringContaining("The lending pool did the withdraw on the SODAX hub"),
    });
    expect(submitRelayTx).not.toHaveBeenCalled();
  });

  it("tries the relay's refusal of that hand-over again on the next call", async () => {
    const { id } = await fromSonic("borrow", BASE);
    ranWith("borrow");
    vi.mocked(submitRelayTx).mockResolvedValueOnce({ success: false, message: "no" });
    await expect(track(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(await track(id)).toMatchObject({ status: "delivered", arrival: "final_hop" });
    expect(submitRelayTx).toHaveBeenCalledTimes(2);
  });

  it("alerts the operator once for a payout whose hand-over the relay still refuses past the limit", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    const posts = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    try {
      const { id } = await fromSonic("borrow", BASE);
      ranWith("borrow");
      vi.mocked(submitRelayTx).mockResolvedValue({ success: false, message: "no" });
      await expect(track(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
      vi.setSystemTime(NOW + MM_WAIT_MS);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled" });
      expect(await track(id)).toMatchObject({ reason: "stalled" });
      expect(posts).toHaveBeenCalledOnce();
      expect(String(posts.mock.calls[0][1]?.body)).toContain(TX);
    } finally {
      posts.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("is a person's to look at when the transaction ran without the pool's event", async () => {
    const { id } = await fromSonic("supply");
    vi.mocked(getEvmReceipt).mockResolvedValue(NO_EVENT);
    expect(await track(id)).toMatchObject({ status: "needs_support", reason: "held_on_hub" });
  });

  it("waits for one not mined yet, and refuses one that reverted, which moved nothing", async () => {
    const { id } = await fromSonic("supply");
    vi.mocked(checkSent).mockResolvedValue("not_mined");
    expect(await track(id)).toMatchObject({ status: "pending", reason: "not_mined" });
    expect(getEvmReceipt).not.toHaveBeenCalled();
    vi.mocked(checkSent).mockResolvedValue("reverted");
    await expect(track(id)).rejects.toMatchObject({
      code: "INVALID_TX_HASH",
      details: { reason: "reverted" },
      nothingSent: true,
    });
  });
});
