/**
 * The drift check's data: the data-API endpoints each MCP tool wraps, those left
 * without a tool, and the swap, bridge and leverage-yield routes the MCP calls.
 * A leaf, so the API client can read its route templates without loading the check.
 */

import { SODAX_BRIDGE_BASE_URL, SODAX_LEVERAGE_BASE_URL, SODAX_SWAPS_BASE_URL } from "../constants.js";

export type EndpointKey = string; // e.g. "GET /solver/orderbook"

export interface ContractEntry {
  /** The MCP tool that wraps the endpoint: its input schema gives the params. */
  tool: string;
  /** Only where the API's required set differs from the tool's. */
  requiredParams?: string[];
  /**
   * Params the tool accepts that are NOT query/path params on THIS endpoint —
   * used when a single tool wraps multiple endpoint variants and the extra
   * param is a routing switch between them. Suppresses the "tool declares
   * param X not in spec" warning for the listed names on this endpoint only.
   */
  allowToolExtra?: string[];
  /**
   * Expected top-level property names in the 200 response schema.
   * Omit when the endpoint returns a primitive, a dynamic map, or when the
   * spec provides no object schema — those are reported as "uncovered".
   */
  responseFields?: string[];
}

/**
 * The drift-check contract: the MCP tool behind each endpoint and the spec's
 * response fields as of first write. When upstream drifts, the check flags
 * the diff so a human updates either the tool or this map.
 */
export const TOOL_CONTRACT: Record<EndpointKey, ContractEntry> = {
  "GET /config/all": { tool: "sodax_get_all_config" },
  "GET /config/relay/chain-id-map": { tool: "sodax_get_relay_chain_id_map" },
  "GET /config/spoke/chains": { tool: "sodax_get_supported_chains" },
  "GET /config/spoke/all-chains-configs": { tool: "sodax_get_all_chains_configs" },
  "GET /config/hub/assets": {
    tool: "sodax_get_hub_assets",
    allowToolExtra: ["chainId"],
  },
  "GET /config/hub/:chainId/assets": { tool: "sodax_get_hub_assets" },
  "GET /config/swap/tokens": {
    tool: "sodax_get_swap_tokens",
    allowToolExtra: ["chainId"],
  },
  "GET /config/swap/:chainId/tokens": {
    tool: "sodax_get_swap_tokens",
    responseFields: ["symbol", "name", "address", "decimals"],
  },
  "GET /config/money-market/tokens": {
    tool: "sodax_get_money_market_tokens",
    allowToolExtra: ["chainId"],
  },
  "GET /config/money-market/reserve-assets": { tool: "sodax_get_money_market_reserve_assets" },
  "GET /config/money-market/:chainId/tokens": {
    tool: "sodax_get_money_market_tokens",
    responseFields: ["symbol", "name", "address", "decimals"],
  },
  "GET /amm/nft-positions": {
    tool: "sodax_get_amm_positions",
    responseFields: ["items", "pagination"],
  },
  "GET /amm/pools/:chainId/:poolId/candles": {
    tool: "sodax_get_amm_pool_candles",
    responseFields: ["poolId", "chainId", "interval", "from", "to", "candles"],
  },
  "GET /intent/tx/:txHash": {
    tool: "sodax_get_transaction",
    responseFields: [
      "intentHash",
      "txHash",
      "logIndex",
      "chainId",
      "blockNumber",
      "open",
      "intent",
      "events",
      "packetData",
    ],
  },
  "GET /intent/user/:userAddress": {
    tool: "sodax_get_user_transactions",
    responseFields: ["items", "total", "offset", "limit"],
  },
  "GET /intent/:intentHash": {
    tool: "sodax_get_intent",
    responseFields: [
      "intentHash",
      "txHash",
      "logIndex",
      "chainId",
      "blockNumber",
      "open",
      "intent",
      "events",
      "packetData",
    ],
  },
  "GET /solver/orderbook": {
    tool: "sodax_get_orderbook",
    responseFields: ["total", "data"],
  },
  "GET /solver/volume": {
    tool: "sodax_get_volume",
    // The tool asks for both tokens; the API requires neither.
    requiredParams: [],
    responseFields: ["items", "nextCursor", "hasMore"],
  },
  "GET /solver/volume/stats": {
    tool: "sodax_get_volume_stats",
    responseFields: ["filledCount"],
  },
  "GET /solver/intents/:intentHash": { tool: "sodax_get_solver_intent" },
  "GET /moneymarket/position/:userAddress": {
    tool: "sodax_get_user_position",
    responseFields: ["userAddress", "positions"],
  },
  "GET /moneymarket/asset/all": {
    tool: "sodax_get_money_market_assets",
    responseFields: [
      "reserveAddress",
      "aTokenAddress",
      "variableDebtTokenAddress",
      "totalATokenBalance",
      "totalVariableDebtTokenBalance",
      "totalBorrowers",
      "totalSuppliers",
      "liquidityRate",
      "variableBorrowRate",
      "stableBorrowRate",
      "liquidityIndex",
      "variableBorrowIndex",
      "blockNumber",
      "symbol",
      "isActive",
      "isFrozen",
      "isBorrowingEnabled",
      "isPaused",
    ],
  },
  "GET /moneymarket/asset/:reserveAddress": {
    tool: "sodax_get_money_market_asset",
    responseFields: [
      "reserveAddress",
      "aTokenAddress",
      "variableDebtTokenAddress",
      "totalATokenBalance",
      "totalVariableDebtTokenBalance",
      "totalBorrowers",
      "totalSuppliers",
      "liquidityRate",
      "variableBorrowRate",
      "stableBorrowRate",
      "liquidityIndex",
      "variableBorrowIndex",
      "blockNumber",
      "symbol",
      "isActive",
      "isFrozen",
      "isBorrowingEnabled",
      "isPaused",
    ],
  },
  "GET /moneymarket/asset/:reserveAddress/borrowers": {
    tool: "sodax_get_asset_borrowers",
    responseFields: ["borrowers", "total", "offset", "limit"],
  },
  "GET /moneymarket/asset/:reserveAddress/suppliers": {
    tool: "sodax_get_asset_suppliers",
    responseFields: ["suppliers", "total", "offset", "limit"],
  },
  "GET /moneymarket/borrowers": {
    tool: "sodax_get_all_borrowers",
    responseFields: ["borrowers", "total", "offset", "limit"],
  },
  "GET /partners": {
    tool: "sodax_get_partners",
    responseFields: ["partners"],
  },
  "GET /partners/:receiver/summary": {
    tool: "sodax_get_partner_summary",
    responseFields: ["receiver", "chainId", "feeByInputToken", "volumeByOutputToken"],
  },
  "GET /sodax/total_supply": { tool: "sodax_get_total_supply" },
  "GET /sodax/circulating_supply": { tool: "sodax_get_circulating_supply" },
  "GET /sodax/supply": {
    tool: "sodax_get_token_supply",
    responseFields: [],
  },
};

/** Data-API routes the server calls itself, with no tool of their own: every swap needs the token list. */
export const CALLED_DATA_ROUTES: EndpointKey[] = ["GET /v2/config/swap/tokens"];

/**
 * Data-API endpoints looked at and left without a tool, so the check names only new ones.
 * The `/v2/config` ones are the newer shape of the `/config` routes the tools wrap.
 */
export const NOT_WRAPPED: EndpointKey[] = [
  "GET /v2/config/all",
  "GET /v2/config/spoke/chains",
  "GET /v2/config/spoke/all-chains-configs",
  "GET /v2/config/swap/:chainKey/tokens",
  "GET /v2/config/money-market/tokens",
  "GET /v2/config/money-market/reserve-assets",
  "GET /v2/config/money-market/:chainKey/tokens",
  "GET /v2/config/relay/chain-id-map",
  "GET /amm/volume",
  "GET /oracle/candles",
  "GET /oracle/latest",
  "GET /oracle/latest/meta",
  "GET /oracle/markets",
  "GET /partners/volume",
  "GET /partners/volume/total",
  "GET /partners/volume/tokens",
  "GET /partners/volume/series",
];

const SWAP_INTENT = [
  "srcChainKey",
  "dstChainKey",
  "inputToken",
  "outputToken",
  "inputAmount",
  "minOutputAmount",
  "deadline",
  "allowPartialFill",
  "srcAddress",
  "dstAddress",
  "partnerFee?",
];
const BRIDGE_INTENT = [
  "srcChainKey",
  "dstChainKey",
  "inputToken",
  "outputToken",
  "inputAmount",
  "srcAddress",
  "dstAddress",
  "partnerFee?",
];
const LEVERAGE_DEPOSIT = [
  "vault",
  "srcChainKey",
  "srcAddress",
  "inputToken",
  "inputAmount",
  "minOutputAmount",
  "deadline?",
  "partnerFee?",
];

/**
 * The swap, bridge and leverage-yield routes the MCP calls, as each API's spec spells them, and the inputs it sends.
 * One the spec doesn't require ends in `?`.
 */
export const CALLED_ROUTES: Record<string, Record<EndpointKey, string[]>> = {
  [SODAX_SWAPS_BASE_URL]: {
    "POST /swaps/quote": [
      "tokenSrc",
      "tokenSrcChainKey",
      "tokenDst",
      "tokenDstChainKey",
      "amount",
      "quoteType",
      "partnerFee?",
    ],
    "POST /swaps/allowance/check": SWAP_INTENT,
    "POST /swaps/approve": SWAP_INTENT,
    "POST /swaps/intents": SWAP_INTENT,
    "POST /swaps/intents/cancel": ["srcChainKey", "intent"],
    "GET /swaps/deadline": ["offsetSeconds?"],
    "POST /swaps/submit-tx": ["txHash", "srcChainKey", "walletAddress", "intent", "relayData"],
    "GET /swaps/submit-tx/status": ["txHash", "srcChainKey"],
    "POST /swaps/intents/packet": ["chainId", "fillTxHash", "timeout?"],
    "POST /swaps/intents/submit": ["chainId", "txHash", "data?"],
  },
  [SODAX_BRIDGE_BASE_URL]: {
    "POST /bridge/allowance/check": BRIDGE_INTENT,
    "POST /bridge/approve": BRIDGE_INTENT,
    "POST /bridge/intents": BRIDGE_INTENT,
    "POST /bridge/submit-tx": ["txHash", "srcChainKey", "walletAddress", "relayData"],
    "GET /bridge/submit-tx/status": ["txHash", "srcChainKey"],
  },
  [SODAX_LEVERAGE_BASE_URL]: {
    "GET /leverage-yield/apr/effective": ["vault"],
    "GET /leverage-yield/total-assets": ["vault"],
    "GET /leverage-yield/preview/redeem": ["vault", "shares"],
    "GET /leverage-yield/preview/withdraw": ["vault", "assets"],
    "POST /leverage-yield/quote/deposit": [
      "vault",
      "tokenSrc",
      "tokenSrcChainKey",
      "amount",
      "quoteType",
      "partnerFee?",
    ],
    "POST /leverage-yield/quote/withdraw": [
      "vault",
      "srcChainKey",
      "tokenDst",
      "tokenDstChainKey",
      "amount",
      "quoteType",
    ],
    "POST /leverage-yield/allowance/check": LEVERAGE_DEPOSIT,
    "POST /leverage-yield/approve": LEVERAGE_DEPOSIT,
    "POST /leverage-yield/intents/deposit": LEVERAGE_DEPOSIT,
    "POST /leverage-yield/intents/withdraw": [
      "vault",
      "srcChainKey",
      "srcAddress",
      "dstChainKey",
      "outputToken",
      "inputAmount",
      "minOutputAmount",
      "recipient?",
      "deadline?",
    ],
    "GET /leverage-yield/deadline": ["offsetSeconds?"],
    "POST /leverage-yield/submit-tx": ["txHash", "srcChainKey", "walletAddress", "intent", "relayData", "operation"],
    "GET /leverage-yield/submit-tx/status": ["txHash", "srcChainKey"],
    "POST /leverage-yield/intents/packet": ["chainId", "fillTxHash", "timeout?"],
    "POST /leverage-yield/intents/submit": ["chainId", "txHash", "data?"],
  },
};
