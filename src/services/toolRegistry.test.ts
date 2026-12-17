/**
 * Guardrails for the tool registry and the landing-page placeholder system.
 *
 * These tests fail when someone reintroduces a hand-maintained count that can
 * drift from what the server actually registers — the same spirit as the
 * apiDriftCheck, pointed inward.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { seedToolRegistry } from "../server.js";
import { TOOL_CONTRACT } from "./apiDriftContract.js";
import { renderLandingPage } from "./landingPage.js";
import { getRegisteredTools, getToolCounts, getToolNamesByModule } from "./toolRegistry.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = join(__dirname, "..", "public", "index.html");
const README_PATH = join(__dirname, "..", "..", "README.md");

beforeAll(() => {
  // Every static toolset, the way the HTTP server seeds the registry.
  seedToolRegistry({ builder: true, swap: true, bridge: true, leverage: true, moneyMarket: true });
});

describe("tool registry", () => {
  it("registers every tool exactly once", () => {
    const names = getRegisteredTools().map(t => t.name);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
  });

  it("has at least one tool in every module", () => {
    for (const [module, names] of Object.entries(getToolNamesByModule())) {
      expect(names.length, `module "${module}" has no tools`).toBeGreaterThan(0);
    }
  });

  it("api/relay/swap/sdkDocs counts add up to the grouped /api lists", () => {
    const { api, relay, swap, sdkDocs } = getToolCounts();
    const groups = getToolNamesByModule();
    expect(relay).toBe(groups.relay.length);
    expect(swap).toBe(groups.swap.length);
    expect(sdkDocs).toBe(groups.sdkDocs.length);
    expect(api).toBe(
      groups.config.length +
        groups.intents.length +
        groups.amm.length +
        groups.moneyMarket.length +
        groups.partnersAndToken.length,
    );
  });

  it("covers every tool the API drift-check contract claims exists", () => {
    const registered = new Set(getRegisteredTools().map(t => t.name));
    for (const contract of Object.values(TOOL_CONTRACT)) {
      expect(registered.has(contract.tool), `contract tool "${contract.tool}" is not registered`).toBe(true);
    }
  });
});

describe("landing page template", () => {
  const template = readFileSync(INDEX_HTML_PATH, "utf-8");

  it("contains no hardcoded tool/network counts (placeholders only)", () => {
    // e.g. "39 tools", "19+ networks", "8 tools" — these drift as tools are
    // added; every displayed number must come from a {{PLACEHOLDER}}.
    const literalCount = /\d+\+?\s+(tools|networks)\b/i.exec(template);
    expect(literalCount, `hardcoded count "${literalCount?.[0]}" found in index.html`).toBeNull();
  });

  it("names every registered tool, and no other sodax_ tool, as the README does", () => {
    const readme = readFileSync(README_PATH, "utf-8");
    const registered = getRegisteredTools().map(t => t.name);
    for (const name of registered) {
      expect(template, `${name} missing from index.html`).toContain(`<code>${name}</code>`);
      expect(readme, `${name} missing from README.md`).toContain(`| \`${name}\` |`);
    }
    const listed = [
      ...template.matchAll(/<code>(sodax_\w+)<\/code>/g),
      ...readme.matchAll(/^\| `(sodax_\w+)` \|/gm),
    ].map(match => match[1]);
    expect(listed.filter(name => !registered.includes(name))).toEqual([]);
  });

  it("contains the expected placeholders", () => {
    for (const key of [
      "NETWORK_COUNT",
      "TOTAL_TOOLS",
      "CONFIG_TOOLS",
      "INTENTS_TOOLS",
      "RELAY_TOOLS",
      "AMM_TOOLS",
      "MONEY_MARKET_TOOLS",
      "PARTNERS_TOOLS",
      "SWAP_TOOLS",
      "SWAP_CARD_HIDDEN",
      "BRIDGE_TOOLS",
      "BRIDGE_CARD_HIDDEN",
      "LEVERAGE_TOOLS",
      "LEVERAGE_CARD_HIDDEN",
      "SDK_DOCS_TOOLS",
    ]) {
      expect(template, `missing {{${key}}} in index.html`).toContain(`{{${key}}}`);
    }
  });

  it("hides each example that acts for a user while its toolset is off", () => {
    const useCases = template.slice(0, template.indexOf("</section>", template.indexOf("use-cases-heading")));
    const acting = useCases
      .split('<div class="case-card"')
      .slice(1)
      .filter(card => card.includes("Your wallet signs"));
    expect(acting).toHaveLength(4);
    for (const card of acting) expect(card).toMatch(/^ \{\{[A-Z_]+_CARD_HIDDEN\}\}>/);
  });

  it("renders with every placeholder substituted", () => {
    const html = renderLandingPage(template, { networks: 24 });
    expect(html).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(html).toContain("24+");
  });

  it("falls back to the evergreen network floor when the live count is unavailable", () => {
    const html = renderLandingPage(template, { networks: null });
    expect(html).toContain("19+");
    expect(html).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });

  it("counts every registered tool once, the docs tools included", () => {
    const { total, ...groups } = getToolCounts();
    expect(total).toBe(getRegisteredTools().length);
    expect(Object.values(groups).reduce((sum, count) => sum + count, 0)).toBe(total);
    const html = renderLandingPage("{{TOTAL_TOOLS}} {{SDK_DOCS_TOOLS}}", { networks: null });
    expect(html).toBe(`${total} ${groups.sdkDocs}`);
    expect(getToolNamesByModule().sdkDocs).toEqual([
      "docs_health",
      "docs_refresh",
      "docs_list_tools",
      "docs_search_sodax_docs",
      "docs_query_docs_filesystem_sodax_docs",
    ]);
  });

  it("shows the Swaps card once the registry has swap tools", () => {
    expect(getToolCounts().swap).toBeGreaterThan(0);
    const html = renderLandingPage("<details {{SWAP_CARD_HIDDEN}}>", { networks: null });
    expect(html).toBe("<details >");
  });
});
