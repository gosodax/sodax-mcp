/**
 * Keeps the agent guidance true (the list is in `docs/kb/README.md`). `pnpm test` runs it on the repo, so a renamed
 * or deleted file, or a renamed test an invariant names, fails the PR that changed it.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

const AGENTS_MAX_BYTES = 6 * 1024;
const SHIM_MAX_LINES = 10;
// Counts and issue numbers read as current and aren't for long. `README.md#1-setup` is an anchor, not an issue.
const VOLATILE = [/\b\d+\s+(?:[\w-]+\s+){0,2}(?:chains|networks|tokens|tools)\b/i, /#\d+\b(?!-)/, /\bformerly\b/i];
// A cited path starts at one of these, or is a file at the root. Other tokens (`/mcp`, `@sodax/sdk`,
// `gosodax/sodax-sdks`) aren't paths in this repo. A bare name with an extension counts as a root file, so a
// deleted root file still fails; the KB README asks for paths from the root for everything else.
const ROOT_DIRS = new Set(["src", "scripts", "docs", ".github", ".husky"]);
const ROOT_FILE = /^(?:[\w.-]+\.(?:md|json|ya?ml|ts|mjs|js|sh)|Dockerfile)$/;
const NOT_A_PATH = /[*<>{}()=:,"'|]/;
const PR_OR_COMMIT = /PR#\d+|commit [0-9a-f]{7,40}/;
const INVARIANTS = "docs/kb/invariants.md";
const ENTRY_FILES = new Set([INVARIANTS, "docs/kb/traps.md"]);

/** The repo paths a Markdown file cites in code spans. */
export function citedPaths(markdown: string): string[] {
  const paths = new Set<string>();
  // Each word of a span on its own: a path inside a command goes stale as one alone does.
  for (const [, span] of markdown.matchAll(/`([^`]+)`/g)) {
    for (const token of span.split(/\s+/)) {
      // `src/index.ts:42` still names a file that must exist.
      const path = token.replace(/:\d+(?:-\d+)?$/, "");
      if (path === "" || NOT_A_PATH.test(path)) continue;
      const isPath = path.includes("/") ? ROOT_DIRS.has(path.split("/")[0]) : ROOT_FILE.test(path);
      if (isPath) paths.add(path);
    }
  }
  return [...paths];
}

function linkTargets(markdown: string): string[] {
  return [...markdown.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)]
    .map(([, target]) => target.split("#")[0])
    .filter(target => target !== "" && !/^[a-z]+:/i.test(target));
}

/** Test names an entry quotes, as in `("name", "other name")`. */
function quotedTestNames(entry: string): string[] {
  return [...entry.matchAll(/\(("[^"]*"(?:,\s*"[^"]*")*)\)/g)].flatMap(([, list]) =>
    [...list.matchAll(/"([^"]*)"/g)].map(([, name]) => name),
  );
}

/** What's wrong with the agent guidance under `root`; empty when nothing is. */
export function checkAgentDocs(root: string): string[] {
  const failures: string[] = [];
  const read = (path: string) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined);

  const agents = read("AGENTS.md");
  if (agents === undefined) failures.push("AGENTS.md is missing");
  else {
    const bytes = Buffer.byteLength(agents);
    if (bytes > AGENTS_MAX_BYTES) failures.push(`AGENTS.md is ${bytes} bytes; keep it under ${AGENTS_MAX_BYTES}`);
    for (const pattern of VOLATILE) {
      if (pattern.test(agents)) failures.push(`AGENTS.md has text that goes stale, matching ${pattern}`);
    }
  }

  const claude = read("CLAUDE.md");
  if (claude === undefined) failures.push("CLAUDE.md is missing");
  else {
    const lines = claude.trimEnd().split(/\r?\n/);
    if (lines[0] !== "@AGENTS.md") failures.push("CLAUDE.md must import AGENTS.md (`@AGENTS.md`) on its first line");
    if (lines.length > SHIM_MAX_LINES) failures.push(`CLAUDE.md is ${lines.length} lines; keep it a thin shim`);
  }

  const kbDir = join(root, "docs/kb");
  const kbFiles = existsSync(kbDir)
    ? readdirSync(kbDir, { recursive: true, encoding: "utf8" })
        .filter(name => name.endsWith(".md"))
        .map(name => `docs/kb/${name}`)
        .sort()
    : [];
  for (const file of ["AGENTS.md", ...kbFiles]) {
    const markdown = file === "AGENTS.md" ? agents : read(file);
    if (markdown === undefined) continue;
    for (const path of citedPaths(markdown)) {
      if (!existsSync(join(root, path))) failures.push(`${file} cites ${path}, which doesn't exist`);
    }
    for (const target of linkTargets(markdown)) {
      // GitHub resolves a leading `/` from the repo root.
      const resolved = target.startsWith("/") ? join(root, target) : join(root, dirname(file), target);
      if (!existsSync(resolved)) failures.push(`${file} links to ${target}, which doesn't exist`);
    }
    if (!ENTRY_FILES.has(file)) continue;
    // Every heading below the title starts an entry, so a `###` can't borrow its parent's citations.
    for (const entry of markdown.split(/^#{2,} /m).slice(1)) {
      const title = entry.split("\n")[0];
      const paths = citedPaths(entry);
      if (paths.length === 0 || !PR_OR_COMMIT.test(entry)) {
        failures.push(`${file}: "${title}" must cite a file and a PR or commit`);
        continue;
      }
      if (file !== INVARIANTS) continue;
      const testPaths = paths.filter(path => path.endsWith(".test.ts"));
      if (testPaths.length === 0) {
        failures.push(`${file}: "${title}" must name the test file that holds it`);
        continue;
      }
      // A missing test file is already reported above.
      const tests = testPaths.map(read).filter(test => test !== undefined);
      if (tests.length === 0) continue;
      for (const name of quotedTestNames(entry)) {
        if (!tests.some(test => test.includes(name))) {
          failures.push(`${file}: "${title}" names a test its test files don't have: "${name}"`);
        }
      }
    }
  }
  return failures;
}
