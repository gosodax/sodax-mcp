import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { SODAX_BRIDGE_BASE_URL, SODAX_LEVERAGE_BASE_URL, SODAX_SWAPS_BASE_URL } from "../constants.js";
import { CALLED_ROUTES } from "./apiDriftContract.js";
import * as bridge from "./bridge/bridgeApi.js";
import * as leverage from "./leverage/leverageApi.js";
import * as intents from "./shared/intent/api.js";
import { initSodax } from "./sodax.js";
import * as swaps from "./swap/swapsApi.js";

const address = (digit: string) => `0x${digit.repeat(40)}` as const;
const partnerFee = { address: address("1"), bps: 10 };
const from = { srcChainKey: "0xa4b1.arbitrum", srcAddress: address("2") };
const terms = { inputAmount: 1n, minOutputAmount: 1n, deadline: "1" };
const intent = {} as Parameters<typeof swaps.buildCancel>[1];
const mined = { txHash: "0x1", srcChainKey: "a", walletAddress: address("2") };
const relayData = { address: address("6"), payload: "0x" };

const swap = {
  ...from,
  ...terms,
  dstChainKey: "0x2105.base",
  inputToken: address("3"),
  outputToken: address("4"),
  dstAddress: address("5"),
  partnerFee,
};
const deposit = { ...from, ...terms, vault: address("7"), inputToken: address("3"), partnerFee };
const withdraw = {
  ...from,
  ...terms,
  vault: address("7"),
  dstChainKey: "0x2105.base",
  outputToken: address("4"),
  recipient: address("5"),
};
const transfer = {
  ...from,
  dstChainKey: "0x2105.base",
  srcToken: address("3"),
  dstToken: address("4"),
  amount: 1n,
  recipient: address("5"),
  partnerFee,
};
const tokens = { tokenDst: "0x2", tokenDstChainKey: "b", amount: 1n };
const source = { tokenSrc: "0x1", tokenSrcChainKey: "a" };

/** The calls the swap and vault products share. */
const shared = (base: string) => [
  () => intents.getDeadline(base, 1),
  () => intents.getSubmitTxStatus(base, "0x1", "a"),
  () => intents.getSolvedPacket(base, "0x1", "a"),
  () => intents.relaySpokeTx(base, "1", "0x1", relayData),
];

/** Every client call, with every optional input filled in. */
const CALLS: Record<string, (() => Promise<unknown>)[]> = {
  [SODAX_SWAPS_BASE_URL]: [
    ...shared(SODAX_SWAPS_BASE_URL),
    () => intents.submitTx(SODAX_SWAPS_BASE_URL, { ...mined, intent, relayData: "0x" }),
    () => swaps.getQuote({ ...source, ...tokens, partnerFee }),
    () => swaps.buildIntent(swap),
    () => swaps.checkAllowance(swap),
    () => swaps.buildApprove(swap),
    () => swaps.buildCancel("a", intent),
  ],
  [SODAX_BRIDGE_BASE_URL]: [
    () => bridge.buildBridge(transfer),
    () => bridge.checkBridgeAllowance(transfer),
    () => bridge.buildBridgeApproval(transfer),
    () => bridge.submitBridgeTx({ ...mined, relayData }),
    () => bridge.getBridgeTxStatus("0x1", "a"),
  ],
  [SODAX_LEVERAGE_BASE_URL]: [
    ...shared(SODAX_LEVERAGE_BASE_URL),
    () => intents.submitTx(SODAX_LEVERAGE_BASE_URL, { ...mined, intent, relayData: "0x", operation: "deposit" }),
    () => leverage.getEffectiveApr("0x1"),
    () => leverage.getTotalAssets("0x1"),
    () => leverage.previewRedeem("0x1", 1n),
    () => leverage.previewWithdraw("0x1", 1n),
    () => leverage.getDepositQuote({ ...source, vault: "0x1", amount: 1n, partnerFee }),
    () => leverage.getWithdrawQuote({ ...tokens, vault: "0x1", srcChainKey: "a" }),
    () => leverage.buildDeposit(deposit),
    () => leverage.checkDepositAllowance(deposit),
    () => leverage.buildDepositApprove(deposit),
    () => leverage.buildWithdraw(withdraw),
  ],
};

// The bridge's bodies are mapped by the SDK.
beforeAll(() => initSodax());
afterEach(() => vi.unstubAllGlobals());

// An input left out of the record can go from the API unnoticed.
it.each(Object.keys(CALLS))("CALLED_ROUTES names every input sent to %s", async base => {
  const sent: Record<string, string[]> = {};
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const key = `${init?.method ?? "GET"} ${pathname.replace(/^\/v1/, "")}`;
    sent[key] = [...searchParams.keys(), ...Object.keys(body)].sort();
    return Response.json({}, { status: 400 });
  });

  await Promise.all(CALLS[base].map(send => send().catch(() => {})));

  const recorded = Object.entries(CALLED_ROUTES[base]).map(([key, inputs]) => [
    key,
    inputs.map(name => name.replace("?", "")).sort(),
  ]);
  expect(sent).toEqual(Object.fromEntries(recorded));
});
