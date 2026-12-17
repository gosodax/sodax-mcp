/**
 * Operator alerts: a sent transaction only an operator can move on (submit-tx refused it, its funds are stuck, or the
 * hub ran it without the lending pool doing its action), and tool errors that point at a bug or a broken upstream.
 * Logged, and posted to Discord when configured, at most once a day per kind and fields. They carry enums, chain keys,
 * hashes, ids and a short hash of the caller's key: never an address, the key or error text.
 */

import { SODAX_ENV } from "../../constants.js";
import { COLOR, isDiscordConfigured, postToDiscord, truncate } from "../discord.js";
import { logger, redact } from "../logger.js";
import { callerKeyHash, callerKeyTag } from "../requestContext.js";
import type { Product } from "./errors.js";

export type AlertKind = "submit_refused" | "funds_stuck" | "hub_refused" | `${Product}_error`;

/** A tool's own failure, alerted per tool, code, reason and chain from the tools' budget. The rest is of one sent transaction. */
const isToolError = (kind: AlertKind) => kind.endsWith("_error");

const TITLES: Record<AlertKind, string> = {
  submit_refused: "Sent transaction refused by submit-tx: check it and relay it by hand",
  funds_stuck: "Sent transaction stuck (see reason): check it, then relay it or recover its funds by hand",
  hub_refused:
    "Money market action ran on the hub but the lending pool did not do it: what a supply or repay sent sits in the user's hub wallet, check it and recover it by hand",
  swap_error: "Swap tool error: a bug, or the swap service built or priced something other than asked",
  bridge_error: "Bridge tool error: a bug, or the bridge service built something other than asked",
  leverage_error: "Leverage tool error: a bug, or the swap service built or priced a vault swap other than asked",
  moneyMarket_error: "Money market tool error: a bug, or a money market step built other than asked",
};

const DEDUPE_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 1_000;
// Discord allows 1024; a hash or a fixed reason fits well within this.
const FIELD_VALUE_MAX = 256;
// Past this many posts an hour an alert is held, and the hour ends with one post listing the held ones. A sent
// transaction's alerts (refused, stuck or refused by the hub) have a small budget, apart from the tools'.
const POSTS_PER_HOUR = { submits: 5, tools: 5 };
// Held alerts listed per budget in that post; past this, only logged.
const MAX_HELD = 12;
// Discord's limit on that post's description; the refused submits are listed first.
const HELD_TEXT_MAX = 4096;
const HOUR_MS = 60 * 60 * 1000;

type Budget = keyof typeof POSTS_PER_HOUR;
const emptyHour = (): Record<Budget, number> => ({ submits: 0, tools: 0 });
const noneHeld = (): Record<Budget, string[]> => ({ submits: [], tools: [] });

/**
 * An alert raised, not raised again for `keepMs`: a day once posted or held for the hour's post, an hour when it
 * reached only the log or Discord didn't take it. `posted`: whether Discord took it, once known.
 */
interface Raised {
  at: number;
  keepMs: number;
  posted: Promise<boolean>;
}

// Insertion order is age order; a repeat moves to the end.
const sent = new Map<string, Raised>();
let hourStart = Number.NEGATIVE_INFINITY;
let postsThisHour = emptyHour();
let held = noneHeld();
let dropped = 0;
let summary: NodeJS.Timeout | undefined;

interface AlertFields {
  product?: Product;
  chainKey?: string;
  txHash?: string;
  /** The quoteId, bridgeId or actionId the transaction was tracked under. */
  id?: string;
  tool?: string;
  code?: string;
  /** Which failure: a fixed message or an error class, never input or upstream text. */
  reason?: string;
}

// Each field's name in the log, the one every other record uses, so a swap's quote.id or tx.hash finds its alert.
const LOG_NAMES: Record<keyof AlertFields, string> = {
  product: "product",
  chainKey: "chain.key",
  txHash: "tx.hash",
  id: "record.id",
  tool: "gen_ai.tool.name",
  code: "error.type",
  reason: "reason",
};

/**
 * Logs the alert and posts it, or holds it for the hourly post when its budget is spent. True only once Discord took
 * the post: held for the hour's post, only logged (that post is full, or no webhook is set) or refused, false.
 */
export async function alertOperator(kind: AlertKind, fields: AlertFields): Promise<boolean> {
  // A refused transaction is one alert per kind whatever id it's tracked under; a tool error, per tool, code, reason
  // and chain.
  const key = JSON.stringify(
    isToolError(kind)
      ? [kind, fields.tool, fields.code, fields.reason, fields.chainKey]
      : [kind, fields.chainKey, fields.txHash],
  );
  const now = Date.now();
  const last = sent.get(key);
  if (last && now - last.at < last.keepMs) return last.posted;

  // Enough to tell callers apart, not to look a key up.
  const tagged = { ...fields, keyHash: callerKeyHash().slice(0, 12) };
  const named = Object.entries(fields).map(([name, value]) => [LOG_NAMES[name as keyof AlertFields], value]);
  logger.error({ alert: kind, ...Object.fromEntries(named), "caller.key_hash": callerKeyTag() }, TITLES[kind]);
  const budget: Budget = isToolError(kind) ? "tools" : "submits";
  const verdict = spend(budget, now);
  // One that reached only the log is tried again after the hour, when the budget is new.
  const raised: Raised = { at: now, keepMs: verdict === "drop" ? HOUR_MS : DEDUPE_MS, posted: Promise.resolve(false) };
  sent.delete(key);
  if (sent.size >= MAX_ENTRIES) sent.delete(sent.keys().next().value ?? "");
  sent.set(key, raised);
  if (verdict === "drop") return false;
  if (verdict === "hold") {
    const parts = isToolError(kind)
      ? [kind, fields.tool, fields.code, fields.reason, fields.chainKey]
      : [kind, fields.product, fields.chainKey, fields.txHash, fields.id, fields.reason];
    // As the embed fields: a slip can't put a URL or a wall of text in the post.
    held[budget].push(truncate(redact(parts.filter(Boolean).join(" · ")), FIELD_VALUE_MAX));
    // Posted with the hour's end, not yet.
    return false;
  }
  const embedFields = Object.entries({ env: SODAX_ENV, ...tagged })
    .filter(([, value]) => value !== undefined)
    // Fields carry no error text by contract; this keeps a slip from posting a URL or a wall of text.
    .map(([name, value]) => ({
      name,
      value: truncate(redact(String(value)), FIELD_VALUE_MAX),
      inline: name !== "txHash",
    }));
  raised.posted = post(`🚨 ${TITLES[kind]}`, embedFields).then(posted => {
    // Refused by Discord (not unset): tried again after the hour, as one that reached only the log is.
    if (!posted && isDiscordConfigured()) raised.keepMs = HOUR_MS;
    return posted;
  });
  return raised.posted;
}

function spend(budget: Budget, now: number): "post" | "hold" | "drop" {
  if (now - hourStart >= HOUR_MS) {
    hourStart = now;
    postsThisHour = emptyHour();
  }
  if (postsThisHour[budget] < POSTS_PER_HOUR[budget]) {
    postsThisHour[budget]++;
    return "post";
  }
  summary ??= setTimeout(postHeld, hourStart + HOUR_MS - now).unref();
  if (held[budget].length < MAX_HELD) return "hold";
  dropped++;
  return "drop";
}

function postHeld(): void {
  const lines = [...held.submits, ...held.tools];
  logger.error({ held: lines.length, dropped }, "Swap and bridge alerts over the hourly budget");
  const count = lines.length + dropped;
  if (dropped > 0) lines.push(`${dropped} more only in the logs (alert: <kind>)`);
  void post(
    `🚨 ${count} more swap and bridge alerts in the last hour, held back by the hourly cap`,
    [{ name: "env", value: SODAX_ENV, inline: true }],
    truncate(lines.join("\n"), HELD_TEXT_MAX),
  );
  held = noneHeld();
  dropped = 0;
  summary = undefined;
}

/** Whether Discord took the post. */
function post(
  title: string,
  fields: { name: string; value: string; inline: boolean }[],
  description?: string,
): Promise<boolean> {
  return postToDiscord({
    embeds: [{ title, description, color: COLOR.red, fields, timestamp: new Date().toISOString() }],
  });
}

export function clearAlerts(): void {
  sent.clear();
  clearTimeout(summary);
  summary = undefined;
  hourStart = Number.NEGATIVE_INFINITY;
  postsThisHour = emptyHour();
  held = noneHeld();
  dropped = 0;
}
