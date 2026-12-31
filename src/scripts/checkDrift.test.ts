import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const checkApiDrift = vi.hoisted(() =>
  vi.fn(
    async (): Promise<{ checked: boolean; hasDrift: boolean; hasBreaking: boolean; details?: string }> => ({
      checked: true,
      hasDrift: false,
      hasBreaking: false,
    }),
  ),
);
vi.mock("../services/apiDriftCheck.js", () => ({ checkApiDrift }));
const writeSync = vi.hoisted(() => vi.fn());
const appendFileSync = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async importOriginal => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  writeSync,
  appendFileSync,
}));

// CI sets it, and a test's made-up drift must not reach the run's real summary.
beforeEach(() => {
  vi.stubEnv("GITHUB_STEP_SUMMARY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  appendFileSync.mockReset();
});

describe("check:drift", () => {
  it("fails on a bad SODAX_ENV before checking anything", async () => {
    vi.stubEnv("SODAX_ENV", "staging");
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await expect(import("./checkDrift.js")).rejects.toThrow("SODAX_ENV must be one of");
    expect(checkApiDrift).not.toHaveBeenCalled();
  });

  it("prints the issues a line each and exits 1 on breaking drift", async () => {
    vi.resetModules();
    vi.stubEnv("SODAX_ENV", "production");
    checkApiDrift.mockResolvedValueOnce({
      checked: true,
      hasDrift: true,
      hasBreaking: true,
      details: "Param drift — 1 issue(s):\n  - GET /x: y",
    });
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await import("./checkDrift.js");
    expect(writeSync).toHaveBeenCalledWith(2, "Param drift — 1 issue(s):\n  - GET /x: y\n");
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("names the spec it couldn't read and exits 1", async () => {
    vi.resetModules();
    vi.stubEnv("SODAX_ENV", "production");
    const details = "https://api.test/v1/bridge/docs-json couldn't be read, so its called routes were not checked.";
    checkApiDrift.mockResolvedValueOnce({ checked: false, hasDrift: false, hasBreaking: false, details });
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await import("./checkDrift.js");
    expect(writeSync).toHaveBeenCalledWith(2, `${details}\n`);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("prints news and exits 0", async () => {
    vi.resetModules();
    vi.stubEnv("SODAX_ENV", "production");
    checkApiDrift.mockResolvedValueOnce({ checked: true, hasDrift: true, hasBreaking: false, details: "News\n  - x" });
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await import("./checkDrift.js");
    expect(writeSync).toHaveBeenCalledWith(2, "News\n  - x\n");
    expect(appendFileSync).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("adds the report to the CI run's summary", async () => {
    vi.resetModules();
    vi.stubEnv("SODAX_ENV", "production");
    vi.stubEnv("GITHUB_STEP_SUMMARY", "/ci/summary.md");
    checkApiDrift.mockResolvedValueOnce({ checked: true, hasDrift: true, hasBreaking: false, details: "News\n  - x" });
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await import("./checkDrift.js");
    expect(appendFileSync).toHaveBeenCalledWith("/ci/summary.md", "```\nNews\n  - x\n```\n");
  });

  it("exits 0 when the spec matches", async () => {
    vi.resetModules();
    vi.stubEnv("SODAX_ENV", "production");
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await import("./checkDrift.js");
    expect(exit).toHaveBeenCalledWith(0);
  });
});
