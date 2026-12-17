# Invariants

**Every agent reads this before changing code.** The swap tools move real funds, and each rule here guards a way to lose them or mislead the user. Each is a prohibition with its reason, the file that holds it and the test that fails if it breaks. The incidents behind several are in [traps.md](traps.md).

---

## Deposit proof

**Never take a backend row as a record's before its transaction is shown to be that record's.** The swap and bridge services key a row on the tx hash alone and follow the first transfer they see there, so a row for a hash can be another swap's. A row naming the record's own intent or packet is taken at its word; any other is shown by reading the tx on its chain (EVM and Solana; elsewhere the backend's word stands). Every row read goes through `ownRow` or `follow`.
`src/services/shared/follow.ts`, `src/services/shared/sentTx.ts` · `src/services/shared/follow.test.ts` ("says nothing of the row until the chain shows the transaction is this record's"), `src/services/importBoundary.test.ts` ("reads a sent transaction's row only through follow.ts") · PR#95, PR#161

## Signing: only checked transactions

**Never return a transaction for signing that this server did not check.** An EVM swap tx from the Swaps API must match the SDK's rebuild byte for byte, and each approve must be the approve to the swap contract for the amount. A non-EVM step is built here by the SDK from the checked intent, since blockhash, sequence and fees make any rebuild differ. A mismatch is `SWAP_MISMATCH`, never a warning.
`src/services/shared/sources/evm.ts`, `src/services/shared/sources/nonEvm.ts` · `src/services/sodax.test.ts`, `src/tools/swapQuote.test.ts` ("refuses a swap the SDK can't rebuild"), `src/services/shared/sources/nonEvm.test.ts` · PR#94, PR#124

## Signing: never here

**Never sign or broadcast.** The user's wallet signs. The server holds no key, and takes no RPC URL or partner fee as a tool input.
`src/tools/swap.ts` · `src/tools/swapSafety.test.ts` ("has no code that signs or broadcasts a transaction") · PR#97

## Upstream text

**Never pass upstream text to the agent.** Error text from the Swaps API, the solver, the SDK or an RPC can quote URLs (paid ones embed keys), request bodies, or instructions aimed at the agent. It goes to the log, redacted, and the agent gets a fixed message. Fields the tools act on pass a schema first, and a hash that doesn't look like one is dropped.
`src/services/shared/intent/api.ts`, `src/services/sodax.ts` · `src/tools/swapQuote.test.ts` ("never passes upstream text on to the agent", "logs upstream text without the URLs or keys it quotes") · PR#94, PR#97

## Submitting: one transfer per transaction

**Never submit a transaction that sends more than one deposit.** The services follow one transfer per tx, maybe another's. One that an EVM chain shows sending several goes to a person, with the operator alerted (`multiple_messages`).
`src/services/shared/follow.ts`, `src/services/shared/sentTx.ts` · `src/services/shared/follow.test.ts` ("submits nothing of a transaction that sends more than one deposit, and hands it to a person") · PR#95, PR#161

## Submitting: a sent transaction is not a key problem

**Once a transaction is sent, never tell the agent to get a new API key.** The funds are already on chain, and only the key that prepared the record can track it. A key refusal of a status read or a submit after the send is a retry (`afterSend`); the backend dedupes a repeated submit.
`src/services/shared/follow.ts` · `src/services/shared/follow.test.ts` ("turns a key refusal of the status read into a retry too") · PR#95, PR#161

## Delivery

**Never say the tokens arrived without proof.** A backend row says a step ran, not that the recipient has the tokens. A solved swap was filled on the hub: to a hub recipient that is the arrival; to another chain the tokens are on their way (`final_hop`) until the relay's packet there is delivered, and never confirmed on Bitcoin or Injective, where the relay calls a packet executed once sent. A bridge whose hub wallet calls failed (`HookFailed`) is held on the hub, and a money market action counts only with the lending pool's own event in the hub receipt. Only a `confirmed` arrival is said as received.
`src/services/shared/intent/track.ts`, `src/services/shared/states.ts`, `src/services/bridge/track.ts`, `src/services/moneyMarket/track.ts` · `src/services/shared/intent/track.test.ts` ("is confirmed by the relay packet to its destination"), `src/tools/decisions/track.test.ts` ("says arrived only when the arrival is confirmed"), `src/services/bridge/track.test.ts` ("is held on the hub for a person, never on its way to %s"), `src/services/moneyMarket/track.test.ts` ("the pool's event for another wallet is not this record's") · PR#95, PR#161, PR#167

## Chains and tokens

**Never hard-code a chain or token list in feature code.** Chains come from the live registry and the pinned SDK config, swap tokens from the Swaps API catalog. `src/constants.ts` adds tickers and display names, which can't make a chain look supported or unsupported; its one list that does is `NETWORK_COUNT_EXCLUDED_CHAIN_KEYS`, the chains being wound down. A chain the SDK adds needs only the version bump; a non-EVM money market chain also needs its name in `MM_NON_EVM_CHAINS`, the tool texts' list, which a test holds to the catalog.
`src/constants.ts`, `src/services/shared/tokens.ts`, `src/services/moneyMarket/sources.ts` · `src/services/sodaxApi.test.ts` ("resolves every SDK chain by its display name, and every ticker to its chain"), `src/tools/swapQuote.test.ts` ("refuses a source chain the SDK config doesn't know"), `src/services/moneyMarket/sources.test.ts` ("are named in the tool texts, every non-EVM one and no other") · PR#74, PR#128, PR#167
