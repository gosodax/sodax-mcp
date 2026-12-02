# Invariants

**Every agent reads this before changing code.** The swap tools move real funds, and each rule here guards a way to lose them or mislead the user. Each is a prohibition with its reason, the file that holds it and the test that fails if it breaks. The incidents behind several are in [traps.md](traps.md).

---

## Deposit proof

**Never treat a backend record as proof that a transaction is a quote's deposit.** The Swaps API keys a row on the tx hash and takes the first swap it sees there, so a row for a hash can be another swap's. Track reads the source tx on chain, checks it as the quote's deposit and claims it; only then is a row the quote's.
`src/services/swap/track.ts` · `src/tools/swapTrack.test.ts` ("doesn't report another swap's backend record as the quote's") · PR#95

## Signing: only checked transactions

**Never return a transaction for signing that this server did not check.** An EVM swap tx from the Swaps API must match the SDK's rebuild byte for byte, and each approve must be the approve to the swap contract for the amount. A non-EVM step is built here by the SDK from the checked intent, since blockhash, sequence and fees make any rebuild differ. A mismatch is `SWAP_MISMATCH`, never a warning.
`src/services/swap/sources/evm.ts`, `src/services/swap/sources/nonEvm.ts` · `src/services/sodax.test.ts`, `src/tools/swapQuote.test.ts` ("refuses a swap the SDK can't rebuild"), `src/services/swap/sources/nonEvm.test.ts` · PR#94, PR#124

## Signing: never here

**Never sign or broadcast.** The user's wallet signs. The server holds no key, and takes no RPC URL or partner fee as a tool input.
`src/tools/swap.ts` · `src/tools/swapSafety.test.ts` ("has no code that signs or broadcasts a transaction") · PR#97

## Upstream text

**Never pass upstream text to the agent.** Error text from the Swaps API, the solver, the SDK or an RPC can quote URLs (paid ones embed keys), request bodies, or instructions aimed at the agent. It goes to the log, redacted, and the agent gets a fixed message. Fields the tools act on pass a schema first, and a hash that doesn't look like one is dropped.
`src/services/swap/swapsApi.ts`, `src/services/sodax.ts` · `src/tools/swapQuote.test.ts` ("never passes upstream text on to the agent", "logs upstream text without the URLs or keys it quotes") · PR#94, PR#97

## Submitting: one swap per transaction

**Never submit a transaction that holds more than one swap.** The backend keys a swap on its tx and takes the first, so it can't tell them apart. The tx is alerted as stranded instead.
`src/services/swap/track.ts` (`checkQuoteDeposit`) · `src/tools/swapTrack.test.ts` ("won't submit a tx that holds other deposits besides this swap's") · PR#95

## Submitting: a claimed deposit is not a key problem

**Once a deposit is claimed, never tell the agent to get a new API key.** The funds are already on chain. A refused status read after the claim is retried, not turned into a key error, and a submit that may have reached the backend keeps the claim, so a repeat submits again.
`src/services/swap/track.ts` · `src/tools/swapTrack.test.ts` ("retries a refused status read after the deposit is checked, never asking for a new key") · PR#95

## Delivery

**Never report a swap delivered without proof.** A solved row says the solver filled it. To a hub recipient that is delivery; to another chain the tokens are still one cross-chain hop away.
`src/services/swap/track.ts` · `src/tools/swapTrack.test.ts` ("calls a solved swap to another chain filled, its tokens one cross-chain hop away") · PR#95

## Chains and tokens

**Never hard-code a chain or token list in feature code.** Chains come from the live registry and the pinned SDK config, swap tokens from the Swaps API catalog. `src/constants.ts` adds tickers and display names, which can't make a chain look supported or unsupported; its one list that does is `NETWORK_COUNT_EXCLUDED_CHAIN_KEYS`, the chains being wound down. A chain the SDK adds needs only the version bump.
`src/constants.ts`, `src/services/swap/tokens.ts` · `src/services/sodaxApi.test.ts` ("resolves every SDK chain by its display name, and every ticker to its chain"), `src/tools/swapQuote.test.ts` ("refuses a source chain the SDK config doesn't know") · PR#74, PR#128
