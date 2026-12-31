# Traps

Incidents, one per lesson, each of the form *"X looks correct and is not, and here is what it cost"*. **Before changing a file, grep this for its path.** The general rules distilled from these are in [invariants.md](invariants.md).

---

## A retryable error read as final stranded a deposit

**Files:** `src/tools/actionTool.ts`, `src/tools/nextAction.ts`, `src/services/shared/follow.ts`
**Source:** PR#95, PR#161

The agent's rule was "a result without `retryAfterSec` is final". A retryable error had no top-level `retryAfterSec`, so after a submit timeout the agent stopped calling and the deposit was never submitted. Every result now says whether a call can still move it on (`terminal`, `nextAction`). A hash no node shows is waited for two minutes, then asked for again, and anything still waiting past its wait goes to a person instead of being polled forever.

## Refusing a deposit over a config disagreement only stranded it

**Files:** `src/services/shared/chain.ts`, `src/services/shared/sources/index.ts`, `src/services/shared/intent/records.ts`
**Source:** PR#95

Track and cancel refused a source whose live config (chain id, connection, asset manager) disagreed with the pinned SDK's. The deposit was already on chain, so the refusal protected nothing and left the funds waiting. They take the source from the SDK-pinned config now (`sourceChainFor`, `sourceOf`); quote still refuses the disagreement (`checkPinnedConfig`), before anything is sent.

## Any key could flood the alert channel

**Files:** `src/services/shared/alerts.ts`
**Source:** PR#95, PR#161

Any API key can name a public deposit and make it look stranded, and each one posted an alert. Alerts now have hourly budgets, one for sent transactions and one for tool errors, so neither crowds out the other, and the same alert isn't raised again within a day. Past a budget they are held for one post when the hour ends, then only logged.

## A falsy check drops `offset: 0`

**Files:** `src/services/sodaxApi.ts`
**Source:** PR#14

`if (options?.offset)` skipped the valid first-page offset, so upstream never got it. PR#14 fixed `getUserTransactions` with `!== undefined`; other functions in the file still test `offset` and `limit` for truthiness, so don't copy them.

## The docs proxy swallowed a dead endpoint, and production served no docs tools

**Files:** `src/services/docsProxy.ts`, `src/index.ts`, `src/scripts/checkDocs.ts`
**Source:** PR#74, PR#175

The docs moved platforms and the old MCP endpoint answered 405. The proxy caught the failure, so zero documentation tools registered in production, and "is chain X supported?" fell back to model priors that called Hedera, Robinhood and Stacks unsupported. `pnpm check:docs` now runs in the Drift Check, and the docs tools are a fixed list (`DOCS_TOOLS`), served whether docs.sodax.com answers or not: startup alerts when it doesn't list them, and `/health` reports the last probe.

## A chain whose key doesn't spell its name resolved as unsupported

**Files:** `src/constants.ts`, `src/services/sodaxApi.ts`
**Source:** PR#74

"Does SODAX support Avalanche?" got an unsupported verdict: the live key is `0xa86a.avax`, and display names weren't matched. Resolution matches the SDK's name and common qualifiers ("C-Chain", "PoS") now, and a miss says "not found in the live registry", not "unsupported".

## The drift check passed when it compared nothing

**Files:** `src/services/apiDriftCheck.ts`, `src/scripts/checkDrift.ts`
**Source:** PR#140

A failed spec fetch, or a spec with no paths, produced an empty report, and `pnpm check:drift` exited 0. The report says whether it checked now, and the CLI exits 1 when it didn't.

## Live tests pinned to fixed transactions aged out

**Files:** `src/services/shared/sentTx.contract.test.ts`, `src/services/shared/hubTx.contract.test.ts`
**Source:** PR#140

Four contract tests read txs from a month earlier. The Swaps API stopped serving the hub tx (404), and a public RPC failed to decode the deposit receipt on most reads. The contract tests that read sent txs find recent ones in chain logs now; the hub one still pins a single `HookFailed` tx. A live test that pins data rots.

## A test passed without the guard it tested

**Files:** `src/index.test.ts`
**Source:** PR#104

The batch-cap case sent `initialize` messages, which the MCP SDK refuses in a batch on its own, so it passed with the cap removed. It sends pings and checks the cap's message now, and removing any guard from any route fails a test. Check that a guard's test fails without the guard.

## `McpServer.connect()` already starts the transport

**Files:** `src/index.ts`
**Source:** PR#100

An extra `start()` threw on every `GET /sse`.

## An SSE client that dropped early leaked its session slot until restart

**Files:** `src/index.ts`
**Source:** PR#143

A disconnect during `express.static`'s `fs.stat` fired the response's one-shot `close` before the handler attached its release listener. The handler returns early on a destroyed response and releases at once if `close` already fired.

## Rate limiting threw on every proxied request without `trust proxy`

**Files:** `src/index.ts`
**Source:** commit f7885cf

`express-rate-limit` throws a `ValidationError` when `X-Forwarded-For` is present and `trust proxy` is off, which broke every rate-limited endpoint behind the deploy's reverse proxy.

## Hard-coded version strings fell behind each release

**Files:** `src/server.ts`, `src/index.ts`, `server.json`, `release-please-config.json`, `package.json`, `CHANGELOG.md`
**Source:** PR#48

release-please bumps only `package.json` and `CHANGELOG.md`, so the versions in `src/index.ts` and `server.json` stayed at 1.1.0 after 1.2.0 shipped. The server reads its version from `package.json`, and `server.json` is in release-please's `extra-files`.

## `prepare` ran husky in the production install, and every deploy failed

**Files:** `Dockerfile`
**Source:** PR#55

`pnpm install --prod` skips devDependencies, so `husky` was missing when `prepare` ran it, and the install exited 1. The production stage installs with `--ignore-scripts`, and CI's Docker build job catches a regression.

## release-please's `package.json` rewrite failed lint on every release PR

**Files:** `biome.json`, `package.json`
**Source:** PR#44

Its JSON writer emits multi-line arrays that Biome's formatter rejects, so `package.json` is excluded from Biome.

## `actions/checkout`'s token header overrode the App token on push

**Files:** `.github/workflows/sync-to-development.yml`
**Source:** PR#27

Checkout writes an `http.extraheader` with `GITHUB_TOKEN`, which wins over credentials in the push URL. Once that token was made read-only, the sync push failed with 403. The App token is passed to checkout instead.

## A list shared by every caller was read from a route that needs a key

**Files:** `src/services/shared/intent/catalog.ts`, `src/services/shared/intent/catalog.contract.test.ts`
**Source:** PR#95, PR#111

The swap token list is one cache for every caller, so it is loaded without any caller's key. It was read from a Swaps API route, which looked right for as long as that route also answered without one. Once the route required a key, nobody could price a swap, whatever key they held. The list now comes from the public SODAX config, and the live contract test loads it without a key. Data every caller shares comes from a public route.
