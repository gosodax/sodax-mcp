# Knowledge base

Written for agents, useful to people. It holds what the code can't say: the rules a change must not break, and the incidents that taught them.

| File | What it is |
|---|---|
| [invariants.md](invariants.md) | General rules, each a prohibition with the code and tests that hold it. Read it before changing code. |
| [traps.md](traps.md) | Specific incidents: what looked correct and wasn't, and what it cost. Read the entries whose `**Files:**` line names a file you change. |

## Rules

1. Every entry cites a file, and a PR or commit. An invariant also names the code and the tests that hold it.
2. Traps and invariants only. Never restate the code: it says it better and stays current.
3. An entry ships in the same PR as the fix that taught it. Extend an entry that teaches the same lesson rather than adding one per incident.
4. A wrong entry is worse than a missing one. Fix or retire it in the PR that changes the behaviour, and say so in the description. When a change alters what a cited test asserts, reread the entry: the check catches a renamed path or test, not a reversed rule.

## Format

One heading per entry. Cite files by their path from the repo root: a bare file name in backticks reads as a file at the root.

- **Trap:** `## <the lesson as a sentence>`, then `**Files:**` with every path the entry cites, on one line, `**Source:** PR#123` (or `commit <sha>`), and a paragraph on what happened, why it looked correct, what it cost and what now prevents it.
- **Invariant:** `## <area>`, a bold prohibition and its why, then one line: the code, each test file with the test names in parentheses and quotes, and `PR#123`.

`pnpm test` runs `scripts/checkAgentDocs.ts` on this folder, `AGENTS.md` and `CLAUDE.md`. What it rejects is listed by the tests in `scripts/checkAgentDocs.test.ts`; it can't tell whether a named test still asserts its rule.

## Growth

When one product's entries crowd out the rest, merge duplicates first, then move them to `docs/kb/modules/<product>.md`, linked from here, and extend `scripts/checkAgentDocs.ts` to check them.

## Provenance

Seeded on 2026-11-30 from the `fix` commits on `development` whose bodies explain a cost, and from the review fixes recorded in the first swap tool PRs.
