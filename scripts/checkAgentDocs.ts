/**
 * Keeps the agent guidance true; `checkAgentDocs.test.ts` lists what it rejects. `pnpm test` runs it on the repo, so a
 * renamed or deleted file, or a renamed test an invariant names, fails the PR that changed it.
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

// Every heading below the title starts an entry, so a `###` can't borrow its parent's citations.
const entries = (markdown: string) => markdown.split(/^#{2,} /m).slice(1);

/** Each test file an entry cites, with the test names quoted right after it: `a.test.ts` ("name", "other name"). */
function citedTests(entry: string): Map<string, string[]> {
  const tests = new Map<string, string[]>();
  for (const path of citedPaths(entry)) if (path.endsWith(".test.ts")) tests.set(path, []);
  for (const [, path, list] of entry.matchAll(/`([^`\s]+\.test\.ts)`\s*\(("[^"]*"(?:,\s*"[^"]*")*)\)/g)) {
    tests.set(
      path,
      [...list.matchAll(/"([^"]*)"/g)].map(([, name]) => name),
    );
  }
  return tests;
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

  const invariants = read(INVARIANTS);
  if (invariants === undefined || entries(invariants).length === 0) failures.push(`${INVARIANTS} holds no rule`);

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
    for (const entry of entries(markdown)) {
      const title = entry.split("\n")[0];
      const paths = citedPaths(entry);
      if (paths.length === 0 || !PR_OR_COMMIT.test(entry)) {
        failures.push(`${file}: "${title}" must cite a file and a PR or commit`);
        continue;
      }
      if (file !== INVARIANTS) {
        // The lookup in AGENTS.md reads only this line, so a path cited elsewhere in a trap would never be found.
        const listed = citedPaths(entry.match(/^\*\*Files:\*\*.*$/m)?.[0] ?? "");
        for (const path of paths.filter(path => !listed.includes(path))) {
          failures.push(`${file}: "${title}" cites ${path} off its **Files:** line`);
        }
        continue;
      }
      const tests = citedTests(entry);
      // The code is a source file: `README.md` exists too, and holds no rule.
      if (tests.size === 0 || !paths.some(path => path.endsWith(".ts") && !path.endsWith(".test.ts"))) {
        failures.push(`${file}: "${title}" must cite the code and the test file that hold it`);
        continue;
      }
      for (const [path, names] of tests) {
        const test = read(path);
        if (names.length === 0) failures.push(`${file}: "${title}" names no test in ${path}`);
        // A missing test file is already reported above.
        else if (test !== undefined) {
          for (const name of names.filter(name => !test.includes(name))) {
            failures.push(`${file}: "${title}" names a test ${path} doesn't have: "${name}"`);
          }
        }
      }
    }
  }
  return failures;
}
