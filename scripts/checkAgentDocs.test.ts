import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkAgentDocs, citedPaths } from "./checkAgentDocs.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const VALID: Record<string, string> = {
  "AGENTS.md": "# AGENTS.md\n\nRead `docs/kb/invariants.md` and `README.md`. The server starts at `src/index.ts`.\n",
  "CLAUDE.md": "@AGENTS.md\n",
  "README.md": "# Readme\n",
  "src/index.ts": "",
  "src/index.test.ts": 'it("serves", () => {});\n',
  "docs/kb/invariants.md":
    '# Invariants\n\n## Area\n\n**Never X.** Why.\n`src/index.ts` · `src/index.test.ts` ("serves") · PR#1\n',
  "docs/kb/traps.md":
    "# Traps\n\nSee [invariants](invariants.md).\n\n## X looked right\n\n**Files:** `src/index.ts`\n**Source:** PR#1\n\nWhat it cost.\n",
};

let root: string | undefined;

function repo(overrides: Record<string, string | null> = {}): string {
  root = mkdtempSync(join(tmpdir(), "agent-docs-"));
  for (const [path, content] of Object.entries({ ...VALID, ...overrides })) {
    if (content === null) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("checkAgentDocs", () => {
  it("passes on this repo", () => {
    expect(checkAgentDocs(REPO_ROOT)).toEqual([]);
  });

  it("passes a complete guide", () => {
    expect(checkAgentDocs(repo())).toEqual([]);
  });

  it("fails on a path cited in AGENTS.md or the KB that doesn't exist", () => {
    const failures = checkAgentDocs(repo({ "src/index.ts": null }));
    expect(failures).toEqual([
      "AGENTS.md cites src/index.ts, which doesn't exist",
      "docs/kb/invariants.md cites src/index.ts, which doesn't exist",
      "docs/kb/traps.md cites src/index.ts, which doesn't exist",
    ]);
  });

  it("fails on a path inside a command", () => {
    const agents = "# AGENTS.md\n\nRun `pnpm test scripts/gone.test.ts`.\n";
    expect(checkAgentDocs(repo({ "AGENTS.md": agents }))).toEqual([
      "AGENTS.md cites scripts/gone.test.ts, which doesn't exist",
    ]);
  });

  it("resolves relative links from the file and root-relative ones from the repo, titled or not", () => {
    const traps = `${VALID["docs/kb/traps.md"]}[a](/src/index.ts) [b](gone.md "title") [c](/gone.ts)\n`;
    expect(checkAgentDocs(repo({ "docs/kb/traps.md": traps }))).toEqual([
      "docs/kb/traps.md links to gone.md, which doesn't exist",
      "docs/kb/traps.md links to /gone.ts, which doesn't exist",
    ]);
  });

  it.each([
    ["missing", null, "CLAUDE.md is missing"],
    [
      "without the import",
      "# Claude\n@AGENTS.md\n",
      "CLAUDE.md must import AGENTS.md (`@AGENTS.md`) on its first line",
    ],
    ["grown past a shim", `@AGENTS.md\n${"note\n".repeat(10)}`, "CLAUDE.md is 11 lines; keep it a thin shim"],
  ])("fails on a CLAUDE.md %s", (_, content, failure) => {
    expect(checkAgentDocs(repo({ "CLAUDE.md": content }))).toEqual([failure]);
  });

  it.each(["Serves 20 chains.", "Has 30 builder tools.", "Added in #152.", "formerly builders-sodax-mcp-server"])(
    "fails on an AGENTS.md that says %j",
    text => {
      const failures = checkAgentDocs(repo({ "AGENTS.md": `# AGENTS.md\n\n${text}\n` }));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(/^AGENTS.md has text that goes stale/);
    },
  );

  it("takes a section link in AGENTS.md for an anchor, not an issue number", () => {
    const agents = "# AGENTS.md\n\nSee [setup](README.md#1-setup).\n";
    expect(checkAgentDocs(repo({ "AGENTS.md": agents }))).toEqual([]);
  });

  it("fails on an AGENTS.md over its size budget", () => {
    expect(checkAgentDocs(repo({ "AGENTS.md": "x".repeat(7000) }))).toEqual([
      "AGENTS.md is 7000 bytes; keep it under 6144",
    ]);
  });

  it("fails on an entry, a ### one included, that cites no file, or no PR or commit", () => {
    const traps = [
      "# Traps",
      "## No file\n\n**Files:** none\n**Source:** PR#1",
      "## No source\n\n**Files:** `src/index.ts`\n**Source:** a chat",
      "### Nested\n\nBorrows nothing.",
      "## Commit\n\n**Files:** `src/index.ts`\n**Source:** commit f7885cf",
    ].join("\n\n");
    const failures = checkAgentDocs(
      repo({
        "docs/kb/traps.md": traps,
        "docs/kb/invariants.md": "# Invariants\n\n## Area\n\n**Never X.** Because.\n",
      }),
    );
    expect(failures).toEqual([
      `docs/kb/invariants.md: "Area" must cite a file and a PR or commit`,
      `docs/kb/traps.md: "No file" must cite a file and a PR or commit`,
      `docs/kb/traps.md: "No source" must cite a file and a PR or commit`,
      `docs/kb/traps.md: "Nested" must cite a file and a PR or commit`,
    ]);
  });

  it("fails on an invariant that names no test file, or a test its test files don't have", () => {
    const invariants = [
      "# Invariants",
      "## Untested\n\n**Never X.**\n`src/index.ts` · PR#1",
      '## Renamed\n\n**Never Y.**\n`src/index.ts` · `src/index.test.ts` ("serves", "served once") · PR#1',
    ].join("\n\n");
    expect(checkAgentDocs(repo({ "docs/kb/invariants.md": invariants }))).toEqual([
      `docs/kb/invariants.md: "Untested" must name the test file that holds it`,
      `docs/kb/invariants.md: "Renamed" names a test its test files don't have: "served once"`,
    ]);
  });
});

describe("citedPaths", () => {
  it("takes paths under a top-level directory and files at the root", () => {
    const markdown =
      "`src/tools/` `docs/kb/traps.md` `.github/workflows/ci.yml` `.husky/pre-commit` `server.json` `Dockerfile`";
    expect(citedPaths(markdown)).toEqual([
      "src/tools/",
      "docs/kb/traps.md",
      ".github/workflows/ci.yml",
      ".husky/pre-commit",
      "server.json",
      "Dockerfile",
    ]);
  });

  it("checks the file behind a line reference, and each path in a command", () => {
    expect(citedPaths("`src/index.ts:42` `src/server.ts:10-20` `rg -n '<path>' docs/kb/traps.md`")).toEqual([
      "src/index.ts",
      "src/server.ts",
      "docs/kb/traps.md",
    ]);
  });

  it("skips routes, packages, other repos, globs, code and bare words", () => {
    const markdown =
      "`/mcp` `@sodax/sdk` `gosodax/sodax-sdks` `feat/*` `McpServer.connect()` `0xa86a.avax` `offset: 0` `pnpm install --prod` `GET /sse` `status`";
    expect(citedPaths(markdown)).toEqual([]);
  });
});
