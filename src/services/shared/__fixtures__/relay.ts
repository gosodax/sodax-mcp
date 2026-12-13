import { vi } from "vitest";
import { SODAX_RELAY_BASE_URL } from "../../../constants.js";
import { fetchJsonOrNull } from "../../http.js";

type Params = { chain_id: string; tx_hash: string };
type Options = Parameters<typeof fetchJsonOrNull>[1];
const RELAY = `${SODAX_RELAY_BASE_URL}/`;
const paramsOf = (options: Options) => (options?.body as { params: Params }).params;

/** The relay's 404 for a transaction it has no packet of: `fetchJsonOrNull` answers it as null. */
export const NOT_FOUND = null;

/**
 * Answers the relay's packet reads by what is asked (a value, or a throw for a relay that can't be read); any other
 * `fetchJsonOrNull` rejects, as offline. The test file mocks `http.js` with `fetchJsonOrNull: vi.fn()`.
 */
export function answerRelay(answer: (params: Params) => unknown): void {
  vi.mocked(fetchJsonOrNull).mockImplementation((async (url: string, options?: Options) => {
    if (url !== RELAY) throw new Error(`unmocked fetchJsonOrNull: ${url}`);
    return answer(paramsOf(options));
  }) as typeof fetchJsonOrNull);
}

/** The relay packet reads made, in order. */
export const relayReads = (): Params[] =>
  vi
    .mocked(fetchJsonOrNull)
    .mock.calls.filter(([url]) => url === RELAY)
    .map(([, options]) => paramsOf(options));
