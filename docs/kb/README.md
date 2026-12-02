# Knowledge base

Written for agents, useful to people. It holds what the code can't say: the rules a change must not break, and the incidents that taught them.

| File | What it is |
|---|---|
| [invariants.md](invariants.md) | General rules, each a prohibition with the file and test that hold it. Read it before changing code. |
| [traps.md](traps.md) | Specific incidents: what looked correct and wasn't, and what it cost. Grep it for each file you change. |

## Rules

1. Every entry cites a file, and a PR or commit. An invariant also names the test that holds it.
2. Traps and invariants only. Never restate the code: it says it better and stays current.
3. An entry ships in the same PR as the fix that taught it.
4. A wrong entry is worse than a missing one. Fix it in the PR that notices it, and say so in the description.

## Format

One heading per entry. Cite files by their path from the repo root: a bare file name in backticks reads as a file at the root.

- **Trap:** `## <the lesson as a sentence>`, then `**Files:**` with the paths, `**Source:** PR#123` (or `commit <sha>`), and a paragraph on what happened, why it looked correct, what it cost and what now prevents it.
- **Invariant:** `## <area>`, a bold prohibition, a paragraph of why, then one line: the files, the test file with the test names in parentheses and quotes, and `PR#123`.

`pnpm test` runs `scripts/checkAgentDocs.ts`, which fails when a path cited here or in `AGENTS.md` no longer exists, a relative link breaks, an entry cites no file or no PR or commit, `CLAUDE.md` stops importing `AGENTS.md`, or `AGENTS.md` outgrows its budget or picks up counts and issue numbers.

## Provenance

Seeded on 2026-11-30 from the `fix` commits on `development` whose bodies explain a cost, and from the review fixes recorded in the first swap tool PRs.
