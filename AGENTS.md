# AGENTS.md

Guide for coding agents changing this repo. `README.md` is for users and operators: read it by section (`rg -n "^#" README.md`), never whole. Branches, commits and releases are in `CONTRIBUTING.md`.

## Before you change code

- Read `docs/kb/invariants.md`: what this server must never do, each rule with the file and test that hold it.
- For each file you change, run `rg -n '<path>' docs/kb/traps.md`.
- A fix that teaches something the code can't show adds its trap in the same PR (rules: `docs/kb/README.md`).

## Commands

| Command | When |
|---|---|
| `pnpm checkTs`, `pnpm lint`, `pnpm test` | Every change |
| `pnpm build` | Before a PR |
| `pnpm test:contract` | A Swaps API, chain or SDK call changed (live) |
| `pnpm check:drift`, `pnpm check:docs` | A data tool or the docs proxy changed (live) |

What each does: README, "CI & Local Checks". What runs on commit and in CI: `.husky/pre-commit`, `.github/workflows/ci.yml`.

## Architecture

- `src/index.ts`: transports (streamable HTTP, legacy SSE, stdio) and a new server per request. HTTP guards and limits: `src/services/httpGuards.ts`.
- `src/server.ts`: builds an `McpServer` from the connection's toolsets, with each toolset's instructions.
- `src/connection.ts`, `src/services/profiles.ts`: a request's API key, partner fee and profile; the profile picks the toolsets (builder, swap, bridge). Over HTTP a key is checked against SODAX's active keys: `src/services/apiKeyVerification.ts`.
- `src/tools/`: tool registration and results. Builder tools in `src/tools/sodaxApi.ts`, `src/tools/solverRelay.ts` and `src/tools/docsProxy.ts`; swap tools in `src/tools/swap.ts`, bridge tools in `src/tools/bridge.ts`.
- `src/services/`: upstream clients (`src/services/sodaxApi.ts`, `src/services/solver.ts`, `src/services/relay.ts`, `src/services/http.ts`), the SDK behind narrow functions (`src/services/sodax.ts`), logging, analytics, alerts.
- `src/services/swap/`: the swap flow; each file's header says what it holds. Start at `src/services/swap/quote.ts` (quote, prepare) or `src/services/swap/track.ts` (submit, track). What differs per chain family is in `src/services/swap/sources/`. Quotes are kept in memory or Redis: `src/services/swap/quoteStore.ts`.
- `src/services/bridge/`: the bridge flow, `src/services/bridge/prepare.ts` and `src/services/bridge/track.ts`; its builds are kept as quotes are (`src/services/bridge/store.ts`).
- `src/services/apiDriftCheck.ts`, `src/scripts/`: live checks that the API and docs still match the tools.

## Patterns

- Static tools register through `registerAppTool` (`src/services/toolRegistry.ts`), which feeds the counts in `/health`, `/api` and the landing page. A toolset's registrars are listed in `src/server.ts`.
- Swap and bridge tools use `registerActionTool` (`src/tools/actionTool.ts`): zod input, a result with a `status`, one `nextStep` sentence and a machine-readable `nextAction` from the same decision (`src/tools/nextAction.ts`), failures returned as `ActionError` codes (`src/services/swap/errors.ts`), never thrown.
- SDK calls go through `src/services/sodax.ts`.
- Comments say why, not what.

## Adding or changing a tool

1. Start from the nearest tool in `src/tools/`.
2. Register it as above. Its toolset decides which profiles serve it.
3. A builder tool on a data API endpoint updates that endpoint's `TOOL_CONTRACT` entry in `src/services/apiDriftCheck.ts`. Builder tool changes also change `src/__snapshots__/builder-tools.json`: review the diff, then `pnpm test -u`.
4. Tests go beside the code. `src/tools/swapSafety.test.ts` must still pass for a swap tool.
5. Update the README's Tools section. A change builders notice (names, inputs, the flow) also needs the [SODAX MCP docs page](https://github.com/gosodax/sodax-sdks/blob/main/docs/sodax-mcp.mdx) in sodax-sdks.

## Definition of done

- The every-change commands and `pnpm build` pass, and `pnpm test:contract` when a live call changed.
- New behaviour has a test that fails without it.
- The README and docs say what users now see.
- Nothing private: this repo is public. No internal hosts, keys, private repos' code or unannounced addresses, in code, docs, commits or PR text.

## Keeping this file true

Point to source instead of copying values: no counts of chains, tokens or tools, no issue history. `pnpm test` checks this file and `docs/kb/` (`scripts/checkAgentDocs.ts`); after editing them, run `pnpm test scripts/checkAgentDocs.test.ts`.
