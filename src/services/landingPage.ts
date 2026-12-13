/**
 * Landing-page server-side rendering.
 *
 * `src/public/index.html` ships with `{{PLACEHOLDER}}` tokens for every
 * number that used to be hardcoded (network count, tool counts). This module
 * substitutes live values derived from the tool registry and runtime state,
 * so the page — including the SEO surfaces crawlers read without running JS
 * (meta description, og:/twitter: tags, JSON-LD) — can never drift from what
 * the server actually exposes. The `.js-network-count` client-side refresh
 * in the page remains as a graceful fallback.
 */

import { getStaticToolCounts, getToolNamesByModule, moduleOf } from "./toolRegistry.js";

export interface LandingPageData {
  /** Live integrated-networks count, or null when the backend fetch failed. */
  networks: number | null;
  /** Runtime count of docs_* tools (SDK docs proxies + meta-tools). */
  sdkDocsToolCount: number;
}

/** Evergreen floor used when the live network count is unavailable. */
const NETWORK_COUNT_FALLBACK = "19+";

/** "19+"-style string from the live count, or the evergreen floor when it's
 * unavailable (null) or zero — a "0+" surface would be worse than the floor. */
export function formatNetworkCount(networks: number | null): string {
  return networks !== null && networks > 0 ? `${networks}+` : NETWORK_COUNT_FALLBACK;
}

/** Substitute every {{PLACEHOLDER}} in the landing-page template. */
export function renderLandingPage(template: string, data: LandingPageData): string {
  const tools = getToolNamesByModule();
  const totalTools = getStaticToolCounts().total + data.sdkDocsToolCount;
  const moneyMarketActions = tools[moduleOf("moneyMarket")].length;

  const values: Record<string, string> = {
    NETWORK_COUNT: formatNetworkCount(data.networks),
    TOTAL_TOOLS: String(totalTools),
    CONFIG_TOOLS: String(tools.config.length),
    INTENTS_TOOLS: String(tools.intents.length),
    RELAY_TOOLS: String(tools.relay.length),
    AMM_TOOLS: String(tools.amm.length),
    MONEY_MARKET_TOOLS: String(tools.moneyMarket.length),
    PARTNERS_TOOLS: String(tools.partnersAndToken.length),
    SWAP_TOOLS: String(tools.swap.length),
    // No swap tools registered (the kill switch is off): no card.
    SWAP_CARD_HIDDEN: tools.swap.length > 0 ? "" : "hidden",
    BRIDGE_TOOLS: String(tools.bridge.length),
    // Likewise for the bridge tools.
    BRIDGE_CARD_HIDDEN: tools.bridge.length > 0 ? "" : "hidden",
    LEVERAGE_TOOLS: String(tools.leverage.length),
    // And the leverage tools.
    LEVERAGE_CARD_HIDDEN: tools.leverage.length > 0 ? "" : "hidden",
    MONEY_MARKET_ACTION_TOOLS: String(moneyMarketActions),
    // And the money market's own tools, apart from the builder's reads of it.
    MONEY_MARKET_CARD_HIDDEN: moneyMarketActions > 0 ? "" : "hidden",
    SDK_DOCS_TOOLS: String(data.sdkDocsToolCount),
  };

  return template.replace(/\{\{([A-Z_]+)\}\}/g, (match, key: string) => values[key] ?? match);
}
