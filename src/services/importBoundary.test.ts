import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SERVICES = fileURLToPath(new URL(".", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(join(SERVICES, dir), { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__fixtures__" ? [] : sources(path);
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}

/** Every `import … from "<specifier>"` in a file, with whether it is type-only. */
function imports(file: string): { typeOnly: boolean; target: string }[] {
  const text = readFileSync(join(SERVICES, file), "utf8");
  return [...text.matchAll(/import\s+(type\s+)?[^;]*?from\s+"(\.[^"]+)"/g)].map(([, type, specifier]) => ({
    typeOnly: type !== undefined,
    target: relative(SERVICES, join(SERVICES, file, "..", specifier)),
  }));
}

const reaches = (file: string, module: string, runtimeOnly = false) =>
  imports(file)
    .filter(({ typeOnly, target }) => target.startsWith(`${module}/`) && !(runtimeOnly && typeOnly))
    .map(({ target }) => `${file} -> ${target}`);

describe("module boundaries", () => {
  it("bridge code imports nothing from the swap module", () => {
    expect(sources("bridge").flatMap(file => reaches(file, "swap"))).toEqual([]);
  });

  it("shared code imports nothing from the bridge module", () => {
    expect(sources("shared").flatMap(file => reaches(file, "bridge"))).toEqual([]);
  });

  // A row is keyed on its transaction alone: what it says is a record's only once `ownRow` (follow.ts) shows the
  // transaction is that record's. So the backend's status reads are made in a product's `Followed` and nowhere else.
  it("reads a sent transaction's row only through follow.ts", () => {
    const readers = /\b(getSubmitTxStatus|getBridgeTxStatus)\b/;
    const users = sources("..").filter(file => readers.test(readFileSync(join(SERVICES, file), "utf8")));
    expect(users.sort()).toEqual([
      "../services/bridge/bridgeApi.ts",
      "../services/bridge/track.ts",
      "../services/swap/swapsApi.ts",
      "../services/swap/track.ts",
    ]);
  });

  // The EVM adapter builds a swap's approve and cancel with the Swaps API calls the swap module passes it.
  it("shared code runs nothing of the swap module", () => {
    expect(sources("shared").flatMap(file => reaches(file, "swap", true))).toEqual([]);
  });
});
