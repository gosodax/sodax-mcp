# AGENTS.md

Guide for coding agents changing this repo. Read `README.md` by section (`rg -n "^#" README.md`), never whole. Branches, commits and releases: `CONTRIBUTING.md`.

## Before you change code

- Read `docs/kb/invariants.md`. For each file you change, list the lessons that name it, `rg -n -B 2 '^\*\*Files:\*\*.*<path>' docs/kb/traps.md`, adding the old path of a moved file and, for shared code, the files of its consumers (`rg -l '<module>' src`). If many match, narrow the headings by the operation or symbol you change, then read those that bear on it.
- For a bug, shared code, a record's state or a result's shape, follow "Change review" in `CONTRIBUTING.md`.
- On work that spans sessions, a context reset or review rounds, keep the goal, the behaviour to preserve, the failing case and the next check in notes outside the repo. On resume, reread them, diff against the base and rerun the affected tests.
- Docs and comments only point to the code and tests that decide. Read the SDK at the installed version (`node_modules/@sodax/sdk/package.json`): in a sodax-sdks clone at its tag (`git show @sdks@<version>:<path>`), else in `node_modules/@sodax/sdk`, never at a branch. Check a claim about another SODAX service (the backend, the relay) in its source when you can read it, fetched first, and name the commit in the report: a mock is only this server's assumption. Missing evidence never relaxes an invariant.

## Commands

| Command | When |
|---|---|
| `pnpm test <file>` | While you work on one test file |
| `pnpm checkTs`, `pnpm lint`, `pnpm test` | Every change |
| `pnpm build` | Before a PR |
| `pnpm test:contract` | A Swaps or Bridge API, chain or SDK call changed (live) |
| `pnpm check:drift`, `pnpm check:docs` | A data tool, a Swaps, Bridge or leverage-yield API call, or the docs proxy changed (live) |

README, "CI & Local Checks", says what each does. Never move funds to check a change.

## Where to start

- Transports, sessions, HTTP limits: `src/index.ts`, `src/services/httpGuards.ts`. Access (API key, partner fee, profile, toolsets): `src/connection.ts`, `src/services/profiles.ts`, `src/services/toolsets.ts`, `src/services/apiKeyVerification.ts`; `src/server.ts` builds the server from them.
- Builder tools: `src/tools/sodaxApi.ts`, `src/tools/solverRelay.ts`, `src/tools/docsProxy.ts`. They register through `registerAppTool` (`src/services/toolRegistry.ts`), which feeds the counts in `/health`, `/api` and the landing page.
- Keyed tools: `src/tools/swap.ts`, `src/tools/bridge.ts`, `src/tools/leverage.ts`, `src/tools/moneyMarket.ts`, through `registerActionTool` (`src/tools/actionTool.ts`). A result has a `status`, and one `nextStep` sentence and a `nextAction` from the same decision in `src/tools/decisions/`; a failure is an `ActionError` (`src/services/shared/errors.ts`), returned, never thrown.
- Product logic: its module in `src/services/`. Shared: `src/services/shared/`, such as an intent's lifecycle (`src/services/shared/intent/`), following a sent transaction (`src/services/shared/follow.ts`), chain families (`src/services/shared/sources/`) and records in memory or Redis (`src/services/shared/recordStore.ts`).
- Products never import each other and only `src/services/sodax.ts` loads `@sodax/sdk` (`src/services/importBoundary.test.ts`). Comments say why, not what.

## Adding or changing a tool

1. Start from the nearest tool in `src/tools/`. Its toolset decides which profiles serve it.
2. A builder tool keeps its `TOOL_CONTRACT` entry, and a new Swaps, Bridge or leverage-yield route its `CALLED_ROUTES` entry, in `src/services/apiDriftContract.ts`. Review the `src/__snapshots__/builder-tools.json` diff, then `pnpm test -u`.
3. A keyed tool keeps `src/tools/swapSafety.test.ts` and `src/tools/nextActionContract.test.ts` passing.
4. Update the README's Tools section, and for a change builders notice the [SODAX MCP docs page](https://github.com/gosodax/sodax-sdks/blob/main/docs/sodax-mcp.mdx).

## Definition of done

- The commands above pass. Write each new test before the change (or undo the change), run it and see it fail for the reason the change addresses, and show that run in the report.
- An existing test is never deleted, skipped or loosened to pass. If one looks wrong, say so, and the report names each assertion changed and why.
- The README and docs say what users now see. A lesson the code can't show ships in `docs/kb/` (`docs/kb/README.md`).
- Nothing private: this repo is public. No internal hosts, keys, private repos' code or unannounced addresses, in code, docs, commits or PR text.
- The report says what changed, which checks ran and what is still unverified.

`pnpm test` checks this file and `docs/kb/` (`scripts/checkAgentDocs.ts`): cite source instead of copying values, with no counts of chains, tokens or tools and no issue history.
