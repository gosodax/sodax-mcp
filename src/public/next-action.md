# The nextAction contract

Every swap, bridge, leverage and money market tool result, errors included, carries one `nextAction`: what happens next and who does it.
`nextStep` says the same as an instruction in a sentence; both come from one decision, so they don't disagree.
`terminal` is true exactly when the action is `done`, and `outcome` then says where the funds ended up: `succeeded`,
`sent` (on their way to the recipient, by a last step this server can't see), `cancelled`, `refunding`, `held` (not
lost, and SODAX's team takes it from here: it recovers funds held on the way; a money market withdraw or borrow the
pool didn't carry out moved nothing) or `unknown`. Each type's fields are in the JSON Schema served as the MCP
resource `sodax://next-action/schema`.

There are four types. None contains another action, and every call is given with its arguments in full.

| `type` | Who acts | What to do |
|---|---|---|
| `call_tool` | the agent | Call `tool` with `args`, `afterSec` seconds from now. |
| `ask_user` | the user | Ask `question`. With `options`, the user picks one: make that option's `call` as it is. With `answer`, the user gives the fields it names: add them to `answer.call`'s `args` and make that call. With neither, the user has something to do outside these tools; once they have, make `retry` if there is one. |
| `wallet_send` | the user's wallet | Show `confirm` to the user. Once they agree, the wallet sends the result's `steps` in order, each mined successfully before the next (or its `batch` in place of the steps that names). Right after the last is broadcast, call `afterSend.tool` with `afterSend.args` plus that transaction's hash as the field `afterSend.needs` names. |
| `done` | nobody | Nothing more to call. Tell the user what `nextStep` says. |

What to keep to:

- **Arguments.** Use each call's `args` as given. The only values to add are the fields an `ask_user`'s `answer`
  names and the hash a `wallet_send`'s `afterSend.needs` names. Never carry arguments over from an earlier call.
- **Waiting.** Nothing here is counted. While a swap, bridge, vault deposit or withdraw, or money market action waits, the result is a `call_tool` of the same tool;
  the server knows how long it has waited and answers `needs_support` once that is too long, with SODAX's operators
  alerted. A failure that may pass is a `call_tool` of the same call; the server ends it with a `done` once it has
  kept failing too long (a few minutes before anything was sent; after, half an hour, or sooner once the transfer's
  own wait is over).
- **Sending.** Don't start a `wallet_send` past its `expiresAt`: prepare again. Save `afterSend`'s arguments and the
  hash the moment the last step is broadcast, and make that call even if the quote has just expired or the receipt
  then fails: it is the call that hands the transaction to SODAX. A wallet that batches (EIP-5792) may send the
  result's `batch` instead: `batch.method` with `batch.params` plus `calls`, the `{to, value, data}` of each step
  `batch.replaces` names, in order, once any step it doesn't replace is mined. From a batch, save the batch id at once and use the
  transaction hash `wallet_getCallsStatus` reports, never the batch id.
- **Never send again.** After a `wallet_send`, no result asks for the swap, the bridge, the vault deposit or withdraw, or the money market action to be sent a second time,
  and none should be: a result that can't say where the funds are sends the user to SODAX's help desk with the
  transaction hash and the result's `requestId`. The one exception is a result that says the transaction itself
  failed on chain: it moved nothing, and only that result may let the user prepare again.
- **Money market.** A supply, repay, borrow or withdraw is not an intent: it has no cancel, and nothing it sent comes
  back by itself. A withdraw or a borrow that would leave the position's health factor under 1.5 carries
  `low_health_factor` in its `confirm.warnings`: the user agrees to it before their wallet opens.
- **Cancels.** A cancel only gets the funds back sooner: a swap or vault deposit nobody fills will be refunded after
  its deadline anyway. A sent cancel's hash is read on its chain before it is kept: one not mined yet is asked for
  again until the deadline; one that failed on chain or isn't this intent's cancel is refused and nothing is kept (a
  cancel that failed on chain cancelled nothing, and its result says to build another). Once one is kept no other is
  built, even when a call leaves the hash out, and track follows it. From the deadline on nothing is cancelled: the
  funds will be refunded. A failed one a cancel would get back sooner asks whether to cancel or wait for the refund;
  waiting calls track again, which follows it to the refund. One whose cancel isn't served is followed there as a wait.
- **No contract.** A result with no `nextAction` came from the MCP SDK refusing the arguments before the tool ran (a
  text error with no `structuredContent`): fix the arguments only when the message says the input was invalid,
  otherwise stop, keeping any hash already sent.

The text content of a result starts with `Next: ` and the instruction, then the full result as JSON;
`structuredContent` is that same result.
