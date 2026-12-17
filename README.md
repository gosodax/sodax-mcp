# SODAX MCP Server

<p align="center">
  <b>Install from your preferred MCP directory</b><br><br>
  <a href="https://glama.ai/mcp/servers/@gosodax/sodax-builders-mcp"><img src="https://img.shields.io/badge/Glama-SODAX_MCP-4285F4?style=for-the-badge" alt="Glama" /></a>
  &nbsp;
  <a href="https://registry.modelcontextprotocol.io/?q=sodax"><img src="https://img.shields.io/badge/MCP_Registry-SODAX-10B981?style=for-the-badge" alt="MCP Registry" /></a>
  &nbsp;
  <a href="https://mcp.so/server/sodax-builders-mcp/gosodax"><img src="https://img.shields.io/badge/mcp.so-SODAX_MCP-8B5CF6?style=for-the-badge" alt="mcp.so" /></a>
</p>

<p align="center">
  <b>One-click install</b><br><br>
  <a href="https://cursor.com/en/install-mcp?name=sodax&amp;config=eyJ1cmwiOiJodHRwczovL21jcC5zb2RheC5jb20vbWNwIn0="><img src="https://cursor.com/deeplink/mcp-install-dark.svg" alt="Add to Cursor" height="32" /></a>
  &nbsp;
  <a href="https://insiders.vscode.dev/redirect/mcp/install?name=sodax&amp;config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fmcp.sodax.com%2Fmcp%22%7D"><img src="https://img.shields.io/badge/VS_Code-Install_Server-0098FF?style=for-the-badge" alt="Install in VS Code" /></a>
  &nbsp;
  <a href="https://insiders.vscode.dev/redirect/mcp/install?name=sodax&amp;config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fmcp.sodax.com%2Fmcp%22%7D&amp;quality=insiders"><img src="https://img.shields.io/badge/VS_Code_Insiders-Install_Server-24bfa5?style=for-the-badge" alt="Install in VS Code Insiders" /></a>
</p>

> The default one-click config connects without an API key — the builder and documentation tools work immediately. To use the swap tools, add an `x-api-key` header with your [SODAX API key](https://docs.sodax.com/developers/how-to/api-keys). See [API Key](#api-key) below. A `.mcp.json` at the repo root lets Cursor Directory and Claude Code project config pick up the server entry automatically.

SODAX MCP server for AI coding assistants. Access live cross-network (cross-chain) API data: swap tokens across 20+ networks, query money market rates, look up solver volume, and search intent history. Includes full cross-chain SDK documentation that auto-syncs from SODAX developer docs. Build cross-network DeFi integrations with real-time protocol data directly in your development workflow. With a SODAX API key, it also quotes and tracks swaps that the user's own wallet signs.

**One-liner:** SODAX MCP server: live cross-network DeFi API data and auto-updating SDK docs for 20+ networks. Query swaps, lending, solver volume, and intent history, and make swaps the user's wallet signs, from your AI coding assistant.

## Quick Start

Add the MCP server URL to your AI coding assistant's configuration:

```json
{
  "mcpServers": {
    "sodax": {
      "type": "http",
      "url": "https://mcp.sodax.com/mcp"
    }
  }
}
```

Works with Claude, Cursor, VS Code, Windsurf, ChatGPT, and other MCP-compatible agents. One connection gives you access to all cross-network API tools and SDK documentation.

### Cline and Roo Code

Both reject `"type": "http"`, and without a `type` they try SSE, which `/mcp` doesn't serve. Each names streamable HTTP
its own way.

Cline, in `cline_mcp_settings.json`:

```json
{
  "mcpServers": {
    "sodax": {
      "type": "streamableHttp",
      "url": "https://mcp.sodax.com/mcp"
    }
  }
}
```

Roo Code, in its MCP settings or a project's `.roo/mcp.json`:

```json
{
  "mcpServers": {
    "sodax": {
      "type": "streamable-http",
      "url": "https://mcp.sodax.com/mcp"
    }
  }
}
```

For the swap tools, add `"headers": { "x-api-key": "<your key>" }` to either block, as in [API Key](#api-key).

### SSE Transport (Legacy)

For clients that don't support streamable HTTP, use the SSE endpoint instead:

```json
{
  "mcpServers": {
    "sodax": {
      "type": "sse",
      "url": "https://mcp.sodax.com/sse"
    }
  }
}
```

### API Key

Send your [SODAX API key](https://docs.sodax.com/developers/how-to/api-keys) in an `x-api-key` header. The builder
tools work without one; the swap tools need it. An organisation's Owner or Admin creates one in the
[partner portal](https://portal.sodax.com), under **API keys** → **Create key**. The server forwards it on its calls to
the SODAX data API, solver and Swaps API, and nowhere else (not to the relay either). Over stdio, set `SODAX_API_KEY`
instead. A value that isn't a SODAX key (`sodax_…`) is ignored, except by the `swap` profile, which refuses it.

Over HTTP the server also checks the key against SODAX's active keys (`API_KEY_ENFORCEMENT`). The `swap` and `bridge`
profiles refuse a key that is mistyped or revoked (HTTP 403, `API_KEY_UNKNOWN`), whose organisation is suspended (403,
`ORG_SUSPENDED`) or that lacks the profile's scopes (403, `API_KEY_SCOPE`): `swaps:read` and `swaps:write` for swaps,
`bridge:read` and `bridge:write` for bridges, which a key minted before bridges existed lacks. They answer 503
(`KEY_CHECK_UNAVAILABLE`) while they can't check keys yet. The default profile serves such a key only the tools it
passes for, with a note saying why. A revoked key stops working about 15 seconds later. An open SSE session that has
swap or bridge tools then gets every message refused the same way, until it reconnects.

SSE clients send `x-api-key` on `GET /sse` and on every `POST /messages`: each message runs only with the key it
carries, and a session opened with a key refuses a message without that key (HTTP 403). The MCP SDKs' SSE clients
already send their headers on both.

```json
{
  "mcpServers": {
    "sodax": {
      "type": "http",
      "url": "https://mcp.sodax.com/mcp",
      "headers": { "x-api-key": "<your key>" }
    }
  }
}
```

In Claude Code: `claude mcp add --transport http sodax https://mcp.sodax.com/mcp --header "x-api-key: <your key>"`.

### Profiles

A connection picks which tools it gets with `?profile=<name>` on the URL or the `x-sodax-profile` header (stdio:
`--profile <name>` or `MCP_PROFILE`).

| Profile | Tools |
|---------|-------|
| `all` (default) | The builder tools, plus the swap tools when you send an API key |
| `builder` | The data, relay and SDK docs tools |
| `swap` | The swap tools only. Needs an API key |
| `bridge` | The bridge tools only. Needs an API key; off if `SODAX_BRIDGE_TOOLS_ENABLED=false` |
| `leverage` | The leverage-yield vault tools only. Needs an API key; off if `SODAX_LEVERAGE_TOOLS_ENABLED=false` |
| `moneyMarket` | The money market tools only. Needs an API key; off if `SODAX_MONEY_MARKET_TOOLS_ENABLED=false` |

An unknown profile is refused with HTTP 400; `swap` without a key with HTTP 403.

### Partner fee

A builder can take a fee on the swaps, bridges, vault deposits and money market borrows its agent prepares: `?partnerAddress=<EVM address>&partnerFeeBps=<1-100>` on the
URL, or the `x-sodax-partner-address` and `x-sodax-partner-fee-bps` headers (stdio: `SODAX_PARTNER_FEE_ADDRESS` and
`SODAX_PARTNER_FEE_BPS`). Set both or neither; anything else is refused with HTTP 400. The fee is taken from the
amount sent (a borrow's from what it pays out), is part of the quote, the bridge preview or the borrow's `confirm`, and
is never a tool input. A connection with swap or bridge
tools and no fee is told so in the server's instructions and in the `nextStep` of each `sodax_swap_price` and
`sodax_bridge_preview` result (never a prepare's): the agent tells the user once how to set one, away from a signature.

That fee is on this connection only. An app built with the builder tools sets its own through the SDK: the server's
instructions tell the agent to ask the builder whether they want one, and to set none unless they say so.

### Swapping

With the `swap` profile, or `all` with a key, an agent swaps for a user like this. The user's wallet signs and sends
every transaction; the server never signs.

1. `sodax_swap_price` with the chains, tokens and amount: the `expectedAmount` the user would receive and both
   sides' USD value. It builds and holds nothing, so an agent shows or watches a price with it. Its `prepareNeeds`
   lists the addresses preparing will need.
2. `sodax_swap_prepare`, once the user is ready to sign, with the same and the user's `fromAddress`, plus
   `toAddress` unless both chains are EVM (then it defaults to `fromAddress`; without it otherwise, an
   `INVALID_ADDRESS` names it), and optionally `slippageBps` (default 100, 1%): the result's `minimumAmount` is the
   least a solver may deliver. Tighter makes a fill less likely; an unfilled swap is refunded after its deadline. It
   returns `steps` (an approve when one is needed, after a `reset_approve` when the token needs its allowance zeroed
   first, then the swap), a `quoteId`, the `intentHash` the hub will know the swap by, and `expiresAt`, by which the
   swap must be mined (track it even after). It holds the quote until then. Both carry `quotedAt`, when this server
   got the solver's price. Each approve and reset step carries `approves`: the token, its symbol, the spender and the
   amount its own calldata sets. An EVM recipient that is the zero or `0x…dEaD` burn address is refused.
3. The user's wallet, on the source chain (each step's `tx` carries its `chainId`), signs and sends each step in
   order, each confirmed before the next. A wallet that supports EIP-5792 can send the quote's `batch` in place of the
   steps its `replaces` lists, adding `calls` to its params: those steps' `{to, value, data}`, in order. A
   `reset_approve` still goes first. From a non-EVM chain there is one step, with `chainType` instead of `chainId`:
   its `tx` is the SODAX SDK's unsigned transaction for that family, as the SDK returns it raw (bigints as decimal
   strings, bytes as base64), built here from the checked intent; the quote's `nextStep` says how the family's
   wallet sends it. Where the SDK reads what the tx calls from the chain, the unsigned tx is checked first: Solana's
   calls against the packaged programs, Sui's call against the Swaps API's own build's package and the packaged state
   objects, a cancel against the packaged connection. A Sui tx carries its sender. Before building anything, a quote
   refuses (`SWAP_MISMATCH`) a live chain config whose asset manager or connection isn't the SDK's packaged one.
4. Right after the swap is sent, `sodax_swap_submit_and_track` with the swap transaction's `txHash` (from a batch, the
   hash `wallet_getCallsStatus` reports, not the batch id) and the `quoteId` (the prepare result's `nextAction` says
   so, in `afterSend`). Nothing hands the swap to SODAX until this call: it submits the transaction to the swap
   service with the intent and relay data kept at prepare, then every call reports that service's own status of the
   swap, as one of six states:

   | `status` | Meaning |
   |---|---|
   | `not_found` | No quote with that `quoteId` here: it expired, or the server restarted without Redis. |
   | `pending` | Not mined yet (`reason: "not_mined"`), or with the swap service and not started (`reason: "queued"`). |
   | `in_progress` | The swap service is working on it (`stage`), a cancel is on its way (`stage: "cancelling"`, until the deadline), or, unfilled past its deadline, its refund is (`stage: "refunding"`; a vault withdraw, whose cancel isn't served, from its failure on). |
   | `delivered` | Filled. `arrival` is `confirmed` once the tokens are known to be at the recipient (`dstTxHash`), else `final_hop`: on their way from the hub. |
   | `failed` | It won't complete. `funds` says where they are: `returned` (cancelled), `returning` (being refunded) or `cancel_to_recover` (in the swap's open intent: refunded on its own after the deadline, sooner by cancelling it; its result asks whether to cancel). |
   | `needs_support` | Only a person can say more (`reason`). The funds aren't lost; the user gives the transaction hash and the result's `requestId` to SODAX. Never a reason to send again. |

   Follow each result's `nextAction` (see [Next actions](#next-actions)) until it's `terminal`. Only the API key that
   prepared a quote can track it. Before submitting, a transaction from an EVM chain is read once: one that reverted,
   or that logged nothing a swap logs (an approve's hash, say), is refused with `INVALID_TX_HASH` and an ask for the
   right hash, and one not mined yet is `pending`. Its own log must also carry what this quote's swap carries (the
   quote's relay payload in the spoke's message, the intent's hash on Sonic): another swap's transaction is refused
   the same way, as is a row the swap service followed for another intent. Nothing is decoded, and a transaction
   from a non-EVM chain is submitted as it is: there only the swap service can tell whose it is. One that sends more than one SODAX transfer (a smart wallet's batch) is `needs_support`, an operator alerted, since the swap service follows only the first (unless the swap service's row names this quote's own intent); so is a failed swap whose hub transaction didn't create this quote's intent (`held_on_hub`), where a cancel would get nothing back. The server bounds every wait by its own clock:
   a swap still waiting 30 minutes past its deadline is `needs_support` (`stalled`), with an operator alerted. A deposit the swap service refuses past its
   deadline is relayed to the hub once, where the expired intent it creates is refunded (`failed`, `returning`); from
   Sonic the intent is on the hub already and is refunded without a relay. To another chain than Sonic, a filled
   swap's arrival is confirmed through the swap service's relay packet for the fill; until then it is `final_hop`. To
   Bitcoin or Injective it stays `final_hop`: the relay calls a packet there executed once it sent the transaction.
   It stays `final_hop` too, without asking again, when the service refuses that packet: one fill paid that chain out
   more than once, and the recipient's balance says whether it arrived.
5. To cancel a submitted swap that hasn't been filled, `sodax_swap_cancel` with the same `txHash` and `quoteId`
   returns the cancel transaction for the wallet to send, built from the quote's own intent and checked before anyone
   signs it; then call it again with `cancelTxHash`. A cancel only gets the funds back sooner: a swap nobody fills will
   be refunded after its deadline anyway. The hash is read on its chain before anything is kept: one not mined yet is
   asked for again until the deadline (a sped-up cancel has a new hash); one that reverted, or isn't this swap's cancel
   (its call in the spoke's message, the intent's hash on Sonic), is refused with `INVALID_TX_HASH`, nothing kept. From
   a spoke this swap's cancel is handed to the relay (on a chain this server can't read, as named), and kept once the
   relay took it. A relay failure that may pass is retried with the same call; a relay refusal keeps nothing either, so
   a corrected hash can still be named, and otherwise the swap is refunded after its deadline. One cancel is kept: then
   no other is built, even by a call without its hash, and
   `sodax_swap_submit_and_track` follows it. `not_cancellable` says why there is nothing to cancel (`solved`,
   `cancelled`, `refunding`), why track follows it instead (`not_submitted`; `too_late`: the deadline has passed and
   it will be refunded), or that the cancel is asked again shortly (`not_on_hub_yet`, also for a deposit whose hub
   transaction didn't create this quote's intent, until `too_late`). The swap's own transaction is refused as its
   cancel.

`sodax_get_balance` reads a wallet's balance when the user isn't sure they hold enough (neither price nor prepare checks), and
`sodax_resolve_token` looks a token up when another swap tool returns `UNKNOWN_TOKEN`. Swaps start on Sonic (the hub),
an EVM spoke, or a non-EVM chain of a family listed in `NON_EVM_SOURCE_TYPES` (`src/services/shared/sources/types.ts`),
and a price or prepare from another chain returns `UNSUPPORTED_SOURCE` naming the ones that can; `sodax_check_chain_support` says
for any chain. The destination can be any SODAX swap chain. Bitcoin, Stacks and ICON aren't planned as sources for now.
ICON is being retired. SODAX's Bitcoin swaps run through a Bound trading wallet (a 2-of-2 that Bound co-signs and
broadcasts, behind a login token that expires in minutes), which an agent's wallet can't drive. A Stacks swap needs the
sender's public key and post-conditions the wallet must add itself, and the SDK can't build a Stacks cancel yet (it
passes the address where the public key goes). On Sonic the swap calls the intents contract directly, so its approval
goes to that contract. A Stellar source whose trustline the SDK says has too little room for the amount is refused: the
server doesn't build a changeTrust step. Every result the tools return carries
what comes next (`nextAction`, and `nextStep` for an agent that reads text, see [Next actions](#next-actions)), and a
`requestId` for the user to quote when asking for help: the `request.id` of the call's log records. An input that
fails a tool's schema gets the MCP SDK's validation error instead, with no `nextAction`.

The server only returns transactions, so the agent also needs a wallet tool (or your app's signer) that can:

- give the user's address on the source chain, for `fromAddress`;
- switch to the chain a step's `tx.chainId` names, then send that `tx` (`to`, `value`, `data`) and return its hash;
  from a non-EVM chain, sign and send the family's raw transaction in the step (see step 2 above);
- tell when a transaction is mined, since each step must be mined before the next;
- optionally, send an EIP-5792 `wallet_sendCalls`, to use the quote's `batch`.

An EVM step's `tx` is what `eth_sendTransaction` takes (`value` and `chainId` in hex) and carries no nonce, gas or
fees: the wallet fills those and broadcasts. A wallet tool that takes a chain and `{to, value, data}` sends it as is.
A signer that only signs needs its own RPC to fill those fields and broadcast the signed transaction: the server
neither signs nor broadcasts. The bridge tools' steps and `batch` (`sodax_bridge_prepare`) are the same and need the
same.

### Next actions

Every swap and bridge tool result, errors included, carries a machine-readable `nextAction`, with `terminal` and
`outcome`. The contract is in [`src/public/next-action.md`](src/public/next-action.md); the server serves it to every
connection with swap or bridge tools as the MCP resource `sodax://next-action`, and the JSON Schema of every action
type as `sodax://next-action/schema`.

There are four types, none nested in another, each call with its arguments in full:

```jsonc
// The agent calls a tool, afterSec seconds from now.
{ "type": "call_tool", "tool": "sodax_swap_submit_and_track", "args": { "txHash": "0x…", "quoteId": "…" }, "afterSec": 15 }

// The user picks an option (make its call as it is), or gives the fields `answer` names (add them to answer.call's args).
{ "type": "ask_user", "question": "Which chain do you want to bridge to?",
  "options": [{ "label": "Base", "call": { "tool": "sodax_bridge_tokens", "args": { "fromChain": "0xa4b1.arbitrum", "toChain": "0x2105.base" } } }] }

// The wallet sends the result's steps once the user agreed to `confirm`; then the agent calls afterSend with the hash.
{ "type": "wallet_send", "chain": "0xa4b1.arbitrum", "stepsAt": "steps", "batchAt": "batch", "confirm": { "kind": "swap", "…": "…" },
  "expiresAt": "2026-12-01T12:15:00.000Z",
  "afterSend": { "tool": "sodax_swap_submit_and_track", "args": { "quoteId": "…" }, "needs": "txHash" } }

// Nothing more to call: nextStep is what to tell the user.
{ "type": "done" }
```

An agent counts nothing and merges nothing: the server bounds every wait by its own clock, and a result that still
waits is a `call_tool` of the same tool. The text content of a result starts with `Next: ` and the instruction, then
the full result as JSON, for clients that pass only text on.

`pnpm eval` (`scripts/eval/model.eval.ts`) drives a real model through the tools with a fake wallet and a fake
backend: a whole swap, a wrong hash, an expired quote and a cancel. It fails a run that sends twice, asks the wallet
for a send it shouldn't, loops, or stops short of the scenario's end, and prints a table of the runs. It needs a
model API credential in the runner's environment (`ANTHROPIC_API_KEY`) and is skipped without one; every run costs
model tokens. `EVAL_MODEL` picks the model (default `claude-haiku-5-5`, the cheapest: try a larger one with it too), `EVAL_EFFORT` its effort (`low` to `max`,
default `medium`), and `EVAL_RUNS` how many times each scenario runs (default 1). It is not part of `pnpm test`,
where `scripts/eval/contract.test.ts` runs the same scenarios with an agent that only follows each `nextAction`.

A prepared quote's top-level `afterSend` predates `nextAction` and will be removed in a later release: read
`nextAction.afterSend` instead.

### Safety

The swap tools never sign or move funds. They also:

- refuse inputs that look like a private key, seed phrase or API key, and say so without echoing them;
- rebuild every swap, bridge, approve and cancel with the pinned SDK and refuse one that differs, before anyone signs;
- submit a sent transaction only with the data kept when it was prepared, and only for the API key that prepared it;
- never tell the user to send a swap or a bridge a second time once one was sent, unless its own transaction failed on chain and moved nothing, and keep one cancel per swap;
- reject slippage and deadlines outside their bounds instead of clamping them;
- warn, never block, when a quote is worth more than `SODAX_SWAP_USD_WARN` USD;
- refuse a quote whose output is worth under 90% of the amount sent (net of any partner fee) at the oracle's prices,
  and warn when the oracle can't price both sides;
- pick canary or production once, at startup (`SODAX_ENV`), never per request;
- take no RPC URL and no partner fee as a tool input;
- keep keys and RPC URLs out of logs, and addresses out of analytics and alerts.

## Tools

### Network Configuration (9 tools)

| Tool | Description |
|------|-------------|
| `sodax_get_supported_chains` | List all blockchain networks supported by SODAX for cross-chain swaps |
| `sodax_check_chain_support` | Check whether SODAX supports a chain by name, ticker, or key (e.g. "Hedera", "HBAR") |
| `sodax_get_swap_tokens` | Get available tokens for cross-network swapping, optionally filtered by chain |
| `sodax_get_all_config` | Get full SODAX configuration (chains + tokens) in one call |
| `sodax_get_all_chains_configs` | Detailed spoke chain configs with contract addresses and RPCs |
| `sodax_get_relay_chain_id_map` | Chain ID to intent relay chain ID mapping |
| `sodax_get_hub_assets` | Hub (Sonic) assets representing spoke tokens |
| `sodax_get_money_market_tokens` | Money market supported tokens by chain |
| `sodax_get_money_market_reserve_assets` | Money market reserve assets |

### Intents & Solver (9 tools)

| Tool | Description |
|------|-------------|
| `sodax_get_transaction` | Look up an intent transaction by hash — status, amounts, and details |
| `sodax_get_intent` | Look up a specific intent by its intent hash |
| `sodax_get_user_transactions` | Get intent/transaction history for a specific wallet address |
| `sodax_get_volume` | Get solver volume data (filled intents) with filtering and pagination |
| `sodax_get_volume_stats` | Get aggregated solver volume statistics |
| `sodax_get_orderbook` | Get current cross-chain orderbook entries from solver |
| `sodax_get_solver_intent` | Get solver-side intent details and fill history |
| `sodax_get_solver_oracle` | Get the solver's oracle prices for every supported (chain, token) pair |
| `sodax_get_solver_quote` | Get a swap quote from the solver (exact_input or exact_output) |

### Intent Relay (3 tools)

| Tool | Description |
|------|-------------|
| `sodax_relay_submit_tx` | Submit a confirmed spoke-chain tx to the intent relay for cross-chain delivery |
| `sodax_relay_get_transaction_packets` | List every cross-chain packet emitted by a source tx |
| `sodax_relay_get_packet` | Fetch a single relay packet by connection serial number |

### AMM & Liquidity (2 tools)

| Tool | Description |
|------|-------------|
| `sodax_get_amm_positions` | Get AMM liquidity provider NFT positions by owner |
| `sodax_get_amm_pool_candles` | Get OHLCV candlestick chart data for an AMM pool |

### Money Market (6 tools)

| Tool | Description |
|------|-------------|
| `sodax_get_money_market_assets` | List all lending/borrowing assets and rates |
| `sodax_get_money_market_asset` | Get detailed info for a specific asset by reserve address |
| `sodax_get_user_position` | Get a user's money market position (supply, borrow, health) |
| `sodax_get_asset_borrowers` | Get borrowers for a specific money market asset |
| `sodax_get_asset_suppliers` | Get suppliers (lenders) for a specific money market asset |
| `sodax_get_all_borrowers` | Get all borrowers across all money market assets |

### Partners & Token (6 tools)

| Tool | Description |
|------|-------------|
| `sodax_get_partners` | List SODAX integration partners across networks |
| `sodax_get_partner_summary` | Get volume and activity summary for a specific partner |
| `sodax_get_token_supply` | Get SODA token supply info (total, circulating, burned) |
| `sodax_get_total_supply` | Get SODA total supply as a plain number |
| `sodax_get_circulating_supply` | Get SODA circulating supply as a plain number |
| `sodax_refresh_cache` | Clear cached data to get fresh results (at most once a minute) |

### Swaps (need an API key)

| Tool | Description |
|------|-------------|
| `sodax_swap_price` | Price a cross-chain swap; builds and holds nothing |
| `sodax_swap_prepare` | Prepare a swap: the transactions for the user's wallet to sign, and its quoteId |
| `sodax_swap_submit_and_track` | Submit a sent swap to the swap service and report that service's status of it; safe to call again |
| `sodax_swap_cancel` | Cancel a submitted swap that hasn't been filled: the cancel transaction to sign, then its hash, read on its chain and handed to the relay; `sodax_swap_submit_and_track` follows it. One cancel is kept per swap |
| `sodax_get_balance` | A wallet's native balance on a chain and, optionally, one token's |
| `sodax_resolve_token` | Look up a token on a chain: address, decimals and hub asset |

See [Swapping](#swapping) for the order they're called in.

### Bridges (need an API key; off if `SODAX_BRIDGE_TOOLS_ENABLED=false`)

| Tool | Description |
|------|-------------|
| `sodax_bridge_tokens` | The tokens that bridge from one chain to another, each with the token it arrives as, as `nextAction`'s options; without `toChain`, the chains a bridge reaches. Reads no chain |
| `sodax_bridge_preview` | What a bridge would deliver and the most its route takes now (`maxAmount`, in the token sent); builds and holds nothing |
| `sodax_bridge_submit_and_track` | Submit a sent bridge to the bridge service and report that service's status of it, in the swap's six states; safe to call again. A call waits up to 20 seconds for the next step, and a bridge still waiting 45 minutes after the first track call that found its own transaction (a wrong hash tracked first doesn't start that wait) is `needs_support` (`stalled`), with an operator alerted. A deposit whose hub transaction couldn't run the hub wallet's calls is `needs_support` (`held_on_hub`), the tokens kept on the hub for an operator; a bridge the bridge service failed or gave up on goes on if the relay shows its packet executed after all; else a failed one is waited for as any bridge on its way: the bridge service retries it, and pages its own operators if it gives up (`needs_support`, `abandoned`). From a spoke the bridge service's record ends at the SODAX hub, so the arrival is asked of the relay: the hub transaction's executed packet to the destination chain makes it `arrival: "confirmed"` with `dstTxHash`. Until then it is `final_hop`, asked again for three minutes and then left to the recipient's balance or the destination's explorer; to Sonic, where the hub pays in a transaction nothing here reads, it is `final_hop` at once. From Sonic the record ends on the destination chain: `confirmed` with `dstTxHash`. To Bitcoin and Injective it stays `final_hop` either way: the relay reports a transaction it has only sent |
| `sodax_bridge_prepare` | Prepare a bridge: the same asset on another chain, 1:1 less any partner fee (`partnerFee`, 0 when none); the transactions for the user's wallet to sign, checked against the SDK's own build (the bridge step's `bridges` names the user's hub wallet it goes through), its bridgeId, and `warnings` from the sender's balance, which never refuse it |

`sodax_get_balance` and `sodax_resolve_token` serve the bridge tools too, with `for: "bridge"`: some tokens bridge but
don't swap.

### Leverage yield (need an API key; off if `SODAX_LEVERAGE_TOOLS_ENABLED=false`)

A deposit swaps a token into a vault's shares, which the user's hub wallet (their SODAX account on Sonic) holds, not
their wallet; a withdraw swaps them back out to a token on any chain. Both are intents on the leverage-yield API
(`/v1/leverage-yield`), tracked as a swap is; a deposit is cancelled as a swap is. Deposits and withdraws start from
EVM chains and Sonic.

| Tool | Description |
|------|-------------|
| `sodax_leverage_vaults` | Each vault's asset, net yield a year (`netAprPercent`: the effective net APR of the leveraged position, staking yield included, less what it pays to borrow; it can be negative) and its parts, its leverage, and what it holds in all |
| `sodax_leverage_position` | The shares an address holds in each vault through each chain it could have deposited from, what they redeem for now and their USD value |
| `sodax_leverage_quote` | Price a deposit (in the token sent) or a withdraw (in shares, the vault's asset, USD, or `"max"`); builds and holds nothing |
| `sodax_leverage_deposit_prepare` | Prepare a deposit: approve if needed and the deposit, the intent checked field by field against the quote, and its quoteId |
| `sodax_leverage_withdraw_prepare` | Prepare a withdraw: one message from the wallet to its hub wallet, which sells the shares; signed on the chain and from the address that deposited, and no token leaves the wallet. A withdraw of more than is held, or from a chain that holds none, is refused naming where the shares are |
| `sodax_leverage_submit_and_track` | Submit a sent deposit or withdraw and report the swap service's status of it, in the swap's six states; safe to call again. A delivered deposit reads the shares now held once |
| `sodax_leverage_cancel` | Cancel a submitted deposit that hasn't been filled: the cancel message to sign, then its hash, read on its chain and handed to the relay; `sodax_leverage_submit_and_track` follows it. One cancel is kept per deposit. A withdraw's cancel is refused (`UNSUPPORTED_SOURCE`) for now: an unfilled withdraw will be refunded to the hub wallet after its deadline, and track follows it there |

`sodax_get_balance` and `sodax_resolve_token` serve the leverage tools as they do the swap tools: a deposit takes any
token a swap does on the chains it starts from.

### Money market (need an API key; off if `SODAX_MONEY_MARKET_TOOLS_ENABLED=false`)

Supply, withdraw, borrow and repay on the SODAX lending pool, from the user's own wallet. A position sits in the
user's hub wallet (their SODAX account on Sonic) for a chain and an address, by default those it was supplied from:
the same address has a separate position per chain, and a withdraw or a borrow is signed on that chain, from that
address. A supply or a repay can come from any source chain into the position of `toChain` and `toAddress` (the
sender's own by default; `toAddress` is required unless both are EVM chains): the deposit lands in the sender's hub
wallet, whose call list supplies or repays on behalf of that position's hub wallet. Only a position on a chain a
withdraw starts from here can be named, so what these tools put in, they can take back out. An action
is not an intent: it is one transaction on the user's chain that has their hub wallet run a fixed call list on the
pool, with no quote, deadline or cancel. From a spoke the call list is simulated on the hub before any step is
returned, and the relay's packet, then the pool's own event on the hub, then a payout's last hop are what its status is
read from; Sonic's own way follows.

In scope: EVM spokes, Sonic, Solana, Sui, Stellar, NEAR and Injective as the source of every action, and all of them as
the payout chain of a withdraw or a borrow (the same chain, or another with `toChain`; `toAddress` is required unless
both are EVM chains). A non-EVM source signs one step, the SDK's raw
transaction for its wallet, with no approve. From Sonic each action is one transaction on the hub itself: the user's
wallet router runs the call list in it, a supply or a repay first pulling the token into the hub wallet (so the approve
goes to that hub wallet) or wrapping native S. It is simulated as built: alone by an `eth_call`, after its approves by
an `eth_simulateV1` of them in order (the Sonic RPC must serve it: where it doesn't, such an action is refused, never sent unchecked, and not worth retrying), and a refusal reverts it whole: nothing moves. Its status
is its own receipt on Sonic, and a payout to another chain is handed to the relay from there. On Sonic a reserve's vault
token itself (sodaUSDC, …) is supplied and paid out as it is, so the vault caps none of it. Only an EVM spoke's rate
limit can be read, and Sonic has none: a payout to any other chain is checked against what the vault holds for it alone,
and the result says so (`payoutUnchecked: "rate_limit"`). From a spoke the relay's packet is what ties a transaction to
its action: its hub wallet, its call list (on Solana that list's hash) and its sender; from Sonic it is the transaction's
calldata and the pool's event in its receipt. A Solana signature is read on Solana before the relay gets it with the
list, which the relay doesn't check against it: the connection's instruction must carry that list's hash. Reserve
figures are the SDK's as it gives them; bnUSD works for all four actions, its two reserves merged by the SDK, so its
liquidity is what can still be minted. bnUSD on NEAR is refused: the SDK lists it with the IbnUSD vault, which has no
reserve (gosodax/sodax-sdks#763). A borrow takes the connection's partner fee from what it pays out. A payout to a NEAR account with no
storage for the token is registered first, by a step from the user's NEAR wallet (its deposit in `confirm.storageDeposit`), where the action is signed on NEAR;
from any other chain it is refused. Not yet: Stacks, e-mode and the collateral switch. Bitcoin and ICON are left
out.

| Tool | Description |
|------|-------------|
| `sodax_mm_markets` | Each reserve's supply and borrow rate, LTV, liquidation threshold, liquidity left, caps and state. With `chain` or `token`, per chain how much can still be supplied from it (the smaller of its room in the vault and the reserve's cap; `supply: null` where no supply starts from it here) and how much can be paid out to it now (the smaller of what the vault holds for that chain and the chain's rate limit, or what the vault holds alone with `rateLimitUnchecked` where the chain isn't an EVM one); `action` keeps the reserves open for a supply or a borrow |
| `sodax_mm_position` | What an address supplied and borrowed through one chain, in the token and USD, its health factor (`null` with no debt), how far every collateral price can fall before liquidation (`collateralDropToLiquidationPercent`, 1 − 1/HF) and what it can still borrow: in USD, and per reserve the most a withdraw (`maxWithdraw` on a row) and a borrow (`maxBorrow`) can be before the payout chain's own bound, leaving the health factor at 1 or at `targetHealthFactor`. Without `chain`, every chain the address is one on is read and each position found is listed (`positions`, with the chains read in `chainsRead` and those whose read failed in `unread`; none read at all is `CHAIN_UNAVAILABLE`), without the max figures; a 64-hex value is refused there, since a Sui address and a private key look alike |
| `sodax_mm_supply_prepare` | Prepare a supply into the signer's own position, or into `toChain` and `toAddress`'s (`position` in the result and in `nextAction.confirm`): on an EVM chain an approve if the allowance is short, then a deposit that carries the supply (elsewhere the deposit alone), and its actionId. `"max"` is the wallet's whole balance of a token as read at prepare, never of the native coin, which pays the fees. Refused with the amount that fits when the wallet, the reserve's cap or the chain's cap in the vault can't take it. A `toAddress` that is any of the signer's hub wallets (one per chain its address is one on), or a NEAR name nobody holds yet, is refused: nobody could withdraw it. An amount over a supply or borrow cap is checked against the cap less the interest the reserve's total earns while a build can still be sent, and offered less twice that, so it still fits when prepared again within that time |
| `sodax_mm_repay_prepare` | Prepare a repay the same way, with the health factor before and after, of the signer's own position or of `toChain` and `toAddress`'s. `"max"` repays the debt as read at prepare, never more: interest since may leave dust |
| `sodax_mm_withdraw_prepare` | Prepare a withdraw: one message from the wallet to its hub wallet, which pays the tokens out on that chain or another; no token leaves the wallet. `"max"` is everything supplied of that token; a whole position is one withdraw per row of `sodax_mm_position`. Refused under a health factor of 1 with the most that passes, and when the payout chain can't pay the amount now, with what it can pay; `sodax_mm_markets` shows what the other chains can. Under 1.5 the result says so (`lowHealthFactor`) and its `nextAction.confirm` carries the `low_health_factor` warning, for the user to agree to before signing |
| `sodax_mm_borrow_prepare` | Prepare a borrow the same way, against what the same chain and address supplied. No `"max"`. The connection's partner fee is taken from what is paid out (`partnerFee`); `confirm.debt` is the amount borrowed, before it |
| `sodax_mm_submit_and_track` | Hand a sent supply, repay, borrow or withdraw to the relay and report where it is: the relay's status where the relay carries it (from Sonic only a payout to another chain), then whether the pool did it, then a payout's arrival, with a SodaxScan link (`sodaxScanUrl`); safe to call again. A transaction the hub ran without the pool's event of its amount is `needs_support` with `reason: "held_on_hub"` for a supply or a repay (naming what it left in the hub wallet) or `"failed"` for a withdraw or a borrow, with the operator alerted: nothing comes back by itself |

`sodax_get_balance` and `sodax_resolve_token` serve the money market tools too, with `for: "moneyMarket"`: the money
market has its own token list, from the packaged SDK config.

A prepared action is offered for signing for 5 minutes (`expiresAt`). That is this server's window, not an on-chain
deadline: an action sent later still runs on the hub, unchecked against what changed since, so prepare again past it.
A payout chain's rate limit is one bucket every user shares: another user's payout can use it between a prepare and
the last hop, which then can't be delivered until it refills. The relay retries a failed delivery only a few times, so
a payout still unseen when the wait ends is sent to the help desk, never promised to arrive on its own.

### Cross-Chain SDK Documentation

Tools prefixed with `docs_` are proxied to the SODAX docs MCP at docs.sodax.com, so their answers follow the live docs. The two proxied tools, their descriptions and their inputs are fixed in the server; `pnpm check:docs`, which the Drift Check runs daily, fails when docs.sodax.com changes a description or an input, or stops listing one of the tools.

| Tool | Description |
|------|-------------|
| `docs_search_sodax_docs` | Search cross-chain SDK docs, integration guides, and code examples |
| `docs_query_docs_filesystem_sodax_docs` | Read a full documentation page from the docs filesystem |
| `docs_list_tools` | List all available documentation tools |
| `docs_health` | Check SDK docs MCP connection status |
| `docs_refresh` | Reconnect to the docs MCP (at most once a minute) |

## Example Prompts

Once connected, try asking your AI coding assistant:

### Cross-Network Swaps & Tokens
- *"What networks does SODAX support for cross-chain swaps?"*
- *"Get available swap tokens across chains on Base"*
- *"How do I integrate cross-chain swaps with the SODAX SDK?"*

### Swaps (with an API key)
- *"Swap 10 USDC on Arbitrum for ETH on Base from 0x..."*
- *"How much USDC does 0x... hold on Polygon?"*
- *"Is my swap done? The tx hash is 0x..."*
- *"Cancel that swap"*

### Solver Volume & Intent History
- *"Show me cross-network solver volume for today"*
- *"Look up this intent transaction: 0x..."*
- *"Get intent history for this wallet address"*
- *"Quote me 100 USDC into SODA on Sonic"*
- *"What's the current oracle price the solver has for bnUSD on Avalanche?"*

### Cross-Chain Relay
- *"Track the relay packets for this source tx: 0x..."*
- *"Has packet conn_sn=42 from this tx been executed yet?"*

### Money Market & Lending
- *"What are the lending rates on SODAX money market?"*
- *"Show me borrowing APY rates across assets"*
- *"Get my money market position"*

### SDK Documentation
- *"How do I integrate with the SODAX cross-chain SDK?"*
- *"Show me code examples for cross-network token swaps"*
- *"What SDK methods are available for intent-based execution?"*

## Data Sources

| Source | Type | Cache |
|--------|------|-------|
| SODAX Backend API (api.sodax.com/v1/be) | Live cross-network data | 2 min |
| SODAX Solver API (api.sodax.com/v1/intent) | Oracle prices + swap quotes | 2 min (oracle); none (quote) |
| SODAX Intent Relay (api.sodax.com/v1/relay) | Cross-chain packet tracking | none |
| SODAX Swaps API (api.sodax.com/v1/swaps) | Swap token list, quotes and transactions (swap tools) | 2 min for the token list (up to 30 min while the API is down) |
| SODAX SDK (`@sodax/sdk`, `@sodax/types`) | Swap tools: wallet balances, source-tx receipts, NEAR / Stellar recipient checks, address encoding, the pinned swap contracts | Packaged with the release; balance reads kept 5 s; other chain reads uncached |
| Aggregator | Cross-chain swap token data | 2 min |
| SODAX Docs MCP (docs.sodax.com) | SDK documentation | none |

## Local Development

Copy `.env.example` to `.env` first: it sets `API_KEY_ENFORCEMENT=off`, without which a server needs an api-auth
verifier token to start.

```bash
# Install dependencies
pnpm install

# Run in development mode
pnpm dev

# Build for production
pnpm build

# Start production server
pnpm start

# Run the unit tests
pnpm test
```

## CI & Local Checks

Every pull request, into any branch, runs `.github/workflows/ci.yml`, which executes the same four checks you can run locally:

| Command | What it does |
|---------|--------------|
| `pnpm checkTs` | Type-checks the project, and the scripts under `scripts/`, with `tsc --noEmit` (no build output). |
| `pnpm lint` | Runs Biome (`biome check .`) over the repo. Add `:fix` to auto-apply safe fixes. |
| `pnpm build` | Compiles TypeScript and copies `src/public` into `dist/`. |
| `pnpm test` | Runs the Vitest unit suite (`src/**` and `scripts/**`); the live contract tests are `pnpm test:contract`. It runs offline: a fetch to anything but loopback fails with `unmocked fetch: <url>` unless the test mocks it (`src/__fixtures__/offline.ts`). With `REDIS_TEST_URL` set (CI starts a Redis for it), the swap quote store's tests also run against that Redis, on keys under `test:<random id>:` that they delete. Point it at a throwaway Redis, such as `redis-server --port 6391` and `REDIS_TEST_URL=redis://127.0.0.1:6391`. |
| `pnpm test:contract` | Runs the swap contract tests against the live Swaps API (production; `SODAX_ENV=canary` for canary). Quotes only: nothing is signed or sent. The Drift Check runs them against production; its scheduled and push runs go red when they fail. |
| `pnpm e2e:canary` | Makes one real 5 USDC swap between Arbitrum and Base through a running server's swap tools, signed by a funded test wallet (see below). |
| `pnpm e2e:bridge` | A bridge dry run through a running server's bridge tools: tokens, preview, and prepare from Arbitrum and from Solana. Signs nothing, needs no wallet. |

### Canary swap E2E

`.github/workflows/e2e-canary.yml` runs `pnpm e2e:canary` on demand only (manual dispatch), against a server it starts in the runner with `SODAX_ENV=canary`. Canary runs on mainnet chains, so it moves real funds: 5 USDC from whichever of Arbitrum and Base holds more to the other, so runs alternate. It never runs on pull requests. A failure posts the failing stage to Discord: `setup` means the swap never started (install, build or the server start failed, or an env value is missing or malformed); `read_wallet` means the balance reads failed; `balance_floor` means the wallet needs a top-up (USDC, or ETH for gas); `quote` means no ready quote came back, its steps weren't the USDC approve and swap this route needs, or its minimum output was under 97% of the amount. Nothing was signed in any of these. `send` means the swap wasn't sent, or the node refused it and no node had it (an approve may have been mined): check the logged swap hash, if there is one; `track` means a swap may be on chain and needs a look; `arrival` means it was solved but the funds haven't reached the destination yet. The script's output is printed after the run, and the server log after a failure, unless a secret (the API key, the wallet key with or without `0x`, an RPC URL's host or path) shows up in either: that fails the run on its own, Discord gets the stage `a secret in the logs`, and neither is printed.

The secrets live in the `canary-e2e` GitHub environment, limited to the default branch: `E2E_WALLET_PRIVATE_KEY` (a wallet used only here), `E2E_SODAX_API_KEY` (a canary key), `DISCORD_WEBHOOK_URL`, and optionally `SODAX_RPC_URL_42161` / `SODAX_RPC_URL_8453`, which the workflow passes to the server and the script as their `RPC_CONFIG`. `AMOUNT` is at most 20. A manual run with an amount the wallet doesn't hold makes a deliberate red run that sends nothing; a manual dry run only quotes, to check the environment and key before the wallet is funded.

To run it locally, start a server with `pnpm build && SODAX_ENV=canary API_KEY_ENFORCEMENT=off node dist/index.js` (not `pnpm start`, which loads `.env`), then `MCP_URL=http://127.0.0.1:3000/mcp?profile=swap SODAX_API_KEY=… pnpm e2e:canary` with `E2E_WALLET_PRIVATE_KEY` exported from `read -rs` (not typed on the command line, where shell history keeps it). `E2E_DRY_RUN=1` stops after the quote and needs no wallet. Don't run it while the workflow runs: both use the same wallet's nonces.

The workflow then runs `pnpm e2e:bridge` against the same server, started with `SODAX_BRIDGE_TOOLS_ENABLED=true`, whatever the swap did: it checks the bridge tools up to the transactions a wallet would sign, and that the Bridge API's builds still match the server's SDK. A failure there posts the stage `bridge dry run`. Locally: `SODAX_BRIDGE_TOOLS_ENABLED=true SODAX_ENV=canary node dist/index.js`, then `MCP_URL=http://127.0.0.1:3000/mcp?profile=bridge SODAX_API_KEY=… pnpm e2e:bridge`.

`pnpm e2e:money-market` drives the money market tools, by hand only: without a wallet it lists the reserves, reads a position and builds a supply up to the transactions a wallet would sign; with `E2E_WALLET_PRIVATE_KEY` it moves real funds, a supply, the position and a withdraw of it (and with `E2E_BORROW=1` a borrow and a repay of `"max"`, or of all the wallet holds when that is less, in between). Locally: `SODAX_MONEY_MARKET_TOOLS_ENABLED=true SODAX_ENV=canary node dist/index.js`, then `MCP_URL=http://127.0.0.1:3000/mcp?profile=moneyMarket SODAX_API_KEY=… pnpm e2e:money-market`.

`pnpm e2e:leverage` is the leverage tools' dry run, run by hand for now: the vaults, a deposit from Arbitrum built and checked up to the transactions a wallet would sign, and a withdraw from an address with no shares refused with `NO_SHARES`. Locally: `SODAX_LEVERAGE_TOOLS_ENABLED=true SODAX_ENV=canary node dist/index.js`, then `MCP_URL=http://127.0.0.1:3000/mcp?profile=leverage SODAX_API_KEY=… pnpm e2e:leverage`.

### Git hooks (husky + commitlint + lint-staged)

`pnpm install` installs the hooks automatically via the `prepare` script:

- **`pre-commit`** — runs `pnpm checkTs`, `pnpm test`, then `lint-staged` (which runs `biome check --write` on staged files, applying both formatting and safe lint fixes).
- **`commit-msg`** — runs `commitlint` against the [Conventional Commits](https://www.conventionalcommits.org/) spec. Messages like `feat: add X` pass; `bad message` is rejected.

To skip the hooks in a one-off emergency:

```bash
HUSKY=0 git commit -m "your message"
```

Don't make a habit of it — CI will still enforce the same checks on the PR.

### Environment Variables

The server auto-loads a `.env` file on startup (via Node's `--env-file-if-exists`
flag; the OpenTelemetry SDK that ships the logs needs Node ≥ 22.15.0). Copy `.env.example` to `.env` for local development;
if no `.env` exists, every variable falls back to the default below. In production,
Coolify injects these directly into the process environment.

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Server port |
| `TRANSPORT` | `http` | Transport mode (`http` or `stdio`) |
| `SODAX_ENV` | `production` | SODAX API host: `production` (`api.sodax.com`) or `canary` (`canary-api.sodax.com`). The relay stays on `api.sodax.com` in both: canary's relay is the testnet one. Anything else stops the server at startup. |
| `SODAX_API_KEY` | - | stdio only: the SODAX API key (`sodax_…`) forwarded on data API, solver and Swaps API calls; the swap tools need it. Ignored over HTTP, where each client sends its own `x-api-key`. |
| `MCP_PROFILE` | `all` | stdio only: the tool profile (`builder`, `swap`, `bridge`, `leverage`, `moneyMarket` or `all`); `--profile` wins. `bridge` stops the server at startup if `SODAX_BRIDGE_TOOLS_ENABLED=false`, `leverage` if `SODAX_LEVERAGE_TOOLS_ENABLED=false`, and `moneyMarket` if `SODAX_MONEY_MARKET_TOOLS_ENABLED=false`. |
| `SODAX_BRIDGE_TOOLS_ENABLED` | `true` | Kill switch for the bridge tools: `false` turns off the `bridge` profile (and the bridge tools in `all`). `true` or `false`; anything else stops the server at startup. |
| `SODAX_LEVERAGE_TOOLS_ENABLED` | `true` | Kill switch for the leverage-yield tools: `false` turns off the `leverage` profile (and the leverage tools in `all`). `true` or `false`; anything else stops the server at startup. |
| `SODAX_MONEY_MARKET_TOOLS_ENABLED` | `true` | Kill switch for the money market tools: `false` turns off the `moneyMarket` profile (and the money market tools in `all`). `true` or `false`; anything else stops the server at startup. |
| `SODAX_SWAP_TOOLS_ENABLED` | `true` | Kill switch for the swap tools: `false` turns them off without a redeploy of older code (`?profile=swap` then gets HTTP 400, `all` serves the builder tools). `true` or `false`; anything else stops the server at startup. |
| `API_KEY_ENFORCEMENT` | `enforce` | HTTP only: checks each `x-api-key` against api-auth's keyset (see [API Key](#api-key)). `enforce` refuses a key that fails, `monitor` only records the verdict (`caller.key_check`), `off` checks the key's shape alone. Unless `off`, the server needs the two `API_AUTH_*` values below or it doesn't start. `off`, `monitor` or `enforce`; anything else stops the server at startup. stdio checks the shape alone. |
| `API_AUTH_URL` | - | api-auth's base URL, `https://auth.sodax.com` in production. `https` only (`http` on localhost). |
| `API_AUTH_TOKEN` | - | An api-auth verifier token: it can read the keyset, which holds key hashes, and nothing else. Secret: the deployment's env only. |
| `API_AUTH_POLL_INTERVAL_MS` | `15000` | How often the keyset is polled; also how long a revoked key keeps working while polls succeed. |
| `API_AUTH_POLL_TIMEOUT_MS` | `5000` | The timeout of one keyset poll. |
| `SODAX_SWAP_USD_WARN` | `10000` | A quote worth more than this many USD (solver oracle price) tells the agent to confirm the amount with the user. It never blocks. A positive number; anything else stops the server at startup. |
| `RPC_CONFIG` | SDK defaults | The RPCs the swap tools read chains through (track, cancel, balances, the quote's NEAR storage and Stellar trustline checks, and the swap tx it builds on a non-EVM chain), in the SODAX backend's format, so the backend's value works as is: a JSON object keyed by chain key, in the SDK's field names (in a `.env` file, wrap it in single quotes): `{"sonic":{"rpcUrl":"https://…"},"0x89.polygon":{"rpcUrl":"https://…"},"sui":{"grpc_url":"https://…"},"stellar":{"horizonRpcUrl":"https://…","sorobanRpcUrl":"https://…"}}`. A chain or field it leaves out keeps the SDK's public default. Sonic's entry also carries the hub reads, and must serve `eth_simulateV1` (a money market action from Sonic is simulated after its approve with it, and refused where the RPC can't; the log names it); Bitcoin's is an Esplora-style API such as mempool.space, not a node; Injective's is taken but has no effect (the SDK uses fixed endpoints). Of the non-EVM transactions only Solana's is read back on its chain when tracked, since the relay takes its payload unchecked; any other is checked by the swap or bridge service, and a money market action's by the relay alone. Set Polygon, Ethereum, Hedera and Solana in production: their public defaults are unreliable, and Solana's limits requests per IP, while tracking reads every Solana transaction it follows. URLs are `https://` only. The server never stops over this value: it skips what it can't apply (an unknown chain or field, a URL that isn't `https://`) with one warning naming it, never its value. The old `SODAX_RPC_URL_*` variables are no longer read, and a warning names any still set. Tools never take an RPC URL as input. |
| `REDIS_URL` | - | Keeps the records of prepared swaps and bridges in Redis, so a restart or a deploy keeps them (see [Operating the swap tools](#operating-the-swap-tools)): `redis://[user:password@]host:port[/db]`, or `rediss://` for TLS. Unset, they're kept in memory. Read only while the swap or bridge tools are on. Anything but a `redis://` or `rediss://` URL stops the server at startup. Secret: it holds the Redis password, and the server never logs it. |
| `SODAX_PARTNER_FEE_ADDRESS`, `SODAX_PARTNER_FEE_BPS` | - | stdio only: the partner fee on swaps and bridges (see [Partner fee](#partner-fee)). Ignored over HTTP. |
| `NODE_ENV` | - | Set to `production` for deployment |
| `LOG_LEVEL` | `info` | Log verbosity. One of `trace`, `debug`, `info`, `warn`, `error`, `fatal`. |
| `DISCORD_WEBHOOK_URL` | - | Discord webhook for runtime alerts: server status (start/stop), significant errors (uncaught/unhandled), API-drift summaries and the swap alerts (see *Operating the swap tools*). Empty/unset = silent (staging/local). |
| `OTEL_LOGS_ENABLED` | - | `true` ships every log record to SODAX unified logging over OTLP as well as stderr; anything else, stderr only. With it set, the next three are required: a missing or bad one warns at startup and leaves shipping off. |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | - | The log gateway's URL: the full `/v1/logs` URL, used as given, or the gateway's bare origin, which gets `/v1/logs` appended; a trailing slash is dropped. `https` unless `DEPLOYMENT_ENV=dev`. |
| `OTEL_LOGS_TOKEN` | - | The bearer token for that gateway, one per environment. Secret: the deployment's env only. The server sends it as its only header: `OTEL_EXPORTER_OTLP_HEADERS` / `OTEL_EXPORTER_OTLP_LOGS_HEADERS` must stay unset. |
| `DEPLOYMENT_ENV` | - | `prod`, `canary`, `staging` or `dev`: the `deployment.environment` the records carry. `staging` is the server that follows `development`. Independent of `SODAX_ENV`, which picks the API host: the test server runs `SODAX_ENV=canary` with `DEPLOYMENT_ENV=staging`. |
| `ORIGIN` | - | The host's label, as `sodax.origin` on the records. Optional. |
| `GIT_SHA`, `SOURCE_COMMIT` | package version | The running commit, the records' `service.version` (`GIT_SHA` first). The Docker image sets `GIT_SHA` from the `SOURCE_COMMIT` build argument, which Coolify passes when "Include Source Commit in Build" is on. A value that isn't a git sha is ignored. |

## Deployment

### Environments

The server is deployed via Coolify with a branch-based promotion flow:

- **Production** — tracks `master`, serves https://mcp.sodax.com
- **Staging** — tracks `development` (internal-only)

Promotion flow:

1. Feature branches → PR into `development` → auto-deploys to **staging** on merge.
2. `development` → PR into `master` → auto-deploys to **production** on merge.

Hotfixes can branch off `master` and PR directly into `master`, then be merged back into `development`.

### Docker

```bash
docker build -t sodax-mcp .
docker run -p 3000:3000 -e API_KEY_ENFORCEMENT=off sodax-mcp
```

A server of your own checks keys by default, which needs an api-auth verifier token: set `API_KEY_ENFORCEMENT=off`
(here, or in the `.env` Compose reads), or `API_AUTH_URL` and `API_AUTH_TOKEN`.

### Docker Compose

```bash
docker-compose up -d
```

### Deployment notes

Coolify builds the `Dockerfile`, the same image CI builds. The image sets `NODE_ENV=production`; `PORT` defaults to
3000. With Coolify's "Include Source Commit in Build" on, the image also sets `GIT_SHA`, the version the log records
carry (see [Logging](#logging)). `nixpacks.toml` is kept for a nixpacks build, which sets no `GIT_SHA`.

### Operating the swap tools

A prepared swap or bridge leaves a record for its track and cancel calls: the data submit-tx takes back, the key that prepared it, and facts set once (when it was first tracked, the cancel its user sent once read on its chain, and the deposit relayed for its refund). Records live in the server's memory, where a restart loses them, unless `REDIS_URL` keeps them in Redis (below). `GET /health` says which: `swapQuotes.store` and `bridges.store` are `memory` or `redis`, with `open` (the records kept) and `openUntil` (when the last of them expires).

- A swap's record lives until 32 minutes past its deadline (30 of grace, 2 for its last answer); a bridge's 80 minutes from its prepare (5 to send, 30 of grace, 45 of tracking). A store holds at most 10,000 records and evicts none: a full one refuses new prepares (`RATE_LIMITED`, `reason: "store"`) until records expire. There is no cap per API key, so one key can fill it; keys are enforced, so find it by `caller.key_hash` on the tool-call records and revoke it.
- A lost record only matters if its transaction was sent and never tracked: track then answers `not_found`, and nothing has submitted it. The swap or bridge service doesn't know the transaction, so a person relays it (`sodax_relay_submit_tx`; the chain's relay id is in `sodax_get_relay_chain_id_map`). Solana's chain keeps only the hash of the relay data, so the relay takes the data too (`data`): each prepare from Solana logs it ("Kept the relay data of a prepare whose chain commits only its hash", found by its `quote.id`, `bridge.id` or money market `action.id`). A transaction already submitted is the service's from then on, record or not. A lost record also takes the cancel away (`not_found`): a swap on the hub that isn't filled is refunded by the swap service once its deadline passes, so only an early cancel is lost.
- A deploy that loses records (any restart while they live in memory, or a release that changes their layout, Redis or not) goes by one procedure. The person who merges (into `development` for staging, into `master` for production; a merge deploys at once) does the wait:
  1. Read `GET /health` and wait until its `openUntil` has passed: new prepares keep pushing it later, so pick a quiet moment.
  2. Read it again right before merging, and merge only if `open` is `0` for every store. Otherwise go back to 1. Post that read in the release's PR: its time, and `open` for every store.
  3. The minutes until the new server is up are the only window left, and prepares aren't paused for it: anything prepared then is lost with its record. One sent and not tracked before the restart answers `not_found` after it, and is relayed by hand (above); one not sent yet is prepared again.

  With Redis and the same layout a restart loses nothing, so there is nothing to wait for. Run one replica all the same: the in-process memos (a recent submit, a checked transaction, calls in flight), the rate limits and the alert caps are each server's own.
- Set `DISCORD_WEBHOOK_URL` in production. In memory, the stop message and a crash alert say how many records were lost (a kill without SIGTERM, such as running out of memory, sends nothing). Three kinds of operator alert remain, the first two sharing 5 an hour: a sent transaction submit-tx refused for good ("Sent transaction refused by submit-tx: check it and relay it by hand"), a sent transaction stuck where only a person can move its funds on (`funds_stuck`, with its `reason`: one that sends more than one SODAX transfer, a deposit the hub took but couldn't go on with, a money market withdraw or borrow the pool can't be confirmed to have carried out (`failed`), one still waiting past its wait (`stalled`)), and tool errors that point at a bug or a broken upstream (5 an hour). Past its cap an alert is held and listed in one post at the end of the hour; past 12 held per cap it is only in the logs (`alert: <kind>`). The swap and bridge services page their own operators for a transaction they give up on.
- A vault deposit's or withdraw's record lives as a swap's does, and in its own store.
- A money market action's record is kept in its own store too, for 5 minutes of signing, 30 more in which a late send is still submitted, and the 45 minutes it is followed for.
- `SODAX_SWAP_TOOLS_ENABLED=false`, `SODAX_BRIDGE_TOOLS_ENABLED=false`, `SODAX_LEVERAGE_TOOLS_ENABLED=false` and `SODAX_MONEY_MARKET_TOOLS_ENABLED=false` turn a toolset off without a rollback. Either takes a restart, so in memory the same procedure applies.

#### Keeping the records in Redis

- Run Redis as its own resource, one per environment, outside this app's deploy unit: deploying the server must not restart it. Settings: a pinned image (CI tests against `redis:8.2.10-alpine`), `appendonly yes` so a Redis restart keeps the records, `maxmemory-policy noeviction` so a full Redis refuses new records rather than evicting a live one, a password, and the internal network only: never a public port. One Redis, not a cluster. No backups: a record lives a couple of hours at most. Size: at most 10,000 swap records of about 4 KB, 10,000 bridge records of about 1 KB, 10,000 vault swap records of about 4 KB and 10,000 money market records of about 1 KB, so about 100 MB.
- The keys start with `sodax-mcp:swaps:v2:<SODAX_ENV>:`, `sodax-mcp:bridges:v2:<SODAX_ENV>:`, `sodax-mcp:leverage:v1:<SODAX_ENV>:` and `sodax-mcp:moneyMarket:v1:<SODAX_ENV>:`, so a canary record can't reach production even on a Redis shared by mistake; nothing else should write there. Each record is a hash that Redis expires a minute after the record's own expiry, and a sorted set of ids by expiry counts them. Only plain commands are used, in transactions. A record's expiry is weighed by the server's clock: where two servers share a Redis for a moment (an old and a new one during a deploy), their clocks need to be synced (NTP). Keys of the earlier `quotes:v1` / `bridges:v1` layout are never read again and expire by themselves.
- At startup the server waits up to 5 seconds for Redis to connect, then starts without it. If Redis can't be reached, new prepares are refused and track and cancel return a retryable error (`UPSTREAM_UNAVAILABLE`); the server never falls back to memory. `/health` shows `swapQuotes.reachable: false` and the logs warn at most once a minute.
- This release changed the record layout and its keys (`swaps:v2`, `bridges:v2`): a swap or bridge prepared before the deploy can't be tracked after it, with Redis too. Deploy it by the procedure above, whichever store the server runs with.
- Rollout: ship with `REDIS_URL` unset (no change), set it on staging, check that `/health` shows `swapQuotes.store: "redis"` and make one swap, then do the same in production. Setting it takes a restart, which still loses the records in memory: follow the procedure above. Rollback: unset `REDIS_URL` by the same procedure; the records in Redis stay until they expire, so setting it again before then finds them.

### Operating the API key check

The server polls api-auth's keyset every 15 seconds and checks keys against the copy it holds, so api-auth is never
on a request's path.

- A failed poll keeps the last keyset: while api-auth can't be reached, a key revoked or created since then is
  judged as it was. After 5 minutes without a successful poll, Discord gets "api-auth keyset polls are failing", and a
  second message when polls recover. `GET /health` shows `apiKeyVerification` (`mode`, `hasSnapshot`,
  `snapshotAgeMs`, `consecutivePollFailures`).
- A failed first poll doesn't stop the server: until a poll succeeds, the `swap` profile gets 503 and the default
  profile the builder tools only (in `monitor`, nothing is refused).
- Before a release that turns the check on, put a verifier token in api-auth's `API_AUTH_VERIFIER_TOKENS` and set
  `API_AUTH_URL` and `API_AUTH_TOKEN` here: without them the new version doesn't start.
- After the release: `GET /health` shows `"mode": "enforce"`, `"hasSnapshot": true` and no failures; a made-up
  `sodax_…` key on `/mcp?profile=swap` gets 403 `API_KEY_UNKNOWN`; a real key gets the swap tools.
- `API_KEY_ENFORCEMENT=off` (or `monitor`) turns the refusals off. It takes a restart.

## Logging

Logs go to stderr as JSON (one line per record, URLs and keys redacted). With `OTEL_LOGS_ENABLED=true` the same records also ship to unified logging, with `SeverityText` in lowercase (`info`, `warn`, `error`) as the backend sends it. Every record of one HTTP request (or one stdio tool call) carries `request.id`, so a call can be followed from the agent's request to the answer; a swap's quote, track and cancel calls are joined by `quote.id`, `tx.hash` and `intent.hash`. Each MCP response carries its request's id in an `X-Request-Id` header, for a builder to quote when reporting a problem (over SSE, the tool calls' ids are on the `POST /messages` responses, not on the stream), and calls to SODAX's own APIs send it in the same header. Names follow the OpenTelemetry conventions where one exists. The records to query and alert on:

| Record | Level | When | Attributes |
|---|---|---|---|
| `HTTP request` | info (`debug` for a limiter's 429, which `Rate limited` stands for) | each MCP request (`/mcp`, `/messages`, `/sse`), the ones a guard refuses included | `http.request.method`, `http.route`, `http.response.status_code`, `duration.ms`, `mcp.method.name`, `error.type` (the guard that refused it), `mcp.profile` (not on `/messages`, which runs with its SSE session's), `caller.key_status` (`valid`: a SODAX key's shape; `malformed`; `missing`), `caller.key_hash` with a valid key, `caller.key_check` with a valid key while keys are checked (`ok`, `unknown_key`, `suspended`, `insufficient_scope`, `snapshot_unavailable`), `caller.org_id` when the key matched, `user_agent.original`; on `initialize`, `mcp.client.name`, `mcp.client.version` and `mcp.protocol.version`; `client.ip_hash` only with `POSTHOG_CLIENT_ID_SECRET` set (the plain hash could be reversed to the IP) |
| `Tool call` | info for the caller's failure, `warn` for one on SODAX's side, `error` for a bug | each tool call, and each call the SDK refuses before a handler runs | `gen_ai.tool.name` (`other` for a name the server doesn't have), `tool.outcome` (`ok` or `error`), `error.type`, `duration.ms`, `caller.key_hash` with a key, `caller.key_check` and `caller.org_id` as on `HTTP request`; swap tools add `swap.status`, `quote.id`, `tx.hash`, `hub_tx.hash`, `intent.hash`, `chain.key`, `dst_chain.key`, `swap.usd_bucket`; a bug adds `exception.type` and its stack frames, never its message |
| `Upstream call` | info, `warn` on failure | each call to the SODAX APIs, the solver, the relay and the docs MCP | `http.request.method`, `server.address`, `url.template` (static segments kept, parameters masked), `http.response.status_code`, `duration.ms`, `error.type` |
| `Chain read` | info, `warn` on failure | each bounded SDK or RPC read | `sdk.call`, `chain.key`, `duration.ms`, `error.type` |
| `Submitted a swap deposit`, `Submitted a bridge deposit` | info | track handed a sent transaction to the swap or bridge service | `chain.key`, `quote.id` or `bridge.id`, `tx.hash` |
| `Relayed an expired swap deposit for refund` | info | the swap service refused a deposit past its deadline, and track relayed it to the hub so it is refunded | `chain.key`, `quote.id` |
| `SSE session opened` | info | `GET /sse` opens a session; its `HTTP request` record comes when it closes | `mcp.session.id_hash`, also on the session's `GET /sse` and `POST /messages` records |
| `SODAX MCP server started` | info | boot | `mcp.transport`, `server.port` (HTTP), `app.version`, `sodax.env`, `swap_tools.enabled`, `rpc_overrides.chains` (chain keys only), `posthog.enabled`, `discord.enabled`, `log.level`, `key_check.mode` (HTTP), `partner_fee.set` (stdio) |
| `Keyset updated` | info | a keyset poll brings a new version | `keyset.version`, `keyset.key_count` |
| `Keyset poll failed` | warn | each failed keyset poll; the last keyset stays in use | `keyset.poll_failures` (in a row), `keyset.age_ms` (since the last successful poll), `error.message` |
| `Started without an api-auth keyset: …` | warn | boot, when the first keyset poll fails | `key_check.mode` |
| `RPC_CONFIG entries this server can't apply` | warn | boot, when `RPC_CONFIG` has an entry this server skips (those chains use their public RPC) | `rpc_config.skipped` (chain keys and field names only, never a value) |
| `SODAX_RPC_URL_* is no longer read: set RPC_CONFIG` | warn | boot, when an old RPC variable is still set (it has no effect) | `rpc_config.legacy` (the variable names) |
| `SODAX SDK warning`, `SODAX SDK error` | warn, error | the SDK's own log lines | `sdk.message` (URLs stripped) |
| `Swaps API call failed` | warn | a Swaps API error answer | `url.template`, `http.response.status_code`, `upstream.code`, `upstream.message` (ids masked) |
| an operator alert, titled by its kind | error | someone should look: a sent transaction submit-tx refused for good or stuck (`funds_stuck`), a swap or bridge the service built wrong (`SWAP_MISMATCH`, `BRIDGE_MISMATCH`) or quoted off market (`PRICE_OFF_MARKET`), a tool's unexpected failure. It also goes to Discord, which shows the first 12 characters of `caller.key_hash` | `alert` (the kind), `product`, `chain.key`, `tx.hash`, `record.id`, `gen_ai.tool.name`, `error.type`, `reason`, `caller.key_hash` |
| `Rate limited` | warn | a limiter's first refusal per client per window | `http.route`, `rate_limit.limit`, `rate_limit.window_ms`, `client.ip_hash` as above |
| `Unified logging heartbeat` | info | every five minutes, whatever `LOG_LEVEL` says | `unified_logging.written`, `unified_logging.exported`, `unified_logging.failed`, and the gauges `swap_quotes.open`, `sse.sessions`, `process.memory.rss_bytes`, `process.memory.heap_used_bytes`, `event_loop.delay_p99_ms` (since the last beat), `swap_catalog.age_s` (the catalog refreshes when a swap tool asks, so it grows on an idle server), `docs_proxy.healthy` (the latest probe of docs.sodax.com, at most 10 minutes old), `keyset.age_s` and `keyset.poll_failures` while keys are checked; `unified_logging.gauges_failed` when they couldn't be read |

A record's body is a constant (`Body = 'Tool call'`); what varies is in its attributes. One failure is one record of each kind: the data services don't log what `Upstream call`, `Chain read` and `Tool call` already say.

`error.type` says why:

- **`HTTP request`**, the guard that refused it: `UNKNOWN_PROFILE`, `SWAP_PROFILE_OFF`, `API_KEY_REQUIRED`,
  `API_KEY_MALFORMED`, `API_KEY_UNKNOWN`, `ORG_SUSPENDED`, `API_KEY_SCOPE`, `KEY_CHECK_UNAVAILABLE`, `INVALID_PARTNER_FEE`, `SSE_KEY_MISMATCH`, `SSE_SESSION_LIMIT`, `SSE_SESSION_NOT_FOUND`,
  `BATCH_TOO_LARGE`, `RATE_LIMITED`, `METHOD_NOT_ALLOWED`, `INVALID_JSON`, `BODY_TOO_LARGE`, `INVALID_REQUEST`,
  `INTERNAL`. A refusal the MCP SDK's transport sends itself (406, 415) has only its status.
- **`Tool call` the SDK refused** before a handler ran: `TOOL_NOT_FOUND`, `INVALID_ARGUMENTS`, `TOOL_DISABLED`,
  `TOOL_CALL_REFUSED`.
- **A swap tool's failure**: the code the tool returned.
- **A data or docs tool's failure**, by its cause:
  - `UPSTREAM_NOT_FOUND`, `UPSTREAM_4XX`, `UPSTREAM_5XX`, `UPSTREAM_TIMEOUT`, `UPSTREAM_UNREACHABLE`,
    `UPSTREAM_BAD_RESPONSE`;
  - `RATE_LIMITED` (a 429 on the caller's key) or `UPSTREAM_RATE_LIMITED` (a 429 on a keyless call, so this
    server's shared egress);
  - `INVALID_INPUT`;
  - `DOCS_RPC_ERROR`, `DOCS_TOOL_ERROR`, `DOCS_UNAVAILABLE` (a 4xx from the docs server: its endpoint moved or gone);
  - `INTERNAL` when nothing explains it.

A `Tool call` is at `warn` when the failure is on SODAX's side: `UPSTREAM_RATE_LIMITED`, `UPSTREAM_5XX`,
`UPSTREAM_TIMEOUT`, `UPSTREAM_UNREACHABLE`, `UPSTREAM_BAD_RESPONSE`, `DOCS_UNAVAILABLE`, `UPSTREAM_UNAVAILABLE`,
`CHAIN_UNAVAILABLE`, `SWAP_MISMATCH`, `PRICE_OFF_MARKET`, `INTERNAL`.

Export is batched and bounded: a gateway outage drops records and never slows a tool call; a stop or crash flushes what it can; a failure to start leaves the logs on stderr and the server serving. `GET /health` reports `unifiedLogging` (`on`, records `written`, `exported` and `failed`, `lastFailureAt`), so a token or allowlist problem shows there before Grafana; the heartbeat keeps a quiet server from looking like a stopped producer. A batch the gateway accepted but partly rejected counts as exported and is logged as a warning. The hub's `unified-logging-connect` skill has the connect check.

## API Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /` | Landing page |
| `GET /api` | Server info, tool list and profiles |
| `GET /health` | Health check; `swapQuotes` says where swap quotes are kept (`store`: `memory` or `redis`) and counts the records kept (`open`, until `openUntil`): every quote prepared and not yet expired, sent or not, delivered or not, which in memory a restart would lose, or says `reachable: false` when Redis doesn't answer and `refused: true` when it answers that read with an error (a wrong password, say); `bridges` says the same of bridge builds, `leverageQuotes` of vault deposits and withdraws, and `moneyMarketActions` of money market actions; `unifiedLogging` says whether log shipping is on and how many records were written, arrived or failed |
| `POST /mcp` | MCP endpoint (streamable HTTP); `?profile=` picks the tools |
| `GET /sse` | SSE endpoint (legacy transport) |
| `POST /messages` | SSE message endpoint |

### Errors and limits

`/mcp` answers HTTP errors with a JSON-RPC error, `{"jsonrpc":"2.0","error":{"code":…,"message":"…"},"id":null}`.
Read `error.message`; `error` is an object here.

Every MCP response carries an `X-Request-Id` header (over SSE, on the `POST /messages` responses). Quote it when
reporting a problem: the server's logs find the request by it.

| Status | On `/mcp` | `error.code` |
|--------|-----------|--------------|
| 400 | Invalid JSON | -32700 |
| 400 | A batch of more than 10 messages | -32600 |
| 405 | `GET /mcp`: there is no standalone stream | -32000 |
| 413 | A body over 100 kB | -32600 |
| 429 | A rate limit | -32000 |
| 500 | A server error | -32603 |

The `swap` profile's key refusals come before any MCP message, all with -32000: 403 for no key, a value that isn't a
SODAX key, an unknown or revoked key, a suspended organisation or missing scopes, and 503 while the server can't check
keys yet. Never 401, which MCP clients take as a cue to start OAuth. The same refusal answers a `POST /messages` of an
SSE session with the swap tools whose key fails after it opened.

On `/sse` and `/messages`, the rate limits, an unknown session and server errors answer `{"error":"…"}`; the SSE
transport's own errors (a message it can't parse, for one) are plain text.

Limits are per client IP (IPv6 per /56): 100 requests a minute on all routes, and 60 a minute on `/mcp`, `/sse` and
`/messages`, where each message of a `/mcp` batch counts. A rate-limit 429 carries `Retry-After` and `RateLimit-*`
headers. SSE allows 10 open sessions per client and 200 in all, and closes a session after an hour without a message.

## Related

- **SODAX** — [sodax.com](https://sodax.com)
- **SDK Documentation** — [docs.sodax.com](https://docs.sodax.com) (proxied automatically)

## License

MIT
