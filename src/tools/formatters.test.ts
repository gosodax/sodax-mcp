import { describe, expect, it } from "vitest";
import { InputError, failedResult, failureOf } from "../services/toolFailure.js";
import { ResponseFormat } from "../types.js";
import { dataTool, formatAsMarkdown, formatLookup, formatResponse } from "./formatters.js";

describe("formatAsMarkdown tables", () => {
  it("keeps addresses and hashes whole", () => {
    const address = "0xdb7bda65c3a1c51d64dc4444e418684677334109";
    const txHash = `0x${"ab".repeat(32)}`;
    const md = formatAsMarkdown([{ address, txHash }]);
    expect(md).toContain(`| ${address} | ${txHash} |`);
  });

  it("marks a nested object it shortens", () => {
    const md = formatAsMarkdown([{ meta: { note: "x".repeat(40) } }]);
    expect(md).toContain(`| ${'{"note":"xxxxxxxxxxxxxxxxxxxxx'}… |`);
  });

  it("leaves a short nested object as it is", () => {
    expect(formatAsMarkdown([{ meta: { a: 1 } }])).toContain('| {"a":1} |');
  });

  // An agent read 20 of 85 swap tokens with no way to the rest.
  it("shows 20 rows and says how to get the rest", () => {
    const md = formatAsMarkdown(Array.from({ length: 85 }, (_, i) => ({ symbol: `T${i}` })));
    expect(md).toContain("| T19 |");
    expect(md).not.toContain("| T20 |");
    expect(md).toContain('... and 65 more items: call again with format "json" for all of them.');
  });
});

describe("dataTool", () => {
  it("answers with the text", async () => {
    const handler = dataTool(async ({ name }: { name: string }) => `hi ${name}`);
    expect(await handler({ name: "x" })).toEqual({ content: [{ type: "text", text: "hi x" }] });
  });

  it("turns a throw into the failed result", async () => {
    const error = new InputError("bad chain");
    const result = await dataTool(async () => {
      throw error;
    })({});
    expect(result).toEqual({ content: [{ type: "text", text: "Error: bad chain" }], isError: true });
    expect(result).toEqual(failedResult(error));
    expect(failureOf(result)).toEqual({ code: "INVALID_INPUT" });
  });
});

describe("formatLookup", () => {
  it("answers a lookup that found nothing with null as JSON and the sentence as Markdown", () => {
    expect(formatLookup(null, ResponseFormat.JSON, "## H\n\n", "Not found: x")).toBe("null");
    expect(formatLookup(null, ResponseFormat.MARKDOWN, "## H\n\n", "Not found: x")).toBe("Not found: x");
  });

  it("formats what it found under the header", () => {
    const data = { id: "x" };
    for (const format of [ResponseFormat.JSON, ResponseFormat.MARKDOWN]) {
      expect(formatLookup(data, format, "## H\n\n", "Not found: x")).toBe(formatResponse(data, format, "## H\n\n"));
    }
  });
});
