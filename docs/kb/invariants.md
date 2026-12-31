# Invariants

What this server must never do: the keyed tools move real funds. Incidents are in [traps.md](traps.md).

## Custody

**Never sign or broadcast.** The user's wallet signs. No private key, RPC URL or partner fee is a tool input.

`src/tools/swap.ts` · `src/tools/swapSafety.test.ts` ("has no code that signs or broadcasts a transaction", "takes no RPC URL and no partner fee as a tool input") · PR#97

## Signing

**Never offer an unchecked transaction for signing.** An EVM swap or bridge built by a SODAX API must match the SDK's own build byte for byte, each approve for exactly its spender and amount, and an intent, for a swap or leverage, field by field. A non-EVM step is the SDK's build, as blockhash, sequence and fees make any rebuild differ. A money market action is the SDK's call list, simulated on the hub first. A mismatch, or a simulation that doesn't pass, is refused, never a warning.

`src/services/shared/sources/evm.ts`, `src/services/shared/sources/nonEvm.ts`, `src/services/shared/intent/prepare.ts`, `src/services/bridge/build.ts`, `src/services/moneyMarket/prepare.ts` · `src/tools/swapQuote.test.ts` ("refuses a built swap with %s, naming the check", "refuses a build whose Sui package isn't the one the Swaps API's own build calls"), `src/services/bridge/build.test.ts` ("refuses a deposit whose %s differs"), `src/tools/leverage.test.ts` ("refuses an intent that pays someone else"), `src/services/moneyMarket/prepare.test.ts` ("as the hub refusing it, with no guessed reason") · PR#94, PR#124, PR#150, PR#163, PR#167

## Upstream text

**Never pass upstream text to the agent.** Error text from an API, the solver, the SDK or an RPC can quote keyed URLs or instructions aimed at the agent. Log it redacted, return a fixed message, and parse fields before acting on them.

`src/services/shared/intent/api.ts` · `src/tools/swapQuote.test.ts` ("never passes upstream text on to the agent", "logs upstream text without the URLs or keys it quotes") · PR#94, PR#97

## Deposit proof

**Never take a backend row as a record's on its transaction hash alone.** The services key a row on the hash and may follow another transfer in it. A row naming the record's own intent, or a money market packet carrying its calls, is taken at its word. Any other is shown by reading the transaction on its chain, on EVM chains and Solana; elsewhere the row's word stands.

`src/services/shared/follow.ts`, `src/services/shared/sentTx.ts` · `src/services/shared/follow.test.ts` ("a row saying %s, a chain showing %s"), `src/services/importBoundary.test.ts` ("reads a sent transaction's row only through follow.ts") · PR#95, PR#161

## Submitting

**Never submit a transaction known to send more than one deposit.** The services would follow one transfer, maybe another's. It goes to a person.

`src/services/shared/follow.ts` · `src/services/shared/follow.test.ts` ("submits nothing of a transaction that sends more than one deposit, and hands it to a person") · PR#95, PR#161

## Recovery

**Never turn an error after a send into a new send or a new API key.** Only the key that prepared the record can track it, so a key refusal is a retry. Correcting an input keeps the sent transaction.

`src/services/shared/follow.ts`, `src/tools/decisions/errors.ts`, `src/tools/decisions/intent.ts` · `src/services/shared/follow.test.ts` ("turns a key refusal of the status read into a retry too"), `src/tools/decisions/swap.test.ts` ("never ends in a new swap after a send: %s"), `src/tools/decisions/track.test.ts` ("keeps a sent cancel's hash in the call that asks for the right quoteId") · PR#95, PR#161, PR#175

## Bridge rows

**Never take a failed or abandoned bridge row as the verdict.** It may be stale: ask the relay whether the packet the row waited for ran after all, the deposit's to the hub from a spoke or the hub's to the destination from Sonic. A bridge from a spoke whose hub calls failed is held on the hub for a person.

`src/services/bridge/status.ts`, `src/services/bridge/track.ts` · `src/services/bridge/track.test.ts` ("goes on as executed once the relay shows the deposit ran on the hub after all (%s)", "asks the relay for a bridge from Sonic's packet to its destination", "is held on the hub for a person, never on its way to %s") · PR#161

## Delivery

**Never say the tokens arrived without proof.** A row says a step ran, not that the recipient has the tokens. A hub payout to another chain is on its way until the relay delivers its packet there, and is never confirmed where the relay calls a packet executed once sent (`executedOnSend`). A money market action counts only with the pool's own event for this wallet.

`src/services/shared/intent/track.ts`, `src/services/shared/lastHop.ts`, `src/services/shared/states.ts`, `src/services/moneyMarket/track.ts` · `src/tools/decisions/track.test.ts` ("says arrived only when the arrival is confirmed"), `src/services/moneyMarket/track.test.ts` ("the pool's event for another wallet is not this record's") · PR#95, PR#161, PR#167

## Chains and tokens

**Never hard-code a chain or token list in feature code.** Chains come from the live registry and the pinned SDK config, swap tokens from the live SODAX config, less those the pinned SDK doesn't list. `src/constants.ts` adds names and tickers; its only list that changes support is `NETWORK_COUNT_EXCLUDED_CHAIN_KEYS`, chains being wound down. A test holds the tool text's `MM_NON_EVM_CHAINS` to the catalog.

`src/constants.ts`, `src/services/shared/tokens.ts`, `src/services/shared/intent/catalog.ts`, `src/services/moneyMarket/sources.ts` · `src/services/shared/intent/catalog.test.ts` ("leaves out the tokens this server's SDK doesn't list, and a chain it doesn't list, and names them"), `src/tools/swapQuote.test.ts` ("refuses a source chain the SDK config doesn't know"), `src/services/moneyMarket/sources.test.ts` ("are named in the tool texts, every non-EVM one and no other") · PR#74, PR#128, PR#167

## Partner fee

Ask the builder about a partner fee before writing code that moves funds. **Never set one without their consent, receiver address and rate.**

On a keyed connection without a fee, explain setup once at the first relevant request. Never interrupt signing or tracking.

`src/server.ts`, `src/tools/decisions/common.ts` · `src/server.test.ts` ("tell a builder connection to ask about a partner fee and never to set one unasked", "tell a swap or bridge connection without a partner fee, once, how to take one"), `src/tools/swapQuote.test.ts` ("says how to take a partner fee with a price, on a connection that takes none, and never with a prepare") · PR#150, PR#161
