/**
 * The SODAX SDK, behind narrow functions. The SDK itself is loaded only for the swap tools (it
 * pulls in every chain's client library): `initSodax()` runs once at boot (see index.ts). Its packaged
 * config (`@sodax/types`) is plain data and is read directly.
 *
 * Every call here keeps SDK errors in: their text can carry RPC URLs (paid ones embed keys),
 * request bodies and addresses, so callers only ever see `undefined` or a bare error.
 */

import {
  type EvmSpokeOnlyChainKey,
  type GetAddressType,
  type GetTokenAddressType,
  HUB_CHAIN_KEY,
  type SpokeChainKey,
  getIntentRelayChainId,
  hubConfig,
  isBitcoinChainKey,
  isNativeToken,
  isStellarChainKey,
  isSuiChainKey,
  moneyMarketConfig,
  solverConfig,
  spokeChainConfig,
} from "@sodax/types";
import {
  CHAIN_KEY_PATTERN,
  EVM_ADDRESS_PATTERN,
  SODAX_API_ORIGIN,
  ZERO_ADDRESS_PATTERN,
  base58Bytes,
  isRecord,
  isRpcUrl,
  parseRpcConfigJson,
  sameHex,
} from "../constants.js";
import { errorName, logger, redact } from "./logger.js";
import type {
  MmAction,
  MmInAction,
  MmOutAction,
  MmReserve,
  MmUserSummary,
  RateLimit,
  VaultShare,
} from "./moneyMarket/types.js";
import { TtlCache } from "./ttlCache.js";

type Sdk = typeof import("@sodax/sdk");

let loaded: { sdk: Sdk; sodax: InstanceType<Sdk["Sodax"]> } | undefined;

// The SDK logs raw errors and data; only its own message gets through, without URLs, as an attribute so the
// record's body stays one searchable constant.
export const sdkLogger = {
  debug: () => {},
  info: () => {},
  warn: (message: string) => logger.warn({ "sdk.message": redact(String(message)) }, "SODAX SDK warning"),
  error: (message: string) => logger.error({ "sdk.message": redact(String(message)) }, "SODAX SDK error"),
};

// The RPC fields a chain's config may have, in the SDK's names (see `parseRpcOverrides`).
const RPC_FIELD_NAMES = ["rpcUrl", "grpc_url", "debugRpcUrl", "horizonRpcUrl", "sorobanRpcUrl"] as const;
type RpcField = (typeof RPC_FIELD_NAMES)[number];
export type RpcOverride = Partial<Record<RpcField, string>>;

/** `chains` overrides the packaged RPC per chain key; the SDK deep-merges each patch into that chain's config. */
export async function initSodax(chains: Record<string, RpcOverride> = {}): Promise<void> {
  if (loaded) return;
  const sdk = await import("@sodax/sdk");
  // The hub provider reads its own config, not the Sonic spoke's, so the override goes to both.
  const hubRpcUrl = chains[HUB_CHAIN_KEY]?.rpcUrl;
  const options = {
    api: { baseURL: `${SODAX_API_ORIGIN}/v1` },
    logger: sdkLogger,
    chains,
    ...(hubRpcUrl && { hub: { rpcUrl: hubRpcUrl } }),
  };
  loaded = { sdk, sodax: new sdk.Sodax(options as ConstructorParameters<Sdk["Sodax"]>[0]) };
}

type ChainConfig = { chain?: { type?: string; chainId?: unknown }; addresses?: Record<string, unknown> };
const chainConfigs = spokeChainConfig as Record<string, ChainConfig | undefined>;

/** The chain keys the SDK's packaged config lists. */
export const sdkChainKeys: readonly string[] = Object.keys(chainConfigs);

/**
 * What an `RPC_CONFIG` entry may set, by chain key: the RPC fields that chain's packaged config has, so they follow
 * the SDK. Injective's `rpcUrl` is among them though its provider uses fixed mainnet endpoints (the README says so):
 * skipping it would warn on every boot over a value the backend's own format includes.
 */
function readRpcFields(): Map<string, ReadonlySet<string>> {
  const fields = new Map<string, ReadonlySet<string>>();
  for (const [chainKey, config] of Object.entries(chainConfigs)) {
    const present = config ? RPC_FIELD_NAMES.filter(field => field in config) : [];
    if (present.length > 0) fields.set(chainKey, new Set(present));
  }
  return fields;
}
const RPC_FIELDS = readRpcFields();

// A key of the secret-bearing value, as a warning names it: a URL pasted as a key would otherwise reach the logs.
const nameOf = (key: string) => (CHAIN_KEY_PATTERN.test(key) ? key : "(an unknown key)");
const fieldNameOf = (field: string) => (/^[A-Za-z_]{1,32}$/.test(field) ? field : "(an unknown field)");

/**
 * `RPC_CONFIG`, in the format the SODAX backend uses: an object keyed by chain key in the SDK's own field names
 * (`{"sonic":{"rpcUrl":"https://…"},"sui":{"grpc_url":"https://…"}}`), so the same value works in both. A chain or
 * field it leaves out, or leaves blank, keeps the SDK's packaged RPC, and so does every chain without it.
 *
 * It never stops the server: the value is shared with services on other SDK versions, so an entry this server can't
 * apply (an unknown chain or field, a value that isn't an https URL) is skipped with one warning naming it, never its
 * value (paid URLs embed keys).
 */
export function parseRpcOverrides(env: NodeJS.ProcessEnv): Record<string, RpcOverride> {
  const legacy = Object.keys(env).filter(name => name.startsWith("SODAX_RPC_URL_"));
  if (legacy.length > 0) {
    logger.warn({ "rpc_config.legacy": legacy.join(", ") }, "SODAX_RPC_URL_* is no longer read: set RPC_CONFIG");
  }
  const raw = env.RPC_CONFIG?.trim();
  if (!raw) return {};
  const config = parseRpcConfigJson(raw);
  if (!isRecord(config)) {
    logger.warn("RPC_CONFIG isn't a JSON object; every chain uses its packaged RPC");
    return {};
  }
  const overrides: Record<string, RpcOverride> = {};
  const skipped: string[] = [];
  for (const [chainKey, entry] of Object.entries(config)) {
    const fields = RPC_FIELDS.get(chainKey);
    if (!fields || !isRecord(entry)) {
      skipped.push(nameOf(chainKey));
      continue;
    }
    for (const [field, raw] of Object.entries(entry)) {
      // Trimmed: a secret pasted or set from a file often ends in a newline. Blank, as a workflow writes an unset
      // secret: not set.
      const value = typeof raw === "string" ? raw.trim() : raw;
      if (value === "") continue;
      if (fields.has(field) && isRpcUrl(value)) overrides[chainKey] = { ...overrides[chainKey], [field]: value };
      else skipped.push(`${nameOf(chainKey)}.${fieldNameOf(field)}`);
    }
  }
  if (skipped.length > 0) {
    logger.warn({ "rpc_config.skipped": skipped.join(", ") }, "RPC_CONFIG entries this server can't apply");
  }
  return overrides;
}

function sdk() {
  if (!loaded) throw new Error("The SODAX SDK isn't loaded: initSodax() runs at boot when the server has swap tools");
  return loaded;
}

/** The SDK's spoke clients, for the source adapters' own reads, which they make inside `bounded`. */
export const spokeClients = () => sdk().sodax.spoke;

export const isHubChain = (chainKey: string) => chainKey === HUB_CHAIN_KEY;

/**
 * The hub's id of an intent (IF-11: keccak256 of the ABI-encoded `createIntent` struct), as `GET /intent/:intentHash`
 * and the solver name it, from the struct the Swaps API built. Verified against the data API's own hashes.
 */
export function intentHash(intent: IntentJson): string {
  const uint = (value: string) => BigInt(value);
  return sdk().sdk.EvmSolverService.getIntentHash({
    ...intent,
    intentId: uint(intent.intentId),
    inputAmount: uint(intent.inputAmount),
    minOutputAmount: uint(intent.minOutputAmount),
    deadline: uint(intent.deadline),
    srcChain: uint(intent.srcChain),
    dstChain: uint(intent.dstChain),
  } as Parameters<Sdk["EvmSolverService"]["getIntentHash"]>[0]);
}

/** A recipient as intents carry it, or `undefined` if the address isn't valid for the chain (EIP-55 included). */
export function encodeRecipient(chainKey: string, address: string): string | undefined {
  try {
    // The SDK pads a short Sui address, an EVM one included, to 32 bytes: only the full form is taken.
    if (isSuiChainKey(chainKey as SpokeChainKey) && !/^0x[0-9a-fA-F]{64}$/.test(address)) return undefined;
    // It also takes a Stellar contract (C…) or muxed (M…) address and a Bitcoin testnet one; only a
    // Stellar account and a Bitcoin mainnet address are wallets a swap should pay.
    if (isStellarChainKey(chainKey as SpokeChainKey) && !address.startsWith("G")) return undefined;
    if (isBitcoinChainKey(chainKey as SpokeChainKey) && !/^(1|3|bc1)/i.test(address)) return undefined;
    // Catalog chain keys are the SDK's; an unknown one throws like a bad address.
    const encoded = sdk().sdk.encodeAddress(chainKey as SpokeChainKey, address);
    // The SDK encodes any Stacks version, testnet (ST…, St…, SN…) included: only mainnet single- or multi-sig
    // (0x16, 0x14) is taken, in a standard (0x05) or contract (0x06) principal.
    if (chainConfigs[chainKey]?.chain?.type === "STACKS" && !/^0x0[56]1[46]/.test(encoded)) return undefined;
    return encoded;
  } catch {
    return undefined;
  }
}

/**
 * The contract a swap from this chain calls, from the packaged config: the hub intents contract
 * from the hub, else the spoke's asset manager.
 */
export function swapContractFor(chainKey: string): string | undefined {
  const contract = isHubChain(chainKey)
    ? solverConfig.intentsContract
    : chainConfigs[chainKey]?.addresses?.assetManager;
  return asEvmAddress(contract);
}

/** A chain's EVM chain id, from the packaged config. */
export function evmChainIdFor(chainKey: string): number | undefined {
  const chain = chainConfigs[chainKey]?.chain;
  return chain?.type === "EVM" && typeof chain.chainId === "number" ? chain.chainId : undefined;
}

/** A token as the packaged config lists it on a chain (addresses compared as the SDK does), if it does. */
export function packagedToken(chainKey: string, address: string): { decimals: number; hubAsset: string } | undefined {
  type Token = { address: string; decimals: number; hubAsset: string };
  const config = spokeChainConfig as Record<string, { supportedTokens?: Record<string, Token> } | undefined>;
  const wanted = address.toLowerCase();
  return Object.values(config[chainKey]?.supportedTokens ?? {}).find(token => token.address.toLowerCase() === wanted);
}

/** A chain's id in an intent (`srcChain`, `dstChain`): the relay's, not the EVM one (Arbitrum is 23). */
export function intentChainId(chainKey: string): string | undefined {
  const id: unknown = getIntentRelayChainId(chainKey as SpokeChainKey);
  return typeof id === "bigint" ? id.toString() : undefined;
}

/**
 * Whether an EVM address is all lowercase or carries a valid EIP-55 checksum, as the SDK takes it
 * (it drops a fee paid to an all-uppercase one). Unchecked before initSodax: only the swap tools
 * use such an address, and they load the SDK at boot.
 */
export function checksumValid(address: string): boolean {
  const hex = address.slice(2);
  if (!loaded || hex === hex.toLowerCase()) return true;
  return encodeRecipient(HUB_CHAIN_KEY, address) !== undefined;
}

/**
 * The spoke's `connection` contract, from the packaged config. Its `Message` log is the proof that a
 * deposit or a cancel was sent to the hub. The hub has none.
 */
export function connectionFor(chainKey: string): string | undefined {
  return isHubChain(chainKey) ? undefined : asEvmAddress(chainConfigs[chainKey]?.addresses?.connection);
}

const asEvmAddress = (value: unknown) =>
  typeof value === "string" && EVM_ADDRESS_PATTERN.test(value) ? value : undefined;

const SDK_CALL_TIMEOUT_MS = 15_000;
/** A single RPC read's bound. */
export const RPC_CALL_TIMEOUT_MS = 8_000;

/**
 * A bounded call whose failure (timeout included) carries no text of its own. One log record per call
 * (#110): what was read, on which chain, how long it took, and whether it worked.
 */
export async function bounded<T>(
  { label, chainKey, timeoutMs = SDK_CALL_TIMEOUT_MS }: { label: string; chainKey?: string; timeoutMs?: number },
  call: () => Promise<T>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const started = Date.now();
  const fields = { "sdk.call": label, "chain.key": chainKey };
  try {
    const result = await Promise.race([
      call(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })), timeoutMs);
      }),
    ]);
    logger.info({ ...fields, "duration.ms": Date.now() - started }, "Chain read");
    return result;
  } catch (error) {
    logger.warn({ ...fields, "duration.ms": Date.now() - started, "error.type": errorName(error) }, "Chain read");
    throw new Error("SDK call failed");
  } finally {
    clearTimeout(timer);
  }
}

// `balanceOf(address)` alone: the hub read below needs nothing else of an ERC-20.
const BALANCE_OF_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

/**
 * Each owner's balance of each hub token in one multicall on the hub: `[i][j]` is `owners[i]`'s of `tokens[j]`. A
 * failed read fails the whole call as a bare error: never reported as 0.
 */
export function hubBalances(owners: string[], tokens: string[]): Promise<bigint[][]> {
  return bounded({ label: "hub balances", chainKey: HUB_CHAIN_KEY, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
    const contracts = owners.flatMap(owner =>
      tokens.map(token => ({
        address: token as `0x${string}`,
        abi: BALANCE_OF_ABI,
        functionName: "balanceOf" as const,
        args: [owner as `0x${string}`] as const,
      })),
    );
    const results = await sdk().sodax.hubProvider.publicClient.multicall({ contracts, allowFailure: false });
    return owners.map((_, i) => results.slice(i * tokens.length, (i + 1) * tokens.length) as bigint[]);
  });
}

const BEACON_ABI = [
  {
    type: "function",
    name: "beacon",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
] as const;

/**
 * Whether `address` is anyone's hub wallet: a deployed one names the wallet factory as its beacon, or the wallet router
 * for a Sonic address's. One not deployed yet has no code to tell it by. One hub RPC read; fails as a bare error, never
 * as `false`.
 */
export function isHubWallet(address: string): Promise<boolean> {
  return bounded({ label: "hub wallet code", chainKey: HUB_CHAIN_KEY, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
    // Through multicall, where a reverted or empty answer is a failed entry and only the RPC's own failure throws.
    const [read] = await sdk().sodax.hubProvider.publicClient.multicall({
      contracts: [{ address: address as `0x${string}`, abi: BEACON_ABI, functionName: "beacon" }],
    });
    if (read?.status !== "success") return false;
    return [hubConfig.addresses.hubWallet, hubWalletRouter()].some(beacon => sameHex(beacon, read.result));
  });
}

/** The user's own hub wallet for an address on a chain (an intent's creator). One hub RPC read, cached by the SDK. */
export function userHubWallet(chainKey: string, address: string): Promise<string> {
  return bounded({ label: "hub wallet", chainKey }, () =>
    sdk().sodax.hubProvider.getUserHubWalletAddress(address, chainKey as SpokeChainKey),
  );
}

/** A token on a chain, by its address there. */
export interface ChainToken {
  chainKey: string;
  address: string;
}

/** The SDK's own entry for a token, as its bridge reads it; throws for one its config doesn't list. */
function bridgeToken({ chainKey, address }: ChainToken) {
  const token = sdk().sodax.config.getSpokeTokenFromOriginalAssetAddress(chainKey as SpokeChainKey, address);
  if (!token) throw new Error("token not in the SDK config");
  return token;
}

/** The addresses of the tokens on `toChainKey` that `from` bridges to (same hub vault). Config only, no read. */
export function bridgeableTokensTo(from: ChainToken, toChainKey: string): string[] {
  const result = sdk().sodax.bridge.getBridgeableTokens(
    from.chainKey as SpokeChainKey,
    toChainKey as SpokeChainKey,
    from.address,
  );
  return result.ok ? result.value.map(token => token.address) : [];
}

/**
 * How much a bridge can move now, in base units of `decimals`: from a spoke, what the source vault still accepts
 * (`DEPOSIT_LIMIT`); to a spoke, what the destination's asset manager holds (`WITHDRAWAL_LIMIT`); spoke to spoke, the
 * smaller. `decimals` are the binding side's vault token's, not necessarily either token's. Reads the hub.
 */
export function bridgeLimit(
  from: ChainToken,
  to: ChainToken,
): Promise<{ amount: bigint; decimals: number; type: "DEPOSIT_LIMIT" | "WITHDRAWAL_LIMIT" }> {
  return bounded({ label: "bridge limit", chainKey: HUB_CHAIN_KEY }, async () => {
    const result = await sdk().sodax.bridge.getBridgeableAmount(bridgeToken(from), bridgeToken(to));
    if (!result.ok) throw new Error("bridge limit read failed");
    return result.value;
  });
}

/** The connection's partner fee as the SDK and the Bridge API take it: the same basis points as `percentage`. */
const sdkPartnerFee = (fee?: { address: string; bps: number }) =>
  fee && { address: fee.address as `0x${string}`, percentage: fee.bps };

/**
 * What a bridge of `amount` (source base units) delivers, in destination base units, and the partner fee it takes, in
 * the hub's 18-decimal vault units and in the source token's base units (what the user sees it cost): the SDK's own pipeline (`BridgeService.computeBridgeAmounts`, private), from its
 * public parts. Into the vault's units unless the source is a vault token, the fee off there, then out into the
 * destination's units unless that is one. Config only, no read.
 */
export function bridgeAmounts(
  amount: bigint,
  from: ChainToken,
  to: ChainToken,
  partnerFee?: { address: string; bps: number },
): { delivered: bigint; fee: bigint; feeInSource: bigint } {
  const { sdk: lib, sodax } = sdk();
  const src = bridgeToken(from);
  const dst = bridgeToken(to);
  const inVault = sodax.config.isSodaVaultHubAsset(src.hubAsset)
    ? amount
    : lib.EvmVaultTokenService.translateIncomingDecimals(src.decimals, amount);
  const fee = lib.calculateFeeAmount(inVault, sdkPartnerFee(partnerFee));
  const out = inVault - fee;
  const delivered = sodax.config.isSodaVaultHubAsset(dst.hubAsset)
    ? out
    : lib.EvmVaultTokenService.translateOutgoingDecimals(dst.decimals, out);
  const feeInSource = sodax.config.isSodaVaultHubAsset(src.hubAsset)
    ? fee
    : lib.EvmVaultTokenService.translateOutgoingDecimals(src.decimals, fee);
  return { delivered, fee, feeInSource };
}

/**
 * A bridge in the SDK's own terms (`CreateBridgeIntentParams`), plus the connection's partner fee: the one shape the
 * server asks the Bridge API for and rebuilds with the SDK.
 */
export interface SdkBridgeRequest {
  srcChainKey: string;
  srcAddress: string;
  srcToken: string;
  amount: bigint;
  dstChainKey: string;
  dstToken: string;
  recipient: string;
  partnerFee?: { address: string; bps: number };
}

/** The Bridge API's request body for a bridge, as the SDK's own client maps it (`toCreateBridgeIntentParamsV2`). */
export function bridgeWireParams({ partnerFee, ...params }: SdkBridgeRequest) {
  const fee = sdkPartnerFee(partnerFee);
  return sdk().sdk.toCreateBridgeIntentParamsV2(params, fee && { partnerFee: fee });
}

/**
 * A bridge as the SDK builds its own (`BridgeService.createBridgeIntent`, raw): the deposit tx the user's wallet sends,
 * and the relay data it carries, the hub calls for the user's hub wallet. Reads the hub wallet and, for a non-EVM
 * source, that chain (account, blockhash, fees); no simulation, which the Bridge API's build already ran.
 */
export async function sdkBridge({
  partnerFee,
  ...params
}: SdkBridgeRequest): Promise<{ tx: unknown; relayData: { address: string; payload: string } }> {
  const fee = sdkPartnerFee(partnerFee);
  const result = await bounded({ label: "bridge build", chainKey: params.srcChainKey }, async () => {
    // Only the values are cast: a parameter the SDK renames fails the type check, not the build.
    const built = await sdk().sodax.bridge.createBridgeIntent({
      params: {
        ...params,
        srcChainKey: params.srcChainKey as SpokeChainKey,
        dstChainKey: params.dstChainKey as SpokeChainKey,
      },
      raw: true,
      skipSimulation: true,
      ...(fee && { extras: { partnerFee: fee } }),
    });
    // A refusal of the bridge's own params, before any read, isn't a failed read.
    if (!built.ok && built.error.code !== "VALIDATION_FAILED") throw new Error("bridge build failed");
    return built;
  });
  if (result.ok) return result.value;
  const field = (result.error as { context?: { field?: unknown } }).context?.field;
  throw new SdkRefusal(typeof field === "string" ? field : undefined);
}

/** The SDK refused a bridge's params (a Bitcoin amount below dust, say), naming the one at fault: it never builds. */
export class SdkRefusal extends Error {
  constructor(readonly field: string | undefined) {
    super("The SDK refused the bridge's params");
    this.name = "SdkRefusal";
  }
}

export interface EvmReceipt {
  reverted: boolean;
  logs: { address: string; topics: string[]; data: string }[];
}

// viem's not-found errors are told apart by name; their messages carry the RPC URL.
const isNotFound = (error: unknown) =>
  error instanceof Error && /^Transaction(Receipt)?NotFoundError$/.test(error.name);

/** A mined tx's receipt on an EVM spoke, or `null` while it isn't mined. Fails as a bare error. */
export function getEvmReceipt(chainKey: string, txHash: string): Promise<EvmReceipt | null> {
  return bounded({ label: "receipt", chainKey, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
    const client = sdk().sodax.spoke.evm.getPublicClient(chainKey as EvmSpokeOnlyChainKey);
    try {
      const { status, logs } = await client.getTransactionReceipt({ hash: txHash as `0x${string}` });
      return {
        reverted: status !== "success",
        logs: logs.map(({ address, topics, data }) => ({ address, topics: [...topics], data })),
      };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  });
}

/** A Solana tx as a sent one is checked: whether it failed, and every instruction it ran, inner ones included. */
export interface SolanaTx {
  failed: boolean;
  /** Each instruction's program, as base58, and its data, as `0x` hex. */
  calls: { program: string; data: string }[];
}

// The node's refusal of a transaction of a version past the one asked for: Solana's JSON-RPC code for it.
const NEWER_SOLANA_TX = -32015;

/**
 * A confirmed Solana tx, `null` while its node doesn't have it at that commitment, or `"newer"` for one of a version
 * past 0, which the SDK doesn't build and the relay doesn't read. Fails as a bare error.
 */
export function getSolanaTx(signature: string): Promise<SolanaTx | null | "newer"> {
  return bounded({ label: "tx", chainKey: "solana", timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
    const connection = sdk().sodax.spoke.solana.connection;
    const tx = await connection
      .getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })
      .catch(error => {
        if (isRecord(error) && error.code === NEWER_SOLANA_TX) return "newer" as const;
        throw error;
      });
    if (!tx || tx === "newer") return tx;
    // Without its meta neither its outcome nor its inner instructions show: a failed read, not a failed tx.
    const { meta } = tx;
    if (!meta) throw new Error("no meta");
    const { message } = tx.transaction;
    const loaded = meta.loadedAddresses;
    const keys = [...message.staticAccountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])].map(key =>
      key.toBase58(),
    );
    const call = (index: number, data: Uint8Array) => {
      const program = keys[index];
      if (program === undefined) throw new Error("a program outside the Solana message");
      return { program, data: `0x${Buffer.from(data).toString("hex")}` };
    };
    return {
      failed: meta.err !== null,
      calls: [
        ...message.compiledInstructions.map(({ programIdIndex, data }) => call(programIdIndex, data)),
        ...(meta.innerInstructions ?? []).flatMap(({ instructions }) =>
          instructions.map(({ programIdIndex, data }) => call(programIdIndex, base58Bytes(data))),
        ),
      ],
    };
  });
}

/** An EVM chain's latest block number: proof its RPC answers. Fails as a bare error. */
export function blockNumber(chainKey: string): Promise<bigint> {
  return bounded({ label: "block number", chainKey, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
    const client = sdk().sodax.spoke.evm.getPublicClient(chainKey as EvmSpokeOnlyChainKey);
    return client.getBlockNumber();
  });
}

/** A tx's calldata on an EVM chain, mined or pending, or `null` when its node doesn't know it. Fails as a bare error. */
export function getEvmTxInput(chainKey: string, txHash: string): Promise<string | null> {
  return bounded({ label: "tx", chainKey, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
    const client = sdk().sodax.spoke.evm.getPublicClient(chainKey as EvmSpokeOnlyChainKey);
    try {
      return (await client.getTransaction({ hash: txHash as `0x${string}` })).input;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  });
}

// Horizon's 404, as the SDK's own `isHorizonNotFound` checks: stellar-sdk's `NotFoundError` is named "Error".
const isHorizonNotFound = (error: unknown) =>
  (error as { response?: { status?: unknown } } | undefined)?.response?.status === 404;

// Whether a failed native read says the account doesn't exist yet (unfunded), per family; told apart
// without the messages, which carry the RPC URL.
function isMissingAccount(chainKey: string, error: unknown): boolean {
  switch (chainConfigs[chainKey]?.chain?.type) {
    case "STELLAR":
      return isHorizonNotFound(error);
    case "NEAR":
      return error instanceof Error && error.name === "AccountDoesNotExistError";
    default:
      return false;
  }
}

/**
 * A wallet's balance of a catalog token in base units, the native coin included (Hedera's scaled by the
 * SDK). `null` only from a native read on Stellar or NEAR whose account doesn't exist yet: a NEAR token
 * read fails the same way for a token contract that doesn't exist. A failed read fails as a bare error:
 * never reported as 0. One read per token: the SDK's batch read reports a failed token as 0.
 */
export function walletBalance(chainKey: string, address: string, token: { address: string }): Promise<bigint | null> {
  return bounded({ label: "balance", chainKey, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
    const result = await sdk().sodax.spoke.getWalletBalance({
      srcChainKey: chainKey as SpokeChainKey,
      srcAddress: address as never,
      // Only the address is read, to tell the native coin from a token contract.
      token: token as never,
    });
    if (result.ok) return result.value;
    if (isNativeToken(chainKey as SpokeChainKey, token.address) && isMissingAccount(chainKey, result.error))
      return null;
    throw new Error("balance read failed");
  });
}

/**
 * Whether the SDK can check a Stellar recipient for the token: one that needs a trustline needs it listed
 * in the packaged config, which lists only some.
 */
export function stellarRecipientCheckable(token: string): boolean {
  const wanted = token.toLowerCase();
  return (
    !sdk().sodax.spoke.stellar.requiresTrustline(token) ||
    spokeChainConfig.stellar.trustlineConfigs.some(config => config.contractId.toLowerCase() === wanted)
  );
}

/**
 * A NEP-141 `storage_deposit` that registers `accountId` on the NEAR `token`, sent by `signer`: the SDK's raw build
 * (`registerStorage`, with the bond it attaches by default), from the signer's account. No read.
 */
export async function nearStorageTx(token: string, accountId: string, signer: string): Promise<unknown> {
  // A raw build never touches the wallet provider.
  const raw = await sdk().sodax.spoke.near.registerStorage({
    token,
    accountId,
    raw: true,
    walletProvider: undefined as never,
  });
  return { ...raw, signerId: signer };
}

/**
 * Whether a NEAR account has storage for the token, or a Stellar account a trustline for the amount. A
 * Stellar account that doesn't exist yet can't receive XLM or a trustline token.
 */
export function recipientReady(
  chainType: "NEAR" | "STELLAR",
  token: string,
  address: string,
  amount: bigint,
): Promise<boolean> {
  const { near, stellar } = sdk().sodax.spoke;
  if (chainType === "NEAR") return bounded({ label: "near storage" }, () => near.isStorageRegistered(token, address));
  return bounded({ label: "stellar trustline" }, async () => {
    try {
      if (stellar.requiresTrustline(token)) return await stellar.hasSufficientTrustline(token, amount, address);
      const { chain, nativeToken } = spokeChainConfig.stellar;
      if (token.toLowerCase() === nativeToken.toLowerCase()) {
        // Reads the account, which fails as for a trustline token when it doesn't exist.
        await stellar.getWalletBalance({
          srcChainKey: chain.key,
          srcAddress: address as never,
          token: { address: token } as never,
        });
      }
      return true;
    } catch (error) {
      if (isHorizonNotFound(error)) return false;
      throw error;
    }
  });
}

/** The intent fields `createIntent` takes, as the Swaps API returns them. */
export interface IntentJson {
  intentId: string;
  creator: string;
  inputToken: string;
  outputToken: string;
  inputAmount: string;
  minOutputAmount: string;
  deadline: string;
  allowPartialFill: boolean;
  srcChain: string;
  dstChain: string;
  srcAddress: string;
  dstAddress: string;
  solver: string;
  data: string;
}

export interface SwapTx {
  to: string;
  value: bigint;
  data: string;
}

/**
 * The swap tx for an intent, rebuilt by the SDK the way it builds its own: from a spoke, `deposit`
 * on the asset manager (gross amount, Hedera's value scaling) carrying the hub calls that create
 * the intent; from the hub, `createIntent` on the intents contract. `undefined` if the SDK can't.
 */
export async function rebuildSwapTx(params: {
  srcChainKey: string;
  srcAddress: string;
  token: string;
  /** The gross amount the user sends (the intent's input plus any partner fee). */
  amount: bigint;
  intent: IntentJson;
}): Promise<SwapTx | undefined> {
  const { srcChainKey, srcAddress, token, amount, intent } = params;
  const hub = isHubChain(srcChainKey);
  const payload = createIntentPayload(intent, hub);
  if (!payload) return undefined;
  try {
    if (hub) {
      // As the SDK's Sonic path does: value only when the hub asset is the hub's native token.
      const native = intent.inputToken.toLowerCase() === spokeChainConfig.sonic.nativeToken.toLowerCase();
      return { to: solverConfig.intentsContract, value: native ? amount : 0n, data: payload };
    }
    const { evm } = sdk().sodax.spoke;
    const tx = await evm.deposit<true>({
      srcChainKey: srcChainKey as Parameters<typeof evm.deposit>[0]["srcChainKey"],
      srcAddress: srcAddress as `0x${string}`,
      token: token as `0x${string}`,
      to: intent.creator as `0x${string}`,
      amount,
      data: payload as `0x${string}`,
      raw: true,
    });
    return { to: tx.to, value: BigInt(tx.value), data: tx.data };
  } catch {
    return undefined;
  }
}

/**
 * What a cancel sends the user's hub wallet: one `cancelIntent(intent)` call on the intents contract,
 * as the SDK builds it for its own cancels. `undefined` if the SDK can't.
 */
export function cancelPayload(intent: IntentJson): string | undefined {
  try {
    const result = sdk().sodax.swaps.getCancelIntentRelayData(toSdkIntent(intent));
    return result.ok ? result.value.payload : undefined;
  } catch {
    return undefined;
  }
}

// `route((address,uint256,bytes)[])` on the Sonic wallet router: it runs the calls as the sender's hub wallet.
const ROUTE_SELECTOR = "0x65a3b0a5";

/** The Sonic wallet router, as the SDK config spells it: what a transaction from the hub to a hub wallet calls. */
export const hubWalletRouter = (): string => spokeChainConfig.sonic.addresses.walletRouter;

/**
 * Whether a hub tx is exactly the sender's wallet router running `calls` (a hub-wallet payload: ABI-encoded
 * `(address,uint256,bytes)[]`) as the sender's hub wallet, with no value: how the SDK sends anything to a hub wallet
 * from the hub itself.
 */
export function routesCalls(
  tx: { from: string; to: string; value: bigint | string; data: string },
  sender: string,
  calls: string,
) {
  return (
    sameHex(tx.from, sender) &&
    sameHex(tx.to, hubWalletRouter()) &&
    BigInt(tx.value) === 0n &&
    sameHex(tx.data, `${ROUTE_SELECTOR}${calls.slice(2)}`)
  );
}

/**
 * The cancel of a swap from the hub, as the SDK builds its own: the user's wallet router running exactly
 * `cancelIntent(intent)` on the intents contract, from the intent's source address, no value. `undefined` if the
 * SDK can't, or if what it built is anything else.
 */
export async function hubCancelTx(
  intent: IntentJson,
): Promise<{ from: string; to: string; value: string; data: string } | undefined> {
  try {
    const result = await sdk().sodax.swaps.createCancelIntent({
      params: { srcChainKey: HUB_CHAIN_KEY, intent: toSdkIntent(intent) },
      raw: true,
    });
    if (!result.ok) return undefined;
    const { from, to, value, data } = result.value as { from: string; to: string; value: bigint; data: string };
    const calls = cancelPayload(intent);
    const ok = calls !== undefined && routesCalls({ from, to, value, data }, intent.srcAddress, calls);
    return ok ? { from, to, value: "0", data } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A message from `sender` on `srcChainKey` to their own hub wallet, which runs `payload` (its calls) there: a vault
 * withdraw, or a cancel built here. As the SDK sends any message to the hub: a spoke's `connection` message, or from
 * the hub the wallet router's `route`. Unsigned and raw; the hub simulation is skipped, as for a deposit, since the
 * swap service ran it on its own build. Fails as a bare error.
 */
export function buildMessage(params: {
  srcChainKey: string;
  sender: string;
  hubWallet: string;
  payload: string;
}): Promise<unknown> {
  const { srcChainKey, sender, hubWallet, payload } = params;
  return bounded({ label: "message build", chainKey: srcChainKey }, async () => {
    const result = await sdk().sodax.spoke.sendMessage({
      srcChainKey: srcChainKey as SpokeChainKey,
      srcAddress: sender as GetAddressType<SpokeChainKey>,
      dstChainKey: HUB_CHAIN_KEY,
      dstAddress: hubWallet as `0x${string}`,
      payload: payload as `0x${string}`,
      raw: true,
      skipSimulation: true,
    });
    if (!result.ok) throw new Error("message build failed");
    return result.value;
  });
}

export interface DepositParams {
  srcChainKey: string;
  srcAddress: string;
  token: string;
  amount: bigint;
  to: string;
  payload: string;
}

/**
 * A deposit of `amount` (gross) of `token` to the user's hub wallet `to`, carrying `payload`, as the SDK builds one from
 * any chain (`spoke.deposit`): unsigned and raw. A non-EVM one reads the chain (account, blockhash, coins, fees). Fails
 * as a bare error.
 */
export const buildDeposit = ({
  srcChainKey,
  srcAddress,
  token,
  amount,
  to,
  payload,
}: DepositParams): Promise<unknown> =>
  bounded({ label: "deposit build", chainKey: srcChainKey }, async () => {
    // Only the values are cast: a parameter the SDK renames fails the type check, not the deposit.
    const result = await sdk().sodax.spoke.deposit({
      srcChainKey: srcChainKey as SpokeChainKey,
      srcAddress: srcAddress as GetAddressType<SpokeChainKey>,
      token: token as GetTokenAddressType<SpokeChainKey>,
      to: to as `0x${string}`,
      amount,
      data: payload as `0x${string}`,
      raw: true,
      // Each caller has the hub checked: a swap by the Swaps API's own build, a money market action by its simulation.
      skipSimulation: true,
    });
    if (!result.ok) throw new Error("deposit build failed");
    return result.value;
  });

/**
 * The cancel of a swap from a non-EVM spoke, as the SDK builds its own: a `connection` message from the intent's
 * source address to its creator carrying `cancelIntent(intent)`. Unsigned and raw; fails as a bare error.
 */
export function buildNonEvmCancel(srcChainKey: string, intent: IntentJson): Promise<unknown> {
  return bounded({ label: "cancel build", chainKey: srcChainKey }, async () => {
    const result = await sdk().sodax.swaps.createCancelIntent({
      params: { srcChainKey: srcChainKey as SpokeChainKey, intent: toSdkIntent(intent) },
      raw: true,
    });
    if (!result.ok) throw new Error("cancel build failed");
    return result.value;
  });
}

/**
 * The calls that create `intent`, as the SDK builds them (byte for byte, `intentId` included): what a spoke
 * deposit carries to the user's hub wallet, or from the hub (`hubSource`) the tx's own calldata.
 * `undefined` if the SDK can't.
 */
export function createIntentPayload(intent: IntentJson, hubSource = false): string | undefined {
  try {
    return sdk().sdk.EvmSolverService.reconstructCreateIntentData(
      toSdkIntent(intent),
      solverConfig.intentsContract,
      hubSource,
    );
  } catch {
    return undefined;
  }
}

type SdkIntent = Parameters<Sdk["EvmSolverService"]["reconstructCreateIntentData"]>[0];

/** The SDK's Intent takes the numbers as bigints; the rest is the same hex the API returned. */
function toSdkIntent(intent: IntentJson): SdkIntent {
  return {
    ...intent,
    intentId: BigInt(intent.intentId),
    inputAmount: BigInt(intent.inputAmount),
    minOutputAmount: BigInt(intent.minOutputAmount),
    deadline: BigInt(intent.deadline),
    srcChain: BigInt(intent.srcChain),
    dstChain: BigInt(intent.dstChain),
  } as unknown as SdkIntent;
}

/** `approve(spender, amount)` calldata on an ERC-20, as the SDK encodes it. */
export function approveCalldata(token: string, spender: string, amount: bigint): string {
  return sdk().sdk.Erc20Service.encodeApprove(token as `0x${string}`, spender as `0x${string}`, amount).data;
}

// ── Money market ────────────────────────────────────────────────────────

// The reserves read took 2.2 s to 5.6 s live: its bound leaves room for a slow day.
const MM_RESERVES_TIMEOUT_MS = 20_000;
// How old the reserves a listing shows, and those behind a position, may be. A position's balances are carried to now
// from each reserve's index and rate, so only prices and thresholds can be this stale.
export const MM_SNAPSHOT_MAX_AGE_MS = 30_000;

type SdkReserves = Awaited<ReturnType<InstanceType<Sdk["MoneyMarketDataService"]>["getReservesHumanized"]>>;
type SdkEModes = Awaited<ReturnType<InstanceType<Sdk["MoneyMarketDataService"]>["getEModesHumanized"]>>;
type SdkFormattedReserve = SdkReserves["reservesData"][number] & import("@sodax/sdk").FormatReserveUSDResponse;

/** The pool as the SDK read and formatted it: what a position is computed over. */
interface ReservesSnapshot {
  reserves: SdkReserves;
  eModes: SdkEModes;
  formatted: SdkFormattedReserve[];
}

/**
 * A decimal string of the SDK's (whole token units, exponent form included) as base units, digits past `decimals`
 * dropped. Throws on anything else ("NaN", "Infinity"): a figure that can't be read is never 0.
 */
function toBaseUnits(text: string, decimals: number): bigint {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) throw new Error("not a decimal");
  const [, whole, fraction = "", exponent = "0"] = match;
  const shift = decimals + Number(exponent) - fraction.length;
  const digits = BigInt(whole + fraction);
  return shift >= 0 ? digits * 10n ** BigInt(shift) : digits / 10n ** BigInt(-shift);
}

/** A figure of the SDK's as a number; throws on one that isn't finite. */
function toNumber(text: string): number {
  const value = Number(text);
  if (text === "" || !Number.isFinite(value)) throw new Error("not a number");
  return value;
}

// A price the pool's oracle doesn't have comes back as 0.
const usablePrice = (priceInUsd: string) => {
  const price = Number(priceInUsd);
  return Number.isFinite(price) && price > 0 ? price : null;
};

/**
 * The reserves and the e-mode categories, in one bounded read on the hub, then the SDK's formatting, taken as it gives
 * them: its e-mode figures follow its own reserve numbering (gosodax/sodax-sdks#738).
 */
function readReserves(): Promise<ReservesSnapshot> {
  return bounded({ label: "mm reserves", chainKey: HUB_CHAIN_KEY, timeoutMs: MM_RESERVES_TIMEOUT_MS }, async () => {
    const { data } = sdk().sodax.moneyMarket;
    const [reserves, eModes] = await Promise.all([data.getReservesHumanized(), data.getEModesHumanized()]);
    const formatted = data.formatReservesUSD({ ...data.buildReserveDataWithPrice(reserves), eModes });
    return { reserves, eModes, formatted };
  });
}

/** One read of the pool, and its reserves as the tools take them once a caller asked for those. */
interface HeldReserves {
  at: number;
  value: Promise<ReservesSnapshot>;
  mapped?: Promise<MmReserve[]>;
}

let reservesSnapshot: HeldReserves | undefined;

/**
 * The reserves read, or the last one if it is younger than `MM_SNAPSHOT_MAX_AGE_MS`: a reserve and a position checked
 * in one prepare are of the same read. A failed read is never kept.
 */
function heldReserves(): HeldReserves {
  const now = Date.now();
  if (reservesSnapshot && now - reservesSnapshot.at < MM_SNAPSHOT_MAX_AGE_MS) return reservesSnapshot;
  const held: HeldReserves = { at: now, value: readReserves() };
  reservesSnapshot = held;
  held.value.catch(() => dropReserves(held));
  return held;
}

function dropReserves(held: HeldReserves): void {
  if (reservesSnapshot === held) reservesSnapshot = undefined;
}

/** Test only. */
export function clearReservesSnapshot(): void {
  reservesSnapshot = undefined;
}

function toMmReserve(reserve: SdkFormattedReserve, eModes: SdkEModes): MmReserve {
  const { decimals } = reserve;
  // Caps come in whole tokens, "0" for none.
  const cap = (whole: string) => (whole === "0" ? null : toBaseUnits(whole, decimals));
  const ltvBps = toNumber(reserve.baseLTVasCollateral);
  return {
    vault: reserve.underlyingAsset,
    symbol: reserve.symbol,
    decimals,
    supplyApyPercent: toNumber(reserve.supplyAPY) * 100,
    borrowApyPercent: toNumber(reserve.variableBorrowAPY) * 100,
    ltvBps,
    liquidationThresholdBps: toNumber(reserve.reserveLiquidationThreshold),
    availableLiquidity: BigInt(reserve.availableLiquidity),
    supplyCap: cap(reserve.supplyCap),
    borrowCap: cap(reserve.borrowCap),
    totalSupplied: toBaseUnits(reserve.totalLiquidity, decimals),
    totalBorrowed: toBaseUnits(reserve.totalDebt, decimals),
    priceUsd: usablePrice(reserve.priceInUSD),
    frozen: reserve.isFrozen,
    paused: reserve.isPaused,
    active: reserve.isActive,
    borrowingEnabled: reserve.borrowingEnabled,
    collateral: reserve.usageAsCollateralEnabled && ltvBps > 0,
    eModes: reserve.eModes.map(({ id, collateralEnabled, borrowingEnabled }) => {
      const category = eModes.find(eMode => eMode.id === id);
      if (!category) throw new Error("e-mode category not read");
      return {
        categoryId: id,
        label: category.eMode.label,
        ltvBps: toNumber(category.eMode.ltv),
        liquidationThresholdBps: toNumber(category.eMode.liquidationThreshold),
        collateral: collateralEnabled,
        borrowable: borrowingEnabled,
      };
    }),
  };
}

/**
 * Every reserve of the lending pool, with its rates, limits, state and price: the SDK's reserves read and its own
 * formatting, in one bounded read on the hub. The read takes seconds, so it is the last one if that was under half a
 * minute ago, mapped once. Fails as a bare error.
 */
export function mmReserves(): Promise<MmReserve[]> {
  const held = heldReserves();
  if (!held.mapped) {
    held.mapped = held.value.then(({ formatted, eModes }) => {
      try {
        return formatted.map(reserve => toMmReserve(reserve, eModes));
      } catch {
        // A figure the SDK gave in a shape this can't read: as a failed read, never a 0.
        throw new Error("SDK call failed");
      }
    });
    held.mapped.catch(() => dropReserves(held));
  }
  return held.mapped;
}

/**
 * A hub wallet's position as the pool's own maths give it: health factor (`null` with no debt), collateral, debt,
 * what can still be borrowed, and its rows. Takes the hub wallet, not a user's address (`userHubWallet`). Reads on
 * the hub, over the reserves as last read if that was under half a minute ago. Fails as a bare error.
 */
export function mmUserSummary(hubWallet: string): Promise<MmUserSummary> {
  return bounded({ label: "mm position", chainKey: HUB_CHAIN_KEY, timeoutMs: MM_RESERVES_TIMEOUT_MS }, async () => {
    const { data } = sdk().sodax.moneyMarket;
    const [{ reserves, formatted }, user] = await Promise.all([
      heldReserves().value,
      data.uiPoolDataProviderService.getUserReservesHumanized(hubWallet as `0x${string}`),
    ]);
    const summary = data.formatUserSummary(data.buildUserSummaryRequest(reserves, formatted, user));
    // The SDK carries interest to the clock, which runs ahead of the last block: a little more than the pool pays out
    // now, so a withdraw of all of it fails. The aToken's balance caps it.
    const held = summary.userReservesData.filter(row => toBaseUnits(row.underlyingBalance, row.reserve.decimals) > 0n);
    const [balances = []] =
      held.length > 0
        ? await hubBalances(
            [hubWallet],
            held.map(row => row.reserve.aTokenAddress),
          )
        : [];
    const onChain = new Map(held.map((row, i) => [row, balances[i]]));
    const rows = summary.userReservesData.flatMap(row => {
      const { decimals, symbol, priceInUSD } = row.reserve;
      const projected = toBaseUnits(row.underlyingBalance, decimals);
      const balance = onChain.get(row) ?? projected;
      const supplied = balance < projected ? balance : projected;
      const borrowed = toBaseUnits(row.totalBorrows, decimals);
      if (supplied === 0n && borrowed === 0n) return [];
      const priced = usablePrice(priceInUSD) !== null;
      return {
        vault: row.underlyingAsset,
        symbol,
        decimals,
        supplied,
        suppliedUsd: priced ? toNumber(row.underlyingBalanceUSD) : null,
        borrowed,
        borrowedUsd: priced ? toNumber(row.totalBorrowsUSD) : null,
        usedAsCollateral: row.usageAsCollateralEnabledOnUser,
      };
    });
    // The SDK's "-1": no debt, where the pool's own figure is unbounded.
    const healthFactor = toNumber(summary.healthFactor);
    return {
      hubWallet,
      healthFactor: healthFactor < 0 ? null : healthFactor,
      collateralUsd: toNumber(summary.totalCollateralUSD),
      debtUsd: toNumber(summary.totalBorrowsUSD),
      availableToBorrowUsd: toNumber(summary.availableBorrowsUSD),
      liquidationThreshold: toNumber(summary.currentLiquidationThreshold),
      loanToValue: toNumber(summary.currentLoanToValue),
      eModeCategoryId: summary.userEmodeCategoryId,
      rows,
    };
  });
}

/**
 * Whether a hub asset is a SODAX vault token itself (sodaUSDC, …), as the SDK tells one: it moves as it is, so no vault
 * takes it in or holds a share of it.
 */
export const isVaultHubAsset = (hubAsset: string): boolean =>
  sdk().sodax.config.isSodaVaultHubAsset(hubAsset as `0x${string}`);

// A `maxDeposit` from here up is read as no cap (`room: null`): the largest uint256 is how a contract spells one, and
// no token amount comes near 2^255. Every token read live so far had a real cap, far below it.
const NO_DEPOSIT_CAP = 2n ** 255n;

/**
 * Each chain's share of a vault: for every packaged money market token whose `vault` this is, whether the vault takes
 * it, the room under its cap and what the vault holds of it. The vault token itself, which the hub lists as a token
 * too, is left out: it is supplied and paid out as it is, so the vault holds no share of it and caps none. One bounded
 * read on the hub; fails as a bare error.
 */
export function vaultShares(vault: string): Promise<VaultShare[]> {
  return bounded({ label: "vault shares", chainKey: HUB_CHAIN_KEY, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
    const { sdk: lib, sodax } = sdk();
    const tokens = Object.entries(sodax.moneyMarket.getSupportedTokens()).flatMap(([chainKey, list]) =>
      list
        .filter(token => sameHex(token.vault, vault) && !isVaultHubAsset(token.hubAsset))
        .map(token => ({ chainKey, token })),
    );
    if (tokens.length === 0) return [];
    const client = sodax.hubProvider.publicClient;
    const [infos, reserves] = await Promise.all([
      lib.EvmVaultTokenService.getTokenInfos(
        vault as `0x${string}`,
        tokens.map(({ token }) => token.hubAsset),
        client,
      ),
      lib.EvmVaultTokenService.getVaultReserves(vault as `0x${string}`, client),
    ]);
    return tokens.map(({ chainKey, token }, i) => {
      const { decimals, maxDeposit, isSupported } = infos[i];
      const at = reserves.tokens.findIndex(asset => sameHex(asset, token.hubAsset));
      // A hub asset the vault doesn't list holds nothing of it.
      const held = at < 0 ? 0n : reserves.balances[at];
      const room = maxDeposit >= NO_DEPOSIT_CAP ? null : maxDeposit > held ? maxDeposit - held : 0n;
      return { chainKey, token: token.address, hubAsset: token.hubAsset, decimals, supported: isSupported, room, held };
    });
  });
}

// viem tells a contract's refusal from a failed request by the error's name, down its causes; the messages carry the
// RPC URL.
function isContractRevert(error: unknown): boolean {
  for (let cause = error, depth = 0; cause instanceof Error && depth < 8; cause = cause.cause, depth++) {
    if (/^(ContractFunctionReverted|ContractFunctionZeroData|ExecutionReverted)Error$/.test(cause.name)) return true;
  }
  return false;
}

// The spoke asset manager's getter of its rate limit contract, and that contract's two reads: the SDK has neither.
const RATE_LIMIT_ABI = [
  {
    type: "function",
    name: "rateLimit",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "getAvailable",
    stateMutability: "view",
    inputs: [{ name: "token", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "tokenConfigs",
    stateMutability: "view",
    inputs: [{ name: "token", type: "address" }],
    outputs: [
      { name: "ratePerSecond", type: "uint256" },
      { name: "lastUpdated", type: "uint256" },
      { name: "available", type: "uint256" },
      { name: "maxAvailable", type: "uint256" },
    ],
  },
] as const;

// Each spoke's rate limit contract, once read: it is set at deployment. A chain without one (`null`) is asked again.
const rateLimitContracts = new TtlCache(Number.POSITIVE_INFINITY);

function rateLimitContract(chainKey: string, read: () => Promise<`0x${string}`>): Promise<`0x${string}` | null> {
  const contractOf = () =>
    read().then(
      contract => (ZERO_ADDRESS_PATTERN.test(contract) ? null : contract),
      error => {
        // An asset manager without the getter refuses the call; a failed request is still a failed read.
        if (isContractRevert(error)) return null;
        throw error;
      },
    );
  return rateLimitContracts.shared(chainKey, contractOf, contract => contract !== null);
}

/**
 * An EVM spoke's rate limit on a token, read on that chain: what can leave its asset manager now, the bucket's size
 * and its refill. `null` where there is none to read: the chain isn't an EVM spoke, or its asset manager names no
 * rate limit contract. Fails as a bare error.
 */
export async function spokeRateLimit(chainKey: string, token: string): Promise<RateLimit | null> {
  const assetManager = asEvmAddress(chainConfigs[chainKey]?.addresses?.assetManager);
  if (isHubChain(chainKey) || evmChainIdFor(chainKey) === undefined || !assetManager) return null;
  return bounded({ label: "rate limit", chainKey, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
    const client = sdk().sodax.spoke.evm.getPublicClient(chainKey as EvmSpokeOnlyChainKey);
    const contract = await rateLimitContract(chainKey, () =>
      client.readContract({ address: assetManager as `0x${string}`, abi: RATE_LIMIT_ABI, functionName: "rateLimit" }),
    );
    if (!contract) return null;
    const read = { address: contract, abi: RATE_LIMIT_ABI, args: [token as `0x${string}`] } as const;
    // Two plain reads: not every spoke has the multicall contract a batched read needs.
    const [available, config] = await Promise.all([
      client.readContract({ ...read, functionName: "getAvailable" }),
      client.readContract({ ...read, functionName: "tokenConfigs" }),
    ]);
    return { available, max: config[3], ratePerSecond: config[0] };
  });
}

/** What `spender` may take of `owner`'s `token` on an EVM chain, in the token's base units. Fails as a bare error. */
export function tokenAllowance(chainKey: string, token: string, owner: string, spender: string): Promise<bigint> {
  return bounded({ label: "allowance", chainKey, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
    const { sdk: lib, sodax } = sdk();
    const publicClient = isHubChain(chainKey)
      ? sodax.hubProvider.publicClient
      : sodax.spoke.evm.getPublicClient(chainKey as EvmSpokeOnlyChainKey);
    return lib.Erc20Service.getAllowance({
      token: token as `0x${string}`,
      owner: owner as `0x${string}`,
      spender: spender as `0x${string}`,
      publicClient,
    });
  });
}

/** A supply or a repay as the SDK's `buildSupplyData` and `buildRepayData` take it. */
export interface MmInParams {
  srcChainKey: string;
  /** The token sent, by its address on `srcChainKey`. */
  token: string;
  /** In that token's base units. */
  amount: bigint;
  /** The user's hub wallet, which gets the position or whose debt is repaid. */
  hubWallet: string;
}

/** A withdraw or a borrow as the SDK's `buildWithdrawData` and `buildBorrowData` take it. */
export interface MmOutParams {
  /** The user's hub wallet, which holds the position. */
  hubWallet: string;
  dstChainKey: string;
  /** The recipient on `dstChainKey`, as that chain spells an address: encoded here (`encodeRecipient`). */
  dstAddress: string;
  /** The token paid out, by its address on `dstChainKey`. */
  token: string;
  /** In that token's base units. */
  amount: bigint;
  /** A borrow's: the connection's, taken out of what is paid out. */
  partnerFee?: { address: string; bps: number };
}

/**
 * The call list the user's hub wallet runs for a supply or a repay, as the SDK builds it: pure, no read. `undefined` if
 * the SDK can't (a token its config doesn't list).
 */
export function mmInPayload(action: MmInAction, params: MmInParams): string | undefined {
  try {
    const { moneyMarket, config } = sdk().sodax;
    const chainKey = params.srcChainKey as SpokeChainKey;
    // The SDK's supply and repay builders take any token of the chain; only the money market's own are built here.
    if (!config.isMoneyMarketSupportedToken(chainKey, params.token)) return undefined;
    const build = action === "supply" ? moneyMarket.buildSupplyData : moneyMarket.buildRepayData;
    return build.call(moneyMarket, chainKey, params.token, params.amount, params.hubWallet as `0x${string}`);
  } catch {
    return undefined;
  }
}

/**
 * The call list the user's hub wallet runs for a withdraw or a borrow, as the SDK builds it: pure, no read. `undefined`
 * if the SDK can't (a token its config doesn't list, a recipient it can't encode).
 */
export function mmOutPayload(action: MmOutAction, params: MmOutParams): string | undefined {
  try {
    const { moneyMarket, config } = sdk().sodax;
    const chainKey = params.dstChainKey as SpokeChainKey;
    if (!config.isMoneyMarketSupportedToken(chainKey, params.token)) return undefined;
    const hubWallet = params.hubWallet as `0x${string}`;
    const recipient = encodeRecipient(chainKey, params.dstAddress) as `0x${string}` | undefined;
    if (!recipient) return undefined;
    if (action === "withdraw") {
      return moneyMarket.buildWithdrawData(hubWallet, recipient, params.token, params.amount, chainKey);
    }
    // The SDK charges a borrow the fee its instance is set up with (`partnerFee`, a getter): this one is built with the
    // connection's, none without, as a swap is.
    const withFee: typeof moneyMarket = Object.create(moneyMarket, {
      partnerFee: { value: sdkPartnerFee(params.partnerFee) },
    });
    return withFee.buildBorrowData(hubWallet, recipient, params.token, params.amount, chainKey);
  } catch {
    return undefined;
  }
}

/**
 * The pool reserve the SDK's call list for `action` acts on, and so the reserve the pool's event names: the token's
 * vault, except that bnUSD is borrowed and repaid on its debt reserve (`getBorrowReserve`, `buildRepayData`). Config
 * only; the token is one a call list was built for.
 */
export function mmPoolReserve(action: MmAction, token: ChainToken): string {
  const { vault } = bridgeToken(token);
  const { bnUSD, bnUSDVault } = moneyMarketConfig;
  return (action === "borrow" || action === "repay") && sameHex(vault, bnUSDVault) ? bnUSD : vault;
}

/** The amount the SDK's call list hands the pool, in the hub's 18-decimal vault units: what the pool's event names. */
export function mmPoolAmount(token: ChainToken, amount: bigint): bigint {
  const { sdk: lib } = sdk();
  return lib.EvmVaultTokenService.translateIncomingDecimals(bridgeToken(token).decimals, amount);
}

/** A deposit from a spoke to the user's hub wallet, carrying a supply's or a repay's call list. */
export interface MmDepositParams {
  srcChainKey: string;
  srcAddress: string;
  /** The token sent, by its address on `srcChainKey`. */
  token: string;
  /** In that token's base units. */
  amount: bigint;
  hubWallet: string;
  /** The call list, from `mmInPayload`. */
  payload: string;
}

/**
 * The deposit transaction for a supply or a repay, as the SDK's `spoke.deposit` builds one: on a spoke `deposit` on its
 * asset manager, to the hub wallet, carrying `payload`; on Sonic the wallet router's `route`, which pulls the token
 * into the hub wallet (wraps native S) and runs `payload`. Unsigned and raw, with the SDK's own simulation off: the
 * server runs its own (`simulateMmDeposit`, `simulateHubTxs`). `undefined` if the SDK can't.
 */
export async function buildMmDeposit(params: MmDepositParams): Promise<SwapTx | undefined> {
  const { srcChainKey, hubWallet, ...rest } = params;
  // An EVM transaction only: from another family the SDK builds that family's.
  if (evmChainIdFor(srcChainKey) === undefined) return undefined;
  const built = await buildDeposit({ srcChainKey, to: hubWallet, ...rest }).catch(() => undefined);
  if (!isRecord(built)) return undefined;
  const { to, value, data } = built as { to: string; value: bigint | string; data: string };
  return { to, value: BigInt(value), data };
}

// JSON-RPC's "method not found" and "method not supported", as viem's errors carry them.
const RPC_METHOD_MISSING: readonly unknown[] = [-32601, -32004];

/**
 * Whether the hub would run `txs`, sent on it in order from `from`: one is an `eth_call`, more an `eth_simulateV1`, so
 * the approve a route pulls on counts before it is mined. From Sonic the wallet router runs the calls in the user's own
 * transaction, and a call that fails reverts it whole. A yes or a no, never why; `undefined` where the RPC doesn't
 * serve eth_simulateV1, which a retry doesn't change; fails as a bare error when it can't be run otherwise.
 */
export function simulateHubTxs(
  from: string,
  txs: readonly { to: string; value: bigint; data: string }[],
): Promise<boolean | undefined> {
  return bounded({ label: "hub simulation", chainKey: HUB_CHAIN_KEY, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
    const client = sdk().sodax.hubProvider.publicClient;
    const account = from as `0x${string}`;
    const calls = txs.map(({ to, value, data }) => ({ to: to as `0x${string}`, value, data: data as `0x${string}` }));
    const [only, ...more] = calls;
    if (!only) throw new Error("nothing to simulate");
    try {
      if (more.length === 0) {
        await client.call({ account, ...only });
        return true;
      }
      const { results } = await client.simulateCalls({ account, calls });
      return results.length === calls.length && results.every(result => result.status === "success");
    } catch (error) {
      if (isContractRevert(error)) return false;
      if (more.length > 0 && RPC_METHOD_MISSING.includes((error as { code?: unknown }).code)) {
        logger.error(
          { "sdk.call": "hub simulation", "chain.key": HUB_CHAIN_KEY, "error.type": errorName(error) },
          "The hub's RPC doesn't serve eth_simulateV1",
        );
        return undefined;
      }
      // Named as its cause, which the chain read logs.
      throw Object.assign(new Error("hub simulation not run"), { name: errorName(error) });
    }
  });
}

type SimulationResult = Awaited<ReturnType<ReturnType<typeof spokeClients>["simulateRecvMessage"]>>;

/**
 * The SDK's simulation result as a yes or a no. The hub's `simulateRecvMessage` reverts with "Simulation completed"
 * when the calls ran (the SDK's `ok: true`). A no comes two ways, both `ok: false`: the call returned without that
 * revert (the SDK's own "Function should have reverted" error), or the hub reverted for another reason (viem's revert
 * error). Any other `ok: false` (a failed request, a timeout, params the SDK can't encode) is not an answer: it throws.
 */
function simulationVerdict(result: SimulationResult): boolean {
  if (result.ok) return result.value;
  const { error } = result;
  const notCompleted = error instanceof Error && error.message.startsWith("Function should have reverted");
  if (notCompleted || isContractRevert(error)) return false;
  throw new Error("simulation not run");
}

/**
 * Whether the hub would run a deposit's call list: the SDK's simulation of exactly this deposit, which needs no token
 * in the wallet. A yes or a no, never why. Not from the hub itself, which the SDK refuses. Fails as a bare error when
 * the simulation can't be run.
 */
export function simulateMmDeposit(params: MmDepositParams): Promise<boolean> {
  const { srcChainKey, srcAddress, token, amount, hubWallet, payload } = params;
  return bounded({ label: "deposit simulation", chainKey: HUB_CHAIN_KEY, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () =>
    simulationVerdict(
      await sdk().sodax.spoke.simulateDeposit({
        srcChainKey: srcChainKey as SpokeChainKey,
        srcAddress: srcAddress as GetAddressType<SpokeChainKey>,
        token: token as GetTokenAddressType<SpokeChainKey>,
        to: hubWallet as `0x${string}`,
        amount,
        data: payload as `0x${string}`,
        raw: true,
      }),
    ),
  );
}

/**
 * Whether the hub would run a message's call list for a withdraw or a borrow, sent by `srcAddress` on `srcChainKey`
 * to its own hub wallet: the SDK's simulation, a yes or a no, never why. Fails as a bare error when it can't be run.
 */
export function simulateMmMessage(params: {
  srcChainKey: string;
  srcAddress: string;
  hubWallet: string;
  payload: string;
}): Promise<boolean> {
  const { srcChainKey, srcAddress, hubWallet, payload } = params;
  return bounded({ label: "message simulation", chainKey: HUB_CHAIN_KEY, timeoutMs: RPC_CALL_TIMEOUT_MS }, async () => {
    const { sdk: lib, sodax } = sdk();
    // As the SDK's own `sendMessage` simulates one: the hub wallet receiving `payload` from the sender's chain.
    return simulationVerdict(
      await sodax.spoke.simulateRecvMessage({
        target: hubWallet as `0x${string}`,
        srcChainId: getIntentRelayChainId(srcChainKey as SpokeChainKey),
        srcAddress: lib.encodeAddress(srcChainKey as SpokeChainKey, srcAddress),
        payload: payload as `0x${string}`,
      }),
    );
  });
}
