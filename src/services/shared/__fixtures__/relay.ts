import { vi } from "vitest";
import { SODAX_RELAY_BASE_URL } from "../../../constants.js";
import { HttpError, fetchJson } from "../../http.js";

type Params = { chain_id: string; tx_hash: string };
type Options = Parameters<typeof fetchJson>[1];
const RELAY = `${SODAX_RELAY_BASE_URL}/`;
const paramsOf = (options: Options) => (options?.body as { params: Params }).params;

/** The relay's 404 for a transaction it has no packet of: `fetchJson` throws it as an `HttpError`. */
export const NOT_FOUND = Symbol("relay 404");

/**
 * Answers the relay's packet reads by what is asked (a value, or a throw for a relay that can't be read); any other
 * `fetchJson` rejects, as offline. The test file mocks `http.js` with `fetchJson: vi.fn()`.
 */
export function answerRelay(answer: (params: Params) => unknown): void {
  vi.mocked(fetchJson).mockImplementation((async (url: string, options?: Options) => {
    if (url !== RELAY) throw new Error(`unmocked fetchJson: ${url}`);
    const value = answer(paramsOf(options));
    if (value === NOT_FOUND) throw new HttpError(`HTTP 404 for ${url}`, 404);
    return value;
  }) as typeof fetchJson);
}

/** The relay packet reads made, in order. */
export const relayReads = (): Params[] =>
  vi
    .mocked(fetchJson)
    .mock.calls.filter(([url]) => url === RELAY)
    .map(([, options]) => paramsOf(options));
