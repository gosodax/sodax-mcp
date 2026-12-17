/** The unit tests' setup: a fetch to anything but loopback fails unless the test mocks it. Not built. */

const realFetch = globalThis.fetch;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!LOOPBACK.has(url.hostname)) throw new Error(`unmocked fetch: ${url}`);
  return realFetch(input, init);
};
