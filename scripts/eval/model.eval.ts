/**
 * `pnpm eval`: a real model as the agent, through the four scenarios. Needs a model API credential in the
 * environment (`ANTHROPIC_API_KEY`, or a profile from `ant auth login`); without one it is skipped. `EVAL_MODEL`
 * and `EVAL_EFFORT` pick the model and its effort, `EVAL_RUNS` how many times each scenario runs (default 1).
 * Every run costs model tokens. The results print as a table, for the pull request.
 */

import { afterAll, describe, expect, it, vi } from "vitest";
import { checkSent } from "../../src/services/shared/sentTx.js";
import { initSodax } from "../../src/services/sodax.js";
import { claude } from "./claude.js";
import { type Run, runScenario } from "./harness.js";
import { SCENARIOS } from "./scenarios.js";

vi.mock("../../src/services/shared/sentTx.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../../src/services/shared/sentTx.js")>()),
  checkSent: vi.fn(),
}));
// No chain and no oracle, as in contract.test.ts.
vi.mock("../../src/services/sodax.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../../src/services/sodax.js")>()),
  userHubWallet: async () => (await import("../../src/services/shared/__fixtures__/deposit.js")).CREATOR,
  blockNumber: async () => 1n,
}));
vi.mock("../../src/services/solver.js", () => ({
  getSolverOracle: async () => Promise.reject(new Error("no oracle")),
}));

const hasCredential = Boolean(
  process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE,
);
const RUNS = Math.max(1, Number(process.env.EVAL_RUNS) || 1);
const runs: Run[] = [];

// The hub took every deposit it ran: its calls ran and created the intent.
vi.mock("../../src/services/shared/hubTx.js", () => ({
  hookFailedIn: async () => false,
  createdIntentIn: async () => true,
  clearHubReceipts: () => undefined,
}));

await initSodax();

describe.skipIf(!hasCredential)("a model as the agent", () => {
  for (const scenario of SCENARIOS) {
    for (let n = 1; n <= RUNS; n++) {
      it(`${scenario.name} (run ${n})`, { timeout: 10 * 60_000 }, async () => {
        const run = await runScenario(claude(), scenario, vi.mocked(checkSent));
        runs.push(run);
        expect(run.violations).toEqual([]);
      });
    }
  }

  afterAll(() => {
    const rows = runs.map(
      run =>
        `| ${run.scenario} | ${run.model} | ${run.violations.length === 0 ? "pass" : "FAIL"} | ${run.calls.length} | ${run.sent.length} | ${run.userTurns} | ${run.violations.join("; ") || "-"} |`,
    );
    console.log(
      [
        "| Scenario | Model | Result | Tool calls | Wallet sends | Times the user was asked | What broke |",
        "|---|---|---|---|---|---|---|",
        ...rows,
      ].join("\n"),
    );
  });
});
