/** NEAR as a swap source. */

import { RPC_CALL_TIMEOUT_MS, bounded, spokeClients } from "../../sodax.js";
import { ActionError, SOURCE_WORDS } from "../errors.js";
import { ask } from "../recovery.js";
import { base58Hash, nonEvmAdapter } from "./nonEvm.js";

export const NEAR = nonEvmAdapter({
  family: "NEAR",
  txHash: { format: "a base58 hash", spell: base58Hash(32) },
  // Its swap tx is built without a read, so a dead RPC would only show after it was sent: the final block's height first.
  probe: chainKey =>
    bounded({ label: "block number", chainKey, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
      const block = await spokeClients().near.rpcProvider.viewBlock({ finality: "final" });
      return BigInt(block.header.height);
    }),
  // An Ethereum-style account sends through a relayer to its own account contract: nothing shows the swap and bridge
  // services follow a deposit made that way, so none is prepared.
  checkSender(address, product, field = "fromAddress") {
    if (!address.startsWith("0x")) return;
    throw new ActionError(
      "INVALID_ADDRESS",
      `${SOURCE_WORDS[product].many} from an Ethereum-style (0x) NEAR account aren't supported here.`,
      {
        explain: "A named NEAR account (such as alice.near) or a 64-hex implicit one can send.",
        details: { field },
        recovery: ask(field),
      },
    );
  },
});
