import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SERVICES = fileURLToPath(new URL(".", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(join(SERVICES, dir), { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return ["__fixtures__", "__mocks__"].includes(entry.name) ? [] : sources(path);
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}

/** Every module `text` loads: `import`/`export … from`, a bare `import` and `import()`, type-only ones included. */
const specifiers = (text: string): string[] =>
  [...text.matchAll(/\b(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"|\bimport\s*\(?\s*"([^"]+)"/g)].map(
    ([, from, loaded]) => from ?? loaded,
  );

const specifiersOf = (file: string) => specifiers(readFileSync(join(SERVICES, file), "utf8"));

const reaches = (file: string, module: string) =>
  specifiersOf(file)
    .filter(specifier => specifier.startsWith("."))
    .map(specifier => relative(SERVICES, join(SERVICES, file, "..", specifier)))
    .filter(target => target.startsWith(`${module}/`))
    .map(target => `${file} -> ${target}`);

/** The product modules: each builds on shared code alone. */
const PRODUCTS = ["swap", "bridge", "leverage", "moneyMarket"];

describe("module boundaries", () => {
  it.each([
    'import { a } from "m";',
    'import type { A } from "m";',
    'export { a } from "m";',
    'export * from "m";',
    'import "m";',
    'const m = await import("m");',
    'type M = typeof import("m");',
  ])("reads the module %s loads", line => {
    expect(specifiers(line)).toEqual(["m"]);
  });

  // The SDK pulls in every chain's client library: sodax.ts loads it once, lazily, for the keyed toolsets alone.
  it("loads @sodax/sdk only in sodax.ts", () => {
    const loaders = sources("..").filter(file =>
      specifiersOf(file).some(specifier => specifier === "@sodax/sdk" || specifier.startsWith("@sodax/sdk/")),
    );
    expect(loaders).toEqual(["../services/sodax.ts"]);
  });

  it("no product module imports another", () => {
    const crossings = PRODUCTS.flatMap(product =>
      sources(product).flatMap(file =>
        PRODUCTS.filter(other => other !== product).flatMap(other => reaches(file, other)),
      ),
    );
    expect(crossings).toEqual([]);
  });

  // What differs by product is passed in (an intent flow, a swap's cancel build), types included.
  it("shared code imports no product module", () => {
    expect(sources("shared").flatMap(file => PRODUCTS.flatMap(product => reaches(file, product)))).toEqual([]);
  });

  // A row is keyed on its transaction alone: what it says is a record's only once `ownRow` (follow.ts) shows the
  // transaction is that record's. So the backend's status reads are made in a product's `Followed` and nowhere else.
  it("reads a sent transaction's row only through follow.ts", () => {
    const readers = /\b(getSubmitTxStatus|getBridgeTxStatus)\b/;
    const users = sources("..").filter(file => readers.test(readFileSync(join(SERVICES, file), "utf8")));
    expect(users.sort()).toEqual([
      "../services/bridge/bridgeApi.ts",
      "../services/bridge/track.ts",
      "../services/shared/intent/api.ts",
      "../services/shared/intent/track.ts",
    ]);
  });
});
