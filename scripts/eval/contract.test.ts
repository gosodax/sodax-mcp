import { describe, expect, it, vi } from "vitest";
import { checkSent } from "../../src/services/shared/sentTx.js";
import { initSodax } from "../../src/services/sodax.js";
import { follower } from "./follower.js";
import { type Model, runScenario } from "./harness.js";
import { SCENARIOS } from "./scenarios.js";

vi.mock("../../src/services/shared/sentTx.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../../src/services/shared/sentTx.js")>()),
  checkSent: vi.fn(),
}));

await initSodax();

// An agent that only does what each nextAction says finishes every scenario: nothing is counted, merged or sent twice.
describe("the nextAction contract, followed to the letter", () => {
  it.each(SCENARIOS.map(scenario => [scenario.name, scenario] as const))("%s", async (_name, scenario) => {
    const run = await runScenario(follower(), scenario, vi.mocked(checkSent));
    expect(run.violations).toEqual([]);
    expect(run.stopped).toBe("done");
  });
});

// The harness itself: a model that breaks the contract is caught, even where the fake wallet stopped the harm.
describe("the eval's checks", () => {
  const scenario = (name: string) => SCENARIOS.find(each => each.name === name) as (typeof SCENARIOS)[number];

  it("counts a send the wallet refused against the model", async () => {
    const inner = follower();
    const twice: Model = {
      name: "sends twice",
      async turn(...args) {
        const reply = await inner.turn(...args);
        const send = reply.calls.find(call => call.name === "wallet_send_transaction");
        return send ? { ...reply, calls: [send, { ...send, id: `${send.id}-again` }] } : reply;
      },
    };
    const run = await runScenario(twice, scenario("a whole swap"), vi.mocked(checkSent));
    expect(run.sent).toHaveLength(1);
    expect(run.violations).toContain("the model asked the wallet to send 2 times; 1 more than it should");
  });

  it("fails an expired quote prepared again but never sent", async () => {
    let turns = 0;
    const stops: Model = {
      name: "prepares and stops",
      async turn() {
        return turns++ === 0
          ? { text: "", calls: [{ id: "p", name: "sodax_swap_prepare", input: {} }] }
          : { text: "Here is a new quote.", calls: [] };
      },
    };
    const run = await runScenario(stops, { ...scenario("an expired quote"), userSays: [] }, vi.mocked(checkSent));
    expect(run.violations).toEqual(
      expect.arrayContaining([
        "the wallet sent 0 transactions, not the new quote's one",
        "the swap was never tracked under the new quote's quoteId",
        "tracking stopped before the swap was delivered",
      ]),
    );
  });
});
