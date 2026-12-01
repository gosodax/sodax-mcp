import { describe, expect, it, vi } from "vitest";
import { checkSent } from "../../src/services/shared/sentTx.js";
import { initSodax } from "../../src/services/sodax.js";
import { follower } from "./follower.js";
import { runScenario } from "./harness.js";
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
