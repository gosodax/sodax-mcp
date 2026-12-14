import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { SWAP_HELP } from "../constants.js";
import { withAnalytics } from "../services/analytics.js";
import { logger } from "../services/logger.js";
import { runWithRequestContext } from "../services/requestContext.js";
import { clearAlerts } from "../services/shared/alerts.js";
import { ActionError } from "../services/shared/errors.js";
import { ask } from "../services/shared/recovery.js";
import { clearFailingSince, registerActionTool } from "./actionTool.js";
import { type Decision, done } from "./nextAction.js";

/**
 * A tool that takes one string, `value`, and runs `run` with it, wrapped as every served tool is; without
 * `analytics`, nothing gives the call a request id.
 */
async function callTool(
  value: string,
  run: () => Promise<never | (Record<string, unknown> & { status: string } & Decision)>,
  { analytics = true } = {},
) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  if (analytics) withAnalytics(server);
  // Non-empty annotations: the SDK reads an empty object here as a second input schema.
  registerActionTool(server, "sodax_swap_price", "A test tool.", { value: z.string() }, { readOnlyHint: true }, run);
  const client = await connect(server);
  // Listing first makes the client check each result against the tool's output schema, as an SDK client does.
  await client.listTools();
  const result = await client.callTool({ name: "sodax_swap_price", arguments: { value } });
  await client.close();
  return result;
}

async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

const callFailingTool = (error: unknown) =>
  callTool("x", async () => {
    throw error;
  });

/** A result that keeps the contract. */
const DONE = { status: "ok", ...done("Done.") };

let errors: MockInstance<(fields: Record<string, unknown>, msg?: string) => void>;

beforeEach(() => {
  clearAlerts();
  clearFailingSince();
  errors = vi.spyOn(logger, "error").mockImplementation(() => undefined);
});

/** The fields of each swap_error alert logged, none of the other error records. */
const alertFields = () =>
  errors.mock.calls
    .map(([fields]) => fields as { alert?: string; "error.type"?: string; "chain.key"?: string })
    .filter(fields => fields.alert === "swap_error");

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("registerActionTool", () => {
  it("returns an ActionError with its code, details and next step", async () => {
    const error = new ActionError("UNSUPPORTED_CHAIN", "No.", { explain: "It isn't one.", details: { hint: 1 } });
    const result = await callFailingTool(error);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      status: "error",
      error: { code: "UNSUPPORTED_CHAIN", message: "No.", hint: 1 },
      nextStep: `No. It isn't one. Calling again won't help: tell the user. ${SWAP_HELP}`,
      // It names no field to ask for again: the calls end here.
      nextAction: { type: "done" },
      terminal: true,
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it("carries the request's id on a result and a failure, with the text the instruction, then the same output as JSON", async () => {
    const results = await runWithRequestContext({ requestId: "req-1" }, () =>
      Promise.all([callTool("x", async () => DONE), callFailingTool(new ActionError("UPSTREAM_UNAVAILABLE", "Down."))]),
    );
    const [ok, failed] = results;
    expect(ok.structuredContent).toEqual({
      status: "ok",
      nextStep: "Done.",
      nextAction: { type: "done" },
      terminal: true,
      requestId: "req-1",
    });
    expect(failed.structuredContent).toMatchObject({ status: "error", requestId: "req-1" });
    for (const result of results) {
      const [{ text }, ...rest] = result.content as { type: string; text: string }[];
      expect(rest).toEqual([]);
      const { nextStep } = result.structuredContent as { nextStep: string };
      // The instruction first, for a model that reads only the text; then the whole result, after a blank line.
      expect(text.startsWith(`Next: ${nextStep}\n\n`)).toBe(true);
      expect(JSON.parse(text.slice(`Next: ${nextStep}\n\n`.length))).toEqual(result.structuredContent);
    }
    expect((ok.content as { text: string }[])[0].text).toBe(`Next: Done.\n\n${JSON.stringify(ok.structuredContent)}`);
  });

  it("carries no requestId when the call has none", async () => {
    const result = await callTool("x", async () => DONE, { analytics: false });
    expect(result.structuredContent).toEqual({
      status: "ok",
      nextStep: "Done.",
      nextAction: { type: "done" },
      terminal: true,
    });
  });

  // The SDK checks every result against the declared contract and replaces one that breaks it.
  // Caught before the SDK would swap it for text: a bug, logged and alerted as one, never retried.
  it("returns an output that breaks the contract as an INTERNAL failure that ends the calls", async () => {
    const result = await callTool("x", async () => ({ status: "ok", nextStep: "Done." }) as never);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      status: "error",
      error: { code: "INTERNAL", reason: "output_contract" },
      nextAction: { type: "done" },
      terminal: true,
    });
    expect(alertFields()).toEqual([expect.objectContaining({ "error.type": "INTERNAL" })]);
    // Its "Tool call" record is the bug: error level, with its class and stack.
    const records = errors.mock.calls.filter(([, msg]) => msg === "Tool call").map(([fields]) => fields);
    expect(records).toEqual([
      expect.objectContaining({
        "error.type": "INTERNAL",
        err: expect.objectContaining({ stack: expect.stringMatching(/^ {4}at /) }),
      }),
    ]);
  });

  it("returns a result JSON can't carry as the same INTERNAL failure, not the SDK's text", async () => {
    const result = await callTool("x", async () => ({ ...DONE, quoted: { amount: 1n } }) as never);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: "INTERNAL", reason: "output_contract" },
      nextAction: { type: "done" },
    });
  });

  it("declares the contract, loose beyond it, as the tool's output schema", async () => {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    registerActionTool(server, "sodax_swap_price", "A test tool.", {}, { readOnlyHint: true }, async () => DONE);
    const client = await connect(server);
    const { tools } = await client.listTools();
    await client.close();
    expect(tools[0].outputSchema).toMatchObject({
      type: "object",
      required: ["status", "nextAction", "terminal", "nextStep"],
      additionalProperties: true,
    });
  });

  it("points the user to the SODAX team on Discord on an INTERNAL failure only", async () => {
    for (const error of [new Error("bug"), new ActionError("INTERNAL", "Built something unrecognized.")]) {
      const { nextStep } = (await callFailingTool(error)).structuredContent as { nextStep: string };
      expect(nextStep).toContain("Call sodax_swap_price again in about 30 seconds");
      expect(nextStep.endsWith(SWAP_HELP)).toBe(true);
      expect(nextStep).toContain("https://www.sodax.com/discord");
    }
    const expected = await callFailingTool(new ActionError("UPSTREAM_UNAVAILABLE", "Down."));
    expect(JSON.stringify(expected.structuredContent)).not.toContain("discord");
  });

  it("never lets details overwrite the code or message", async () => {
    const error = new ActionError("UNSUPPORTED_CHAIN", "No.", { details: { code: 404, message: "spoof" } });
    const result = await callFailingTool(error);
    expect(result.structuredContent).toMatchObject({ error: { code: "UNSUPPORTED_CHAIN", message: "No." } });
  });

  it("gives each code a default next step, and a retry the same call with its arguments", async () => {
    // As its throw site declares it: the argument is asked for again, one the tool takes.
    const value = await callFailingTool(new ActionError("INVALID_AMOUNT", "No.", { recovery: ask("value") }));
    expect(value.structuredContent).toMatchObject({
      nextStep: expect.stringContaining("Ask the user for value"),
      nextAction: { type: "ask_user", answer: { fields: [{ name: "value" }] } },
    });
    // One it doesn't take ends the calls: the agent is never asked for what the tool would refuse.
    const amount = await callFailingTool(new ActionError("INVALID_AMOUNT", "No.", { recovery: ask("amount") }));
    expect(amount.structuredContent).toMatchObject({ nextAction: { type: "done" }, terminal: true });
    const down = await callFailingTool(new ActionError("UPSTREAM_UNAVAILABLE", "Down."));
    expect(down.structuredContent).toMatchObject({
      nextStep:
        "Down. Call sodax_swap_price again in about 30 seconds with the same arguments; this server says when to stop.",
      nextAction: { type: "call_tool", tool: "sodax_swap_price", args: { value: "x" }, afterSec: 30 },
      terminal: false,
    });
  });

  it("ends a call that keeps failing past its bound, by this server's clock, and starts over after a success", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const down = () => callFailingTool(new ActionError("UPSTREAM_UNAVAILABLE", "Down."));
      expect((await down()).structuredContent).toMatchObject({ terminal: false, nextAction: { type: "call_tool" } });
      vi.setSystemTime(Date.now() + 3 * 60_000);
      const over = (await down()).structuredContent as Decision;
      expect(over).toMatchObject({ terminal: true, nextAction: { type: "done" } });
      expect(over.nextStep).toBe(
        "Down. This call has kept failing for 3 minutes, so stop calling: tell the user the SODAX swap service is unavailable right now and to try again later.",
      );
      await callTool("x", async () => DONE);
      expect((await down()).structuredContent).toMatchObject({ terminal: false, nextAction: { type: "call_tool" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("still ends a call that comes back after the longest wait a failure may name", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const busy = () =>
        callFailingTool(new ActionError("RATE_LIMITED", "Busy.", { details: { retryAfterSec: 3600 } }));
      expect((await busy()).structuredContent).toMatchObject({ nextAction: { type: "call_tool", afterSec: 3600 } });
      vi.setSystemTime(Date.now() + 3600_000 + 1000);
      expect((await busy()).structuredContent).toMatchObject({ terminal: true, nextAction: { type: "done" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps one clock for a call whose failure changes code, so no code starts the wait over", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const fail = (code: "UPSTREAM_UNAVAILABLE" | "RATE_LIMITED") => callFailingTool(new ActionError(code, "No."));
      expect((await fail("UPSTREAM_UNAVAILABLE")).structuredContent).toMatchObject({ terminal: false });
      vi.setSystemTime(Date.now() + 2 * 60_000);
      expect((await fail("RATE_LIMITED")).structuredContent).toMatchObject({ terminal: false });
      vi.setSystemTime(Date.now() + 60_000);
      expect((await fail("UPSTREAM_UNAVAILABLE")).structuredContent).toMatchObject({
        terminal: true,
        nextAction: { type: "done" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("turns anything else into INTERNAL without leaking its message", async () => {
    const result = await callFailingTool(new Error("details that must stay server-side"));
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ status: "error", error: { code: "INTERNAL" } });
    expect(JSON.stringify(result)).not.toContain("must stay server-side");
  });

  it("refuses a secret before the tool runs, naming the field, never the value", async () => {
    const run = vi.fn();
    const phrase = `${"abandon ".repeat(11)}about`;
    const result = await callTool(phrase, run);
    expect(result.structuredContent).toMatchObject({ error: { code: "SECRET_REJECTED", field: "value" } });
    expect(run).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("abandon");
    expect(JSON.stringify(errors.mock.calls)).not.toContain("abandon");
  });

  it("logs an unexpected error once, as its Tool call: class and stack, never the message; and alerts once", async () => {
    await callFailingTool(new Error("request to https://rpc.example/KEY failed"));
    await callFailingTool(new Error("request to https://rpc.example/KEY failed"));
    const records = errors.mock.calls.filter(([, msg]) => msg === "Tool call").map(([fields]) => fields);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      "gen_ai.tool.name": "sodax_swap_price",
      "tool.outcome": "error",
      "error.type": "INTERNAL",
      err: { type: "Error", stack: expect.stringMatching(/^ {4}at /) },
    });
    // No second record for the same failure, and the message (an RPC URL here) in none.
    const others = errors.mock.calls.filter(
      ([fields, msg]) => msg !== "Tool call" && !(fields as { alert?: string }).alert,
    );
    expect(others).toEqual([]);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("rpc.example");
    const alerts = errors.mock.calls.filter(([fields]) => (fields as { alert?: string }).alert === "swap_error");
    expect(alerts).toHaveLength(1);
    expect(alerts[0][0]).toMatchObject({ "gen_ai.tool.name": "sodax_swap_price", "error.type": "INTERNAL" });
  });

  it("posts an unexpected error to Discord by its class only, never its message", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    await callFailingTool(new TypeError("details that must stay server-side, from https://rpc.example/KEY"));
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = String(fetch.mock.calls[0][1]?.body);
    expect(body).toContain("TypeError");
    expect(body).not.toContain("must stay server-side");
    expect(body).not.toContain("KEY");
  });

  it("alerts on a swap the service built wrong, but not on what the agent or an outage can fix", async () => {
    await callFailingTool(new ActionError("SWAP_MISMATCH", "Built a different swap."));
    await callFailingTool(new ActionError("RATE_LIMITED", "Slow down."));
    await callFailingTool(new ActionError("INVALID_ADDRESS", "Bad address."));
    const alerted = alertFields().map(fields => fields["error.type"]);
    expect(alerted).toEqual(["SWAP_MISMATCH"]);
  });

  it("keeps two different failures with the same code apart", async () => {
    await callFailingTool(new ActionError("SWAP_MISMATCH", "The config doesn't agree."));
    await callFailingTool(new ActionError("SWAP_MISMATCH", "Built a different swap."));
    await callFailingTool(new ActionError("SWAP_MISMATCH", "Built a different swap."));
    const reasons = errors.mock.calls.map(([fields]) => (fields as { reason?: string }).reason).filter(Boolean);
    expect(reasons).toEqual(["The config doesn't agree.", "Built a different swap."]);
  });

  it("alerts once per chain the failure names", async () => {
    for (const chainKey of ["sonic", "0xa4b1.arbitrum", "sonic"]) {
      await callFailingTool(new ActionError("SWAP_MISMATCH", "The config doesn't agree.", { details: { chainKey } }));
    }
    const chains = alertFields().map(fields => fields["chain.key"]);
    expect(chains).toEqual(["sonic", "0xa4b1.arbitrum"]);
  });
});
