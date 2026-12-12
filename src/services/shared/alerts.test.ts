import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { callerKeyHash, setFallbackRequestContext } from "../requestContext.js";
import { type AlertKind, alertOperator, clearAlerts } from "./alerts.js";

const TX = `0x${"a".repeat(64)}`;
const FIELDS = { product: "swap", chainKey: "0xa4b1.arbitrum", txHash: TX, id: "q-1" } as const;
const TOOL_ERROR = { tool: "sodax_swap_prepare", code: "INTERNAL" };

beforeEach(() => {
  clearAlerts();
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  setFallbackRequestContext({});
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("alertOperator", () => {
  it("posts once a day per kind and tx", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    vi.useFakeTimers({ now: Date.parse("2026-10-26T12:00:00Z"), toFake: ["Date"] });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));

    alertOperator("submit_refused", FIELDS);
    alertOperator("submit_refused", FIELDS);
    alertOperator("swap_error", TOOL_ERROR);
    expect(fetch).toHaveBeenCalledTimes(2);
    const body = String(fetch.mock.calls[0][1]?.body);
    expect(body).toContain(TX);

    vi.setSystemTime(Date.parse("2026-10-27T12:00:01Z"));
    alertOperator("submit_refused", FIELDS);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("names the caller by a short hash of their key, never the key", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    setFallbackRequestContext({ apiKey: "sodax_secret_key" });
    alertOperator("submit_refused", FIELDS);
    const keyHash = callerKeyHash().slice(0, 12);
    // The log uses the Tool call record's 16 characters, so the two join; Discord shows 12.
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ "caller.key_hash": callerKeyHash().slice(0, 16) }),
      expect.any(String),
    );
    const body = String(fetch.mock.calls[0][1]?.body);
    expect(body).toContain(keyHash);
    expect(body).not.toContain(callerKeyHash());
    expect(body).not.toContain("sodax_secret_key");
  });

  it("posts at most 5 refused submits an hour, and 5 tool errors, logs the rest, and counts them when the hour ends", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    vi.useFakeTimers({ now: Date.parse("2026-10-26T12:00:00Z"), toFake: ["Date", "setTimeout", "clearTimeout"] });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const flood = (kind: AlertKind, from: number, count: number) => {
      for (let i = from; i < from + count; i++) {
        alertOperator(
          kind,
          kind === "submit_refused" ? { ...FIELDS, txHash: `0x${i}` } : { ...TOOL_ERROR, reason: `r${i}` },
        );
      }
    };

    // Refused submits can't hold back the alerts on tool errors.
    flood("submit_refused", 0, 25);
    expect(fetch).toHaveBeenCalledTimes(5);
    flood("swap_error", 0, 25);
    expect(fetch).toHaveBeenCalledTimes(10);
    expect(logger.error).toHaveBeenCalledTimes(50);

    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(fetch).toHaveBeenCalledTimes(11);
    expect(String(fetch.mock.calls[10][1]?.body)).toContain("40 more swap and bridge alerts in the last hour");

    flood("submit_refused", 100, 1);
    expect(fetch).toHaveBeenCalledTimes(12);
  });

  it("lists the alerts the cap held back, tx hashes included, in the post that ends the hour", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    vi.useFakeTimers({ now: Date.parse("2026-10-26T12:00:00Z"), toFake: ["Date", "setTimeout", "clearTimeout"] });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const results = Array.from({ length: 6 }, (_, i) =>
      alertOperator("submit_refused", { ...FIELDS, txHash: `0x${i}` }),
    );
    expect(fetch).toHaveBeenCalledTimes(5);
    // Held for the hour's post: not posted yet.
    expect(await Promise.all(results)).toEqual([true, true, true, true, true, false]);

    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(String(fetch.mock.calls[5][1]?.body)).toContain("submit_refused · swap · 0xa4b1.arbitrum · 0x5 · q-1");
    // Held is reported: the same alert isn't posted again the same day.
    alertOperator("submit_refused", { ...FIELDS, txHash: "0x5" });
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it("lists a held tool error by tool, code and reason, with no URL in it", () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    vi.useFakeTimers({ now: Date.parse("2026-10-26T12:00:00Z"), toFake: ["Date", "setTimeout", "clearTimeout"] });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    for (let i = 0; i < 5; i++)
      alertOperator("swap_error", { tool: "sodax_swap_prepare", code: "INTERNAL", reason: `r${i}` });
    const slip = "TypeError at https://rpc.example/secret-key";
    alertOperator("swap_error", {
      tool: "sodax_swap_submit_and_track",
      code: "INTERNAL",
      reason: slip,
      chainKey: "sonic",
    });

    vi.advanceTimersByTime(60 * 60 * 1000);
    const post = String(fetch.mock.calls.at(-1)?.[1]?.body);
    expect(post).toContain("swap_error · sodax_swap_submit_and_track · INTERNAL · TypeError at");
    expect(post).not.toContain("secret-key");
  });

  it("keeps posting tool errors after refused submits fill their cap, and says which were posted", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    vi.useFakeTimers({ now: Date.parse("2026-10-26T12:00:00Z"), toFake: ["Date", "setTimeout", "clearTimeout"] });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const results = Array.from({ length: 30 }, (_, i) =>
      alertOperator("submit_refused", { ...FIELDS, txHash: `0x${i}` }),
    );
    expect((await Promise.all(results)).filter(Boolean)).toHaveLength(5);

    expect(await alertOperator("bridge_error", TOOL_ERROR)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(String(fetch.mock.calls[5][1]?.body)).toContain("Bridge tool error");
  });

  it("counts an alert that reached only the log once, and keeps saying so when it comes again", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    vi.useFakeTimers({ now: Date.parse("2026-10-26T12:00:00Z"), toFake: ["Date", "setTimeout", "clearTimeout"] });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    for (let i = 0; i < 17; i++) alertOperator("submit_refused", { ...FIELDS, txHash: `0x${i}` });
    const dropped = { ...FIELDS, txHash: "0xdropped" };
    for (let i = 0; i < 5; i++) expect(await alertOperator("submit_refused", dropped)).toBe(false);
    expect(logger.error).toHaveBeenCalledTimes(18);

    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(String(fetch.mock.calls.at(-1)?.[1]?.body)).toContain("13 more swap and bridge alerts");
    // A new hour, a new budget: tried again.
    expect(await alertOperator("submit_refused", dropped)).toBe(true);
  });

  it("says it alerted only once Discord took the post, and tries one it refused again after the hour", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    vi.useFakeTimers({ now: Date.parse("2026-10-26T12:00:00Z"), toFake: ["Date"] });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 500 }));
    expect(await alertOperator("submit_refused", FIELDS)).toBe(false);
    // The same alert within the hour answers as the first did, without posting again.
    expect(await alertOperator("submit_refused", FIELDS)).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);

    fetch.mockResolvedValue(new Response(null, { status: 204 }));
    vi.setSystemTime(Date.parse("2026-10-26T13:00:01Z"));
    expect(await alertOperator("submit_refused", FIELDS)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("answers a repeat sent while the first is still posting as that post does", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const both = await Promise.all([alertOperator("submit_refused", FIELDS), alertOperator("submit_refused", FIELDS)]);
    expect(both).toEqual([true, true]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("gives tool errors their own hourly budget, so they and the refused submits can't crowd each other out", () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    for (let i = 0; i < 20; i++) alertOperator("submit_refused", { ...FIELDS, txHash: `0x${i}` });
    expect(fetch).toHaveBeenCalledTimes(5);
    alertOperator("swap_error", TOOL_ERROR);
    expect(fetch).toHaveBeenCalledTimes(6);
    for (const reason of ["a", "b", "c", "d", "e"]) {
      alertOperator("swap_error", { ...TOOL_ERROR, reason });
    }
    // Four more fill the budget of 5; the fifth is held for the hourly post.
    expect(fetch).toHaveBeenCalledTimes(10);
  });

  it.each(["swap_error", "bridge_error", "leverage_error"] as const)(
    "takes a %s from the tools' budget, never the sent transactions'",
    kind => {
      vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
      const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
      for (let i = 0; i < 5; i++) alertOperator("funds_stuck", { ...FIELDS, txHash: `0x${i}` });
      expect(fetch).toHaveBeenCalledTimes(5);
      alertOperator(kind, TOOL_ERROR);
      expect(fetch).toHaveBeenCalledTimes(6);
    },
  );

  it("treats one refused transaction as one alert whatever id comes with it, and a tool error per tool and code", () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    alertOperator("submit_refused", FIELDS);
    alertOperator("submit_refused", { ...FIELDS, id: "q-2" });
    alertOperator("swap_error", TOOL_ERROR);
    alertOperator("swap_error", TOOL_ERROR);
    alertOperator("swap_error", { tool: "sodax_swap_submit_and_track", code: "INTERNAL" });
    expect(vi.mocked(logger.error)).toHaveBeenCalledTimes(3);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps a tool error on one chain apart from the same on another", () => {
    alertOperator("swap_error", { tool: "sodax_swap_prepare", code: "SWAP_MISMATCH", reason: "r", chainKey: "sonic" });
    alertOperator("swap_error", { tool: "sodax_swap_prepare", code: "SWAP_MISMATCH", reason: "r", chainKey: "hyper" });
    expect(vi.mocked(logger.error)).toHaveBeenCalledTimes(2);
  });

  it("posts field values without URLs and capped in length", () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    alertOperator("swap_error", {
      tool: "sodax_swap_prepare",
      reason: `from https://rpc.example/KEY ${"x".repeat(2000)}`,
    });
    const { embeds } = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    const reason = embeds[0].fields.find((field: { name: string }) => field.name === "reason").value;
    expect(reason).toMatch(/^from <url> x+…$/);
    expect(reason.length).toBeLessThanOrEqual(256);
  });

  it("alerts a transaction the hub refused once, under its own title and from the submits' budget", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.example/webhook");
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const refused = { ...FIELDS, product: "moneyMarket", reason: "no pool event for the supply" } as const;
    expect(await alertOperator("hub_refused", refused)).toBe(true);
    // Whatever id it's tracked under, as a refused submit.
    expect(await alertOperator("hub_refused", { ...refused, id: "a-2" })).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const { embeds } = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(embeds[0].title).toContain("the lending pool did not do it");
    expect(embeds[0].title).toContain("user's hub wallet");
    // Not the same alert as a refused submit of that transaction.
    await alertOperator("submit_refused", FIELDS);
    expect(fetch).toHaveBeenCalledTimes(2);
    // Four more spend the hour's five for sent transactions; the next is held, by its kind.
    for (let i = 0; i < 3; i++) await alertOperator("submit_refused", { ...FIELDS, txHash: `0x${i}` });
    expect(await alertOperator("hub_refused", { ...refused, txHash: "0x9" })).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(5);
    // A tool error still posts: its budget is apart.
    await alertOperator("swap_error", TOOL_ERROR);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it("only logs without a webhook, once a day, and says it alerted no one", async () => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", "");
    vi.useFakeTimers({ now: Date.parse("2026-10-26T12:00:00Z"), toFake: ["Date"] });
    const fetch = vi.spyOn(globalThis, "fetch");
    expect(await alertOperator("submit_refused", { ...FIELDS, reason: "submitted with other data" })).toBe(false);
    vi.setSystemTime(Date.parse("2026-10-26T13:00:01Z"));
    expect(await alertOperator("submit_refused", { ...FIELDS, reason: "submitted with other data" })).toBe(false);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ alert: "submit_refused", "tx.hash": TX, reason: "submitted with other data" }),
      expect.any(String),
    );
  });
});
