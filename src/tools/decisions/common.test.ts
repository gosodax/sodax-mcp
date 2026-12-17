import { describe, expect, it } from "vitest";
import type { EvmStep, NonEvmStep, StepTx } from "../../services/shared/sources/types.js";
import { SEND_BATCH, SIGN_NON_EVM_TX, sendStepsText } from "./common.js";

const TX = { to: "0x1", value: "0", data: "0x" } as StepTx;
const evm = (kind: EvmStep["kind"]): EvmStep => ({ kind, chainId: 42161, tx: TX });
const near = (kind: NonEvmStep["kind"]): NonEvmStep => ({ kind, chainKey: "near", chainType: "NEAR", tx: {} });
const ARBITRUM = { name: "Arbitrum" };
const NEAR = { name: "NEAR" };

describe("how a wallet sends a ready action's steps", () => {
  it("names a lone step by what it does, whichever product's", () => {
    expect(sendStepsText(ARBITRUM, [evm("swap")], { one: "swap", when: " before it expires" })).toBe(
      "Once they confirm, have their wallet on Arbitrum (chain id 42161) send the swap step before it expires.",
    );
    expect(sendStepsText(NEAR, [near("supply")], { one: "supply" })).toBe(
      `Once they confirm, have their NEAR wallet send the supply step: ${SIGN_NON_EVM_TX.NEAR}.`,
    );
  });

  it("sends several in order, each mined first, and offers the batch only where there is one", () => {
    const steps = [evm("approve"), evm("bridge")];
    expect(sendStepsText(ARBITRUM, steps, { one: "bridge", batch: true })).toBe(
      `Once they confirm, have their wallet on Arbitrum (chain id 42161) send the steps in order, each mined before the next${SEND_BATCH}.`,
    );
    expect(sendStepsText(ARBITRUM, steps, { one: "bridge" })).not.toContain(SEND_BATCH);
    expect(sendStepsText(NEAR, [near("register"), near("supply")], { one: "supply" })).toBe(
      `Once they confirm, have their NEAR wallet send the steps in order, each mined before the next. Each is ${SIGN_NON_EVM_TX.NEAR}.`,
    );
  });
});
