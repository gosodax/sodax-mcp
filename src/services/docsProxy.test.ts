import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LISTED_TOOLS, docsMcp } from "../__fixtures__/docsMcp.js";

const notifyError = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./discord.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./discord.js")>()),
  notifyError,
}));

let upstream: ReturnType<typeof docsMcp>["state"];

// The probe's state lives in the module: each test imports it afresh.
beforeEach(() => {
  vi.resetModules();
  const fake = docsMcp();
  upstream = fake.state;
  vi.spyOn(globalThis, "fetch").mockImplementation(fake.fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  notifyError.mockClear();
});

describe("callDocsTool", () => {
  it("refuses to call a non-allowlisted upstream tool", async () => {
    const { callDocsTool } = await import("./docsProxy.js");
    const result = await callDocsTool("submit_feedback", { message: "x" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Unknown docs tool");
    expect(upstream.calls).toEqual({});
  });

  it("names an HTTP refusal from the docs server as its endpoint gone, a SODAX-side failure", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 405 }));
    const { callDocsTool } = await import("./docsProxy.js");
    const { failureOf } = await import("./toolFailure.js");
    const result = await callDocsTool("search_sodax_docs", { query: "x" });

    expect(result.isError).toBe(true);
    expect(failureOf(result)).toEqual({ code: "DOCS_UNAVAILABLE" });
  });
});

describe("probeDocs", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });

  it("is up when docs.sodax.com lists both served tools", async () => {
    const { docsHealth, probeDocs } = await import("./docsProxy.js");

    expect(await probeDocs()).toEqual({ up: true, fresh: true });
    expect(docsHealth()).toEqual({ healthy: true, toolCount: 2 });
  });

  it("reports unhealthy before any probe", async () => {
    const { docsHealth } = await import("./docsProxy.js");

    expect(docsHealth().healthy).toBe(false);
  });

  it("is down when docs.sodax.com lists only a tool it doesn't serve", async () => {
    upstream.tools = LISTED_TOOLS.filter(tool => tool.name === "submit_feedback");
    const { docsHealth, probeDocs } = await import("./docsProxy.js");

    expect(await probeDocs()).toEqual({ up: false, fresh: true });
    expect(docsHealth().healthy).toBe(false);
  });

  it("is down when docs.sodax.com doesn't answer", async () => {
    upstream.down = true;
    const { docsHealth, probeDocs } = await import("./docsProxy.js");

    expect(await probeDocs()).toEqual({ up: false, fresh: true });
    expect(docsHealth().healthy).toBe(false);
  });

  it("reuses the last minute's probe, then probes again", async () => {
    const { probeDocs } = await import("./docsProxy.js");

    await probeDocs();
    expect(await probeDocs()).toEqual({ up: true, fresh: false });
    expect(upstream.calls["tools/list"]).toBe(1);

    vi.advanceTimersByTime(61_000);
    expect(await probeDocs()).toEqual({ up: true, fresh: true });
    expect(upstream.calls["tools/list"]).toBe(2);
  });

  it("shares one probe between concurrent callers", async () => {
    const { probeDocs } = await import("./docsProxy.js");

    await Promise.all([probeDocs(), probeDocs(), probeDocs()]);

    expect(upstream.calls["tools/list"]).toBe(1);
  });

  it("keeps a newer answer from being overwritten by an older probe that settles later", async () => {
    const { docsHealth, probeDocs } = await import("./docsProxy.js");
    let failSlow: (error: Error) => void = () => {};
    upstream.hang = new Promise((_, reject) => {
      failSlow = reject;
    });
    const slow = probeDocs();
    await vi.waitFor(() => expect(upstream.calls["tools/list"]).toBe(1));

    upstream.hang = undefined;
    vi.advanceTimersByTime(61_000);
    expect(await probeDocs()).toEqual({ up: true, fresh: true });
    failSlow(new Error("timeout"));

    expect(await slow).toEqual({ up: false, fresh: true });
    expect(docsHealth().healthy).toBe(true);
  });
});

describe("watchDocs", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval"] });
  });

  it("probes at once and every 10 minutes, with no alert while docs.sodax.com is up", async () => {
    const { docsHealth, watchDocs } = await import("./docsProxy.js");

    watchDocs();
    await vi.waitFor(() => expect(docsHealth().healthy).toBe(true));
    expect(upstream.calls["tools/list"]).toBe(1);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await vi.waitFor(() => expect(upstream.calls["tools/list"]).toBe(2));
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("alerts once when docs.sodax.com is down at start", async () => {
    upstream.down = true;
    const { watchDocs } = await import("./docsProxy.js");

    watchDocs();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1));
    expect(notifyError).toHaveBeenCalledWith(
      "SDK docs proxy unavailable at startup",
      expect.stringContaining("docs.sodax.com"),
    );

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await vi.waitFor(() => expect(upstream.calls["tools/list"]).toBe(2));
    expect(notifyError).toHaveBeenCalledTimes(1);
  });
});
